package ipquality

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/netip"
	"strings"
	"sync"
	"time"

	"github.com/Resinat/Resin/internal/model"
	"github.com/Resinat/Resin/internal/netutil"
	"github.com/Resinat/Resin/internal/node"
	"github.com/Resinat/Resin/internal/outbound"
	"github.com/Resinat/Resin/internal/topology"
)

const (
	DefaultCacheTTL      = 24 * time.Hour
	DefaultPersistRetain = 30 * 24 * time.Hour
	DefaultSourceTimeout = 10 * time.Second
)

var (
	ErrNodeNotFound     = errors.New("node not found")
	ErrOutboundNotReady = errors.New("node outbound not ready")
)

// Store persists IP quality reports keyed by egress IP in cache.db.
type Store interface {
	UpsertIPQuality(record model.IPQualityRecord) error
	LoadAllIPQuality() ([]model.IPQualityRecord, error)
	DeleteIPQualityOlderThan(cutoffNs int64) error
}

// Config configures the IP quality probing service.
type Config struct {
	Pool             *topology.GlobalNodePool
	Store            Store
	Fetch            FetchFunc
	OnConnLifecycle  func(netutil.ConnLifecycleOp)
	GeoLookup        GeoCountriesFunc
	Providers        []Provider
	CacheTTL         time.Duration
	PersistRetention time.Duration
	SourceTimeout    time.Duration
	Now              func() time.Time
}

type inflightCall struct {
	done   chan struct{}
	report Report
	err    error
}

// Service coordinates multi-source IP quality probing, per-IP deduplication,
// in-memory caching, and SQLite persistence.
type Service struct {
	pool             *topology.GlobalNodePool
	store            Store
	fetch            FetchFunc
	geoLookup        GeoCountriesFunc
	providers        []Provider
	cacheTTL         time.Duration
	persistRetention time.Duration
	sourceTimeout    time.Duration
	now              func() time.Time

	mu       sync.RWMutex
	cache    map[string]Report
	inflight map[string]*inflightCall
}

