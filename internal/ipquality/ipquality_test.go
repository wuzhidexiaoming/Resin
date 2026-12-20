package ipquality

import (
	"context"
	"errors"
	"net/netip"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Resinat/Resin/internal/netutil"
	"github.com/Resinat/Resin/internal/node"
	"github.com/Resinat/Resin/internal/state"
	"github.com/Resinat/Resin/internal/subscription"
	"github.com/Resinat/Resin/internal/testutil"
	"github.com/Resinat/Resin/internal/topology"
)

func newTestPoolWithNode(t *testing.T, raw string, egressIP string, ready bool) (*topology.GlobalNodePool, node.Hash) {
	t.Helper()
	subMgr := topology.NewSubscriptionManager()
	sub := subscription.NewSubscription("sub-1", "sub-a", "https://example.com/a", true, false)
	subMgr.Register(sub)

	pool := topology.NewGlobalNodePool(topology.PoolConfig{
		SubLookup:              subMgr.Lookup,
		GeoLookup:              func(netip.Addr) string { return "us" },
		MaxLatencyTableEntries: 16,
		MaxConsecutiveFailures: func() int { return 3 },
	})
	hash := node.HashFromRawOptions([]byte(raw))
	pool.AddNodeFromSub(hash, []byte(raw), sub.ID)
	sub.ManagedNodes().StoreNode(hash, subscription.ManagedNode{Tags: []string{"node-a"}})

	entry, ok := pool.GetEntry(hash)
	if !ok {
		t.Fatalf("node missing after add")
	}
	if egressIP != "" {
		entry.SetEgressIP(netip.MustParseAddr(egressIP))
	}
	if ready {
		ob := testutil.NewNoopOutbound()
		entry.Outbound.Store(&ob)
	}
	return pool, hash
}

func TestProviders_ParseSuccessAndErrors(t *testing.T) {
	ctx := context.Background()
	h := node.HashFromRawOptions([]byte(`{"type":"ss","server":"1.1.1.1","port":443}`))

	t.Run("ippure", func(t *testing.T) {
		p := &IPPureProvider{}
		rep := p.Probe(ctx, h, func(_ context.Context, _ node.Hash, _ string) (netutil.OutboundHTTPResult, error) {
			return netutil.OutboundHTTPResult{
				Body: []byte(`{
					"ip": "198.51.100.7",
					"asn": 7922,
					"asOrganization": "Comcast Cable Communications",
					"countryCode": "US",
					"city": "Los Angeles",
					"fraudScore": 12,
					"isResidential": true,
					"isBroadcast": false
				}`),
				Latency: 40 * time.Millisecond,
			}, nil
		})
		if !rep.OK {
			t.Fatalf("expected OK, got error=%q", rep.Error)
		}
		if rep.ObservedIP != "198.51.100.7" || rep.ASN != 7922 || rep.CountryCode != "us" || rep.City != "Los Angeles" {
			t.Fatalf("unexpected metadata: %+v", rep)
		}
		if rep.RiskScore == nil || *rep.RiskScore != 12 {
			t.Fatalf("risk score: got %v, want 12", rep.RiskScore)
		}
		if rep.IPType != IPTypeResidential || rep.NativeType != NativeTypeNative {
			t.Fatalf("type/native: got %q/%q", rep.IPType, rep.NativeType)
		}
	})

	t.Run("ipapi.is", func(t *testing.T) {
		p := &IPAPIsProvider{}
		rep := p.Probe(ctx, h, func(_ context.Context, _ node.Hash, _ string) (netutil.OutboundHTTPResult, error) {
			return netutil.OutboundHTTPResult{
				Body: []byte(`{
					"ip": "203.0.113.42",
					"is_datacenter": true,
					"is_vpn": true,
					"is_proxy": false,
					"is_tor": false,
					"is_abuser": false,
					"company": {
						"name": "PacketHub SA",
						"abuser_score": "0.0117 (Elevated)",
						"type": "hosting"
					},
					"asn": {
						"asn": 14061,
						"org": "DigitalOcean LLC",
						"country": "US",
						"type": "hosting"
					},
					"location": {
						"country_code": "JP",
						"city": "Tokyo"
					}
				}`),
			}, nil
		})
		if !rep.OK {
			t.Fatalf("expected OK, got error=%q", rep.Error)
		}
		if rep.ObservedIP != "203.0.113.42" || rep.ASN != 14061 || rep.CountryCode != "jp" || rep.RegisteredCountry != "us" {
			t.Fatalf("unexpected metadata: %+v", rep)
		}
		if rep.IPType != IPTypeDatacenter || rep.NativeType != NativeTypeBroadcast {
			t.Fatalf("type/native: got %q/%q", rep.IPType, rep.NativeType)
		}
		if rep.RiskScore == nil || *rep.RiskScore < 50 {
			t.Fatalf("expected elevated/vpn risk score >= 50, got %v", rep.RiskScore)
		}
		if rep.Flags.VPN == nil || !*rep.Flags.VPN || rep.Flags.Datacenter == nil || !*rep.Flags.Datacenter {
			t.Fatalf("unexpected flags: %+v", rep.Flags)
		}
	})

	t.Run("ip-api.com", func(t *testing.T) {
		p := &IPAPIProvider{}
		rep := p.Probe(ctx, h, func(_ context.Context, _ node.Hash, _ string) (netutil.OutboundHTTPResult, error) {
			return netutil.OutboundHTTPResult{
				Body: []byte(`{
					"status": "success",
					"query": "198.51.100.88",
					"countryCode": "SG",
					"city": "Singapore",
					"isp": "Vultr Holdings, LLC",
					"org": "Vultr",
					"as": "AS20473 The Constant Company, LLC",
					"mobile": false,
					"proxy": true,
					"hosting": true
				}`),
			}, nil
		})
		if !rep.OK {
			t.Fatalf("expected OK, got error=%q", rep.Error)
		}
		if rep.ASN != 20473 || rep.CountryCode != "sg" || rep.IPType != IPTypeDatacenter {
			t.Fatalf("unexpected ip-api report: %+v", rep)
		}
		if rep.Flags.Proxy == nil || !*rep.Flags.Proxy || rep.Flags.Datacenter == nil || !*rep.Flags.Datacenter {
			t.Fatalf("unexpected ip-api flags: %+v", rep.Flags)
		}

		// Non-success status returns !OK.
		failRep := p.Probe(ctx, h, func(_ context.Context, _ node.Hash, _ string) (netutil.OutboundHTTPResult, error) {
			return netutil.OutboundHTTPResult{Body: []byte(`{"status":"fail","message":"reserved range"}`)}, nil
		})
		if failRep.OK || !strings.Contains(failRep.Error, "reserved range") {
			t.Fatalf("expected fail status error, got %+v", failRep)
		}
	})
}

func TestAggregate_PriorityAndFallbacks(t *testing.T) {
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)

	t.Run("prefers ippure score and merges flags conservatively", func(t *testing.T) {
		sources := []SourceReport{
			{
				Source:      SourceIPPure,
				Label:       "IPPure",
				OK:          true,
				ObservedIP:  "203.0.113.10",
				RiskScore:   intPtr(18),
				IPType:      IPTypeResidential,
				NativeType:  NativeTypeNative,
				CountryCode: "us",
				ASN:         7922,
				Org:         "Comcast",
				Flags:       RiskFlags{Proxy: boolPtr(false), Datacenter: boolPtr(false)},
			},
			{
				Source:      SourceIPAPIs,
				Label:       "ipapi.is",
				OK:          true,
				ObservedIP:  "203.0.113.10",
				RiskScore:   intPtr(60),
				IPType:      IPTypeResidential,
				CountryCode: "us",
				Flags:       RiskFlags{Proxy: boolPtr(true), VPN: boolPtr(false)},
			},
		}
		rep := Aggregate(sources, "", nil, now)
		if rep.EgressIP != "203.0.113.10" {
			t.Fatalf("egress_ip: got %q", rep.EgressIP)
		}
		if rep.RiskScore == nil || *rep.RiskScore != 18 || rep.RiskScoreEstimated {
			t.Fatalf("expected ippure score 18 (non-estimated), got %v estimated=%v", rep.RiskScore, rep.RiskScoreEstimated)
		}
		if rep.RiskLevel != RiskLevelLow {
			t.Fatalf("risk level: got %q, want %q", rep.RiskLevel, RiskLevelLow)
		}
		if rep.Flags.Proxy == nil || !*rep.Flags.Proxy {
			t.Fatalf("conservative merge should preserve Proxy=true")
		}
	})

	t.Run("heuristic score fallback and geoip native fallback when only ip-api succeeds", func(t *testing.T) {
		sources := []SourceReport{
			{Source: SourceIPPure, Label: "IPPure", OK: false, Error: "429 rate limited"},
			{Source: SourceIPAPIs, Label: "ipapi.is", OK: false, Error: "timeout"},
			{
				Source:      SourceIPAPI,
				Label:       "ip-api.com",
				OK:          true,
				ObservedIP:  "198.51.100.55",
				IPType:      IPTypeDatacenter,
				CountryCode: "jp",
				ISP:         "Hosting Corp",
				ASN:         65001,
				Flags:       RiskFlags{Proxy: boolPtr(true), Datacenter: boolPtr(true)},
			},
		}
		rep := Aggregate(sources, "", func(netip.Addr) (string, string) {
			return "jp", "us"
		}, now)

		if rep.NativeType != NativeTypeBroadcast {
			t.Fatalf("expected broadcast via geoip fallback, got %q", rep.NativeType)
		}
		if rep.RegisteredCountry != "us" {
			t.Fatalf("registered_country: got %q, want us", rep.RegisteredCountry)
		}
		if !rep.RiskScoreEstimated || rep.RiskScore == nil || *rep.RiskScore != 80 {
			// base 10 + proxy 35 + datacenter 25 + broadcast 10 = 80
			t.Fatalf("expected estimated score 80, got %v estimated=%v", rep.RiskScore, rep.RiskScoreEstimated)
		}
		if rep.RiskLevel != RiskLevelHigh {
			t.Fatalf("risk level: got %q, want %q", rep.RiskLevel, RiskLevelHigh)
		}
	})
}