// NewService constructs a new IP quality probing Service.
func NewService(cfg Config) *Service {
	providers := cfg.Providers
	if len(providers) == 0 {
		providers = DefaultProviders()
	}
	cacheTTL := cfg.CacheTTL
	if cacheTTL <= 0 {
		cacheTTL = DefaultCacheTTL
	}
	persistRetention := cfg.PersistRetention
	if persistRetention <= 0 {
		persistRetention = DefaultPersistRetain
	}
	sourceTimeout := cfg.SourceTimeout
	if sourceTimeout <= 0 {
		sourceTimeout = DefaultSourceTimeout
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	fetchFn := cfg.Fetch
	if fetchFn == nil && cfg.Pool != nil {
		fetchFn = defaultPoolFetch(cfg.Pool, cfg.OnConnLifecycle)
	}

	return &Service{
		pool:             cfg.Pool,
		store:            cfg.Store,
		fetch:            fetchFn,
		geoLookup:        cfg.GeoLookup,
		providers:        providers,
		cacheTTL:         cacheTTL,
		persistRetention: persistRetention,
		sourceTimeout:    sourceTimeout,
		now:              nowFn,
		cache:            make(map[string]Report),
		inflight:         make(map[string]*inflightCall),
	}
}

func defaultPoolFetch(pool *topology.GlobalNodePool, onConnLifecycle func(netutil.ConnLifecycleOp)) FetchFunc {
	return func(ctx context.Context, hash node.Hash, url string) (netutil.OutboundHTTPResult, error) {
		entry, ok := pool.GetEntry(hash)
		if !ok {
			return netutil.OutboundHTTPResult{}, ErrNodeNotFound
		}
		obPtr := entry.Outbound.Load()
		if obPtr == nil {
			return netutil.OutboundHTTPResult{}, outbound.ErrOutboundNotReady
		}
		return netutil.HTTPGetViaOutbound(ctx, *obPtr, url, netutil.OutboundHTTPOptions{
			RequireStatusOK: true,
			OnConnLifecycle: onConnLifecycle,
		})
	}
}

// LoadFromStore restores persisted IP quality reports into memory and prunes stale entries.
func (s *Service) LoadFromStore() error {
	if s == nil || s.store == nil {
		return nil
	}

	cutoff := s.now().Add(-s.persistRetention).UnixNano()
	if err := s.store.DeleteIPQualityOlderThan(cutoff); err != nil {
		log.Printf("[ipquality] prune stale records warning: %v", err)
	}

	records, err := s.store.LoadAllIPQuality()
	if err != nil {
		return fmt.Errorf("load ip quality cache: %w", err)
	}

	loaded := 0
	s.mu.Lock()
	for _, rec := range records {
		ip := normalizeIP(rec.EgressIP)
		if ip == "" || len(rec.ReportJSON) == 0 {
			continue
		}
		var report Report
		if err := json.Unmarshal(rec.ReportJSON, &report); err != nil {
			continue
		}
		report.EgressIP = ip
		if rec.ProbedAtNs > 0 {
			report.ProbedAtNs = rec.ProbedAtNs
			if report.ProbedAt == "" {
				report.ProbedAt = time.Unix(0, rec.ProbedAtNs).UTC().Format(time.RFC3339Nano)
			}
		} else if report.ProbedAt != "" {
			if t, err := time.Parse(time.RFC3339Nano, report.ProbedAt); err == nil {
				report.ProbedAtNs = t.UnixNano()
			}
		}
		if report.RiskLevel == "" {
			if report.RiskScore != nil {
				report.RiskLevel = RiskLevelFromScore(*report.RiskScore)
			} else {
				report.RiskLevel = RiskLevelUnknown
			}
		}
		if report.IPType == "" {
			report.IPType = IPTypeUnknown
		}
		if report.NativeType == "" {
			report.NativeType = NativeTypeUnknown
		}
		if report.Sources == nil {
			report.Sources = []SourceReport{}
		}
		s.cache[ip] = report
		loaded++
	}
	s.mu.Unlock()
	if loaded > 0 {
		log.Printf("Loaded %d IP quality reports from cache.db", loaded)
	}
	return nil
}

// Get returns a deep copy of the cached quality report for the given egress IP, if any.
func (s *Service) Get(egressIP string) (*Report, bool) {
	if s == nil {
		return nil, false
	}
	ip := normalizeIP(egressIP)
	if ip == "" {
		return nil, false
	}
	s.mu.RLock()
	rep, ok := s.cache[ip]
	s.mu.RUnlock()
	if !ok {
		return nil, false
	}
	cp := rep.Clone()
	return &cp, true
}

// Put stores a report directly in memory (and persists it if a store is configured).
// Useful for seeding cache in tests or external updates.
func (s *Service) Put(report Report) error {
	if s == nil {
		return nil
	}
	ip := normalizeIP(report.EgressIP)
	if ip == "" {
		return fmt.Errorf("invalid egress_ip")
	}
	cp := report.Clone()
	cp.EgressIP = ip
	if cp.ProbedAtNs == 0 {
		if cp.ProbedAt != "" {
			if t, err := time.Parse(time.RFC3339Nano, cp.ProbedAt); err == nil {
				cp.ProbedAtNs = t.UnixNano()
			}
		}
		if cp.ProbedAtNs == 0 {
			now := s.now().UTC()
			cp.ProbedAtNs = now.UnixNano()
			cp.ProbedAt = now.Format(time.RFC3339Nano)
		}
	} else if cp.ProbedAt == "" {
		cp.ProbedAt = time.Unix(0, cp.ProbedAtNs).UTC().Format(time.RFC3339Nano)
	}

	s.mu.Lock()
	s.cache[ip] = cp
	s.mu.Unlock()

	if s.store != nil {
		raw, err := json.Marshal(cp)
		if err != nil {
			return fmt.Errorf("marshal ip quality report: %w", err)
		}
		if err := s.store.UpsertIPQuality(model.IPQualityRecord{
			EgressIP:   ip,
			ReportJSON: raw,
			ProbedAtNs: cp.ProbedAtNs,
		}); err != nil {
			return fmt.Errorf("persist ip quality report: %w", err)
		}
	}
	return nil
}

// ProbeNode probes a node's egress IP quality across all configured sources.
// When force is false and a fresh cached report exists for the node's known egress IP,
// the cached report is returned immediately without making external HTTP requests.
func (s *Service) ProbeNode(ctx context.Context, hash node.Hash, force bool) (*ProbeResult, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("ip quality service not initialized")
	}
	entry, ok := s.pool.GetEntry(hash)
	if !ok {
		return nil, ErrNodeNotFound
	}
	if entry.Outbound.Load() == nil {
		return nil, ErrOutboundNotReady
	}

	knownIP := ""
	if addr := entry.GetEgressIP(); addr.IsValid() {
		knownIP = addr.Unmap().String()
	}

	// Fast path: reuse fresh cached report when force is false.
	if !force && knownIP != "" {
		if cached, ok := s.getFresh(knownIP); ok {
			return &ProbeResult{
				NodeHash: hash.Hex(),
				Cached:   true,
				Report:   cached,
			}, nil
		}
	}

	// Singleflight deduplication key: per egress IP when known, else per node hash.
	dedupKey := "node:" + hash.Hex()
	if knownIP != "" {
		dedupKey = "ip:" + knownIP
	}

	s.mu.Lock()
	// Re-check fresh cache under lock before launching network calls.
	if !force && knownIP != "" {
		if rep, ok := s.cache[knownIP]; ok && s.isFresh(rep) {
			s.mu.Unlock()
			return &ProbeResult{
				NodeHash: hash.Hex(),
				Cached:   true,
				Report:   rep.Clone(),
			}, nil
		}
	}
	if call, exists := s.inflight[dedupKey]; exists {
		s.mu.Unlock()
		select {
		case <-call.done:
			if call.err != nil {
				return nil, call.err
			}
			// If this node previously had no known IP or different IP, align it with the observed IP.
			s.maybeUpdateNodeEgress(hash, knownIP, call.report)
			return &ProbeResult{
				NodeHash: hash.Hex(),
				Cached:   true,
				Report:   call.report.Clone(),
			}, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}

	call := &inflightCall{done: make(chan struct{})}
	s.inflight[dedupKey] = call
	s.mu.Unlock()

	go func() {
		probeCtx, cancel := context.WithTimeout(context.Background(), s.sourceTimeout+2*time.Second)
		defer cancel()
		report, err := s.executeProbe(probeCtx, hash, knownIP)

		s.mu.Lock()
		call.report = report
		call.err = err
		close(call.done)
		delete(s.inflight, dedupKey)
		s.mu.Unlock()
	}()

	select {
	case <-call.done:
		if call.err != nil {
			return nil, call.err
		}
		s.maybeUpdateNodeEgress(hash, knownIP, call.report)
		return &ProbeResult{
			NodeHash: hash.Hex(),
			Cached:   false,
			Report:   call.report.Clone(),
		}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *Service) getFresh(ip string) (Report, bool) {
	s.mu.RLock()
	rep, ok := s.cache[ip]
	s.mu.RUnlock()
	if !ok || !s.isFresh(rep) {
		return Report{}, false
	}
	return rep.Clone(), true
}

func (s *Service) isFresh(rep Report) bool {
	if rep.ProbedAtNs <= 0 {
		return false
	}
	age := s.now().Sub(time.Unix(0, rep.ProbedAtNs))
	return age >= 0 && age <= s.cacheTTL
}

func (s *Service) executeProbe(ctx context.Context, hash node.Hash, knownIP string) (Report, error) {
	if s.fetch == nil {
		return Report{}, fmt.Errorf("ip quality fetcher not configured")
	}

	results := make([]SourceReport, len(s.providers))
	var wg sync.WaitGroup
	for i, provider := range s.providers {
		wg.Add(1)
		go func(idx int, p Provider) {
			defer wg.Done()
			pCtx, cancel := context.WithTimeout(ctx, s.sourceTimeout)
			defer cancel()
			results[idx] = p.Probe(pCtx, hash, s.fetch)
		}(i, provider)
	}
	wg.Wait()

	anyOK := false
	var errParts []string
	for _, res := range results {
		if res.OK {
			anyOK = true
			continue
		}
		if res.Error != "" {
			errParts = append(errParts, fmt.Sprintf("%s: %s", res.Source, res.Error))
		}
	}
	if !anyOK {
		if len(errParts) == 0 {
			return Report{}, fmt.Errorf("all IP quality sources failed")
		}
		return Report{}, fmt.Errorf("all IP quality sources failed (%s)", strings.Join(errParts, "; "))
	}

	report := Aggregate(results, knownIP, s.geoLookup, s.now())
	if report.EgressIP == "" {
		return Report{}, fmt.Errorf("unable to determine egress IP from probe sources")
	}

	if err := s.Put(report); err != nil {
		log.Printf("[ipquality] persist report for %s failed: %v", report.EgressIP, err)
	}
	return report, nil
}

func (s *Service) maybeUpdateNodeEgress(hash node.Hash, knownIP string, report Report) {
	if s.pool == nil || report.EgressIP == "" {
		return
	}
	addr, err := netip.ParseAddr(report.EgressIP)
	if err != nil {
		return
	}
	addr = addr.Unmap()
	if knownIP == addr.String() {
		return
	}
	var regionPtr *string
	if report.CountryCode != "" {
		region := report.CountryCode
		regionPtr = &region
	}
	s.pool.UpdateNodeEgressIP(hash, &addr, regionPtr)
}