func TestService_CachePersistenceForceAndDedup(t *testing.T) {
	root := t.TempDir()
	engine, closer, err := state.PersistenceBootstrap(
		filepath.Join(root, "state"),
		filepath.Join(root, "cache"),
	)
	if err != nil {
		t.Fatalf("PersistenceBootstrap: %v", err)
	}
	t.Cleanup(func() { _ = closer.Close() })

	subMgr := topology.NewSubscriptionManager()
	sub := subscription.NewSubscription("sub-1", "sub-a", "https://example.com/a", true, false)
	subMgr.Register(sub)
	pool := topology.NewGlobalNodePool(topology.PoolConfig{
		SubLookup:              subMgr.Lookup,
		GeoLookup:              func(netip.Addr) string { return "us" },
		MaxLatencyTableEntries: 16,
		MaxConsecutiveFailures: func() int { return 3 },
	})

	addReadyNode := func(raw string, ip string) node.Hash {
		h := node.HashFromRawOptions([]byte(raw))
		pool.AddNodeFromSub(h, []byte(raw), sub.ID)
		sub.ManagedNodes().StoreNode(h, subscription.ManagedNode{Tags: []string{"t"}})
		entry, _ := pool.GetEntry(h)
		if ip != "" {
			entry.SetEgressIP(netip.MustParseAddr(ip))
		}
		ob := testutil.NewNoopOutbound()
		entry.Outbound.Store(&ob)
		return h
	}

	h1 := addReadyNode(`{"type":"ss","server":"1.1.1.1","port":443}`, "203.0.113.99")
	h2 := addReadyNode(`{"type":"ss","server":"2.2.2.2","port":443}`, "203.0.113.99")
	hNoIP := addReadyNode(`{"type":"ss","server":"3.3.3.3","port":443}`, "")

	var fetchCalls atomic.Int32
	gate := make(chan struct{})
	var releaseOnce sync.Once

	nowTime := time.Date(2026, 6, 1, 10, 0, 0, 0, time.UTC)
	svc := NewService(Config{
		Pool:  pool,
		Store: engine,
		Now:   func() time.Time { return nowTime },
		Providers: []Provider{
			&IPPureProvider{URL: "https://mock.ippure/info"},
		},
		Fetch: func(ctx context.Context, h node.Hash, _ string) (netutil.OutboundHTTPResult, error) {
			fetchCalls.Add(1)
			if h == h1 || h == h2 {
				select {
				case <-gate:
				case <-ctx.Done():
					return netutil.OutboundHTTPResult{}, ctx.Err()
				}
				return netutil.OutboundHTTPResult{
					Body: []byte(`{"ip":"203.0.113.99","fraudScore":14,"isResidential":true,"isBroadcast":false,"countryCode":"US","asn":7922,"asOrganization":"Comcast"}`),
				}, nil
			}
			return netutil.OutboundHTTPResult{
				Body: []byte(`{"ip":"198.51.100.77","fraudScore":68,"isResidential":false,"isBroadcast":true,"countryCode":"JP","asn":14061,"asOrganization":"DO"}`),
			}, nil
		},
	})

	// 1. Concurrent probes on two nodes sharing the same egress IP must deduplicate to 1 upstream call.
	var wg sync.WaitGroup
	var r1, r2 *ProbeResult
	var e1, e2 error
	wg.Add(2)
	go func() {
		defer wg.Done()
		r1, e1 = svc.ProbeNode(context.Background(), h1, false)
	}()
	go func() {
		defer wg.Done()
		// Wait briefly so h1 registers inflight, then release.
		time.Sleep(25 * time.Millisecond)
		go func() {
			time.Sleep(25 * time.Millisecond)
			releaseOnce.Do(func() { close(gate) })
		}()
		r2, e2 = svc.ProbeNode(context.Background(), h2, false)
	}()
	wg.Wait()

	if e1 != nil || e2 != nil {
		t.Fatalf("concurrent probe errors: e1=%v, e2=%v", e1, e2)
	}
	if fetchCalls.Load() != 1 {
		t.Fatalf("expected singleflight deduplication to 1 fetch call, got %d", fetchCalls.Load())
	}
	if r1.Report.EgressIP != "203.0.113.99" || r2.Report.EgressIP != "203.0.113.99" {
		t.Fatalf("unexpected reports: r1=%+v r2=%+v", r1, r2)
	}

	// 2. Subsequent call with force=false returns cached result without calling fetch.
	rCached, err := svc.ProbeNode(context.Background(), h2, false)
	if err != nil {
		t.Fatalf("cached probe error: %v", err)
	}
	if !rCached.Cached {
		t.Fatalf("expected cached=true")
	}
	if fetchCalls.Load() != 1 {
		t.Fatalf("cached call should not fetch; calls=%d", fetchCalls.Load())
	}

	// 3. force=true bypasses cache and re-fetches.
	rForced, err := svc.ProbeNode(context.Background(), h1, true)
	if err != nil {
		t.Fatalf("forced probe error: %v", err)
	}
	if rForced.Cached {
		t.Fatalf("expected cached=false on force=true")
	}
	if fetchCalls.Load() != 2 {
		t.Fatalf("forced call should trigger fetch; calls=%d", fetchCalls.Load())
	}

	// 4. Node without egress IP gets its egress IP backfilled from probe.
	rBackfill, err := svc.ProbeNode(context.Background(), hNoIP, false)
	if err != nil {
		t.Fatalf("backfill probe error: %v", err)
	}
	if rBackfill.Report.EgressIP != "198.51.100.77" {
		t.Fatalf("expected observed IP 198.51.100.77, got %q", rBackfill.Report.EgressIP)
	}
	entryNoIP, _ := pool.GetEntry(hNoIP)
	if got := entryNoIP.GetEgressIP().String(); got != "198.51.100.77" {
		t.Fatalf("node egress IP not backfilled: got %q", got)
	}

	// 5. Reload into a fresh Service instance from cache.db and verify persistence!
	reloaded := NewService(Config{
		Pool:  pool,
		Store: engine,
		Now:   func() time.Time { return nowTime },
	})
	if err := reloaded.LoadFromStore(); err != nil {
		t.Fatalf("LoadFromStore: %v", err)
	}
	rep, ok := reloaded.Get("203.0.113.99")
	if !ok || rep.RiskScore == nil || *rep.RiskScore != 14 {
		t.Fatalf("expected persisted report for 203.0.113.99, got ok=%v rep=%+v", ok, rep)
	}
	rep2, ok := reloaded.Get("198.51.100.77")
	if !ok || rep2.RiskLevel != RiskLevelHigh {
		t.Fatalf("expected persisted high-risk report for 198.51.100.77, got ok=%v rep=%+v", ok, rep2)
	}
}

func TestService_Errors(t *testing.T) {
	pool, hashNotReady := newTestPoolWithNode(t, `{"type":"ss","server":"1.1.1.1","port":443}`, "", false)
	svc := NewService(Config{
		Pool: pool,
		Providers: []Provider{
			&IPPureProvider{},
		},
		Fetch: func(_ context.Context, _ node.Hash, _ string) (netutil.OutboundHTTPResult, error) {
			return netutil.OutboundHTTPResult{}, errors.New("upstream down")
		},
	})

	if _, err := svc.ProbeNode(context.Background(), node.HashFromRawOptions([]byte(`missing`)), false); !errors.Is(err, ErrNodeNotFound) {
		t.Fatalf("expected ErrNodeNotFound, got %v", err)
	}
	if _, err := svc.ProbeNode(context.Background(), hashNotReady, false); !errors.Is(err, ErrOutboundNotReady) {
		t.Fatalf("expected ErrOutboundNotReady, got %v", err)
	}

	// Ready node where all providers fail.
	pool2, hashReady := newTestPoolWithNode(t, `{"type":"ss","server":"2.2.2.2","port":443}`, "203.0.113.1", true)
	svc2 := NewService(Config{
		Pool: pool2,
		Providers: []Provider{
			&IPPureProvider{},
		},
		Fetch: func(_ context.Context, _ node.Hash, _ string) (netutil.OutboundHTTPResult, error) {
			return netutil.OutboundHTTPResult{}, errors.New("boom")
		},
	})
	if _, err := svc2.ProbeNode(context.Background(), hashReady, false); err == nil || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("expected aggregated provider error, got %v", err)
	}
}
