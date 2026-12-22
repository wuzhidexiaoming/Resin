package service

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/Resinat/Resin/internal/ipquality"
	"github.com/Resinat/Resin/internal/node"
	"github.com/Resinat/Resin/internal/probe"
	"github.com/Resinat/Resin/internal/subscription"
	"github.com/Resinat/Resin/internal/topology"
)

// ------------------------------------------------------------------
// Nodes
// ------------------------------------------------------------------

// NodeFilters holds query filters for listing nodes.
type NodeFilters struct {
	PlatformID      *string
	SubscriptionID  *string
	Enabled         *bool
	Region          *string
	CircuitOpen     *bool
	HasOutbound     *bool
	EgressIP        *string
	ProbedSince     *time.Time
	TagKeyword      *string
	IPRiskLevel     *ipquality.RiskLevel
	IPType          *ipquality.IPType
	IPNativeType    *ipquality.NativeType
	IPQualityProbed *bool
}

// ListNodes returns nodes from the pool with optional filters.
func (s *ControlPlaneService) ListNodes(filters NodeFilters) ([]NodeSummary, error) {
	var subLookup node.SubLookupFunc
	if s != nil && s.Pool != nil {
		subLookup = s.Pool.MakeSubLookup()
	}

	// If platform_id filter, get the platform view.
	var platformView map[node.Hash]struct{}
	if filters.PlatformID != nil {
		plat, ok := s.Pool.GetPlatform(*filters.PlatformID)
		if !ok {
			return nil, notFound("platform not found")
		}
		platformView = make(map[node.Hash]struct{}, plat.View().Size())
		plat.View().Range(func(h node.Hash) bool {
			platformView[h] = struct{}{}
			return true
		})
	}

	var subNodes map[node.Hash]struct{}
	if filters.SubscriptionID != nil {
		sub := s.SubMgr.Lookup(*filters.SubscriptionID)
		if sub == nil {
			return nil, notFound("subscription not found")
		}
		subNodes = make(map[node.Hash]struct{})
		sub.ManagedNodes().RangeNodes(func(h node.Hash, managed subscription.ManagedNode) bool {
			if managed.Evicted {
				return true
			}
			subNodes[h] = struct{}{}
			return true
		})
	}

	var result []NodeSummary
	appendIfMatched := func(h node.Hash, entry *node.NodeEntry) {
		if !s.nodeEntryMatchesFilters(entry, filters, subLookup) {
			return
		}
		result = append(result, s.nodeEntryToSummary(h, entry))
	}

	appendIfMatchedHash := func(h node.Hash) {
		entry, ok := s.Pool.GetEntry(h)
		if !ok {
			return
		}
		appendIfMatched(h, entry)
	}

	switch {
	case platformView != nil && subNodes != nil:
		// Iterate the smaller candidate set, then intersect by membership.
		if len(platformView) <= len(subNodes) {
			for h := range platformView {
				if _, ok := subNodes[h]; !ok {
					continue
				}
				appendIfMatchedHash(h)
			}
		} else {
			for h := range subNodes {
				if _, ok := platformView[h]; !ok {
					continue
				}
				appendIfMatchedHash(h)
			}
		}
	case platformView != nil:
		for h := range platformView {
			appendIfMatchedHash(h)
		}
	case subNodes != nil:
		for h := range subNodes {
			appendIfMatchedHash(h)
		}
	default:
		s.Pool.Range(func(h node.Hash, entry *node.NodeEntry) bool {
			appendIfMatched(h, entry)
			return true
		})
	}

	if result == nil {
		result = []NodeSummary{}
	}
	return result, nil
}

func (s *ControlPlaneService) nodeEntryMatchesFilters(
	entry *node.NodeEntry,
	filters NodeFilters,
	subLookup node.SubLookupFunc,
) bool {
	// Enabled/disabled filter.
	if filters.Enabled != nil {
		enabled := true
		if subLookup != nil {
			enabled = entry.HasEnabledSubscription(subLookup)
		}
		if enabled != *filters.Enabled {
			return false
		}
	}

	// Node tag fuzzy search filter.
	if filters.TagKeyword != nil {
		keyword := strings.ToLower(strings.TrimSpace(*filters.TagKeyword))
		if keyword != "" {
			matched := false
			for _, subID := range entry.SubscriptionIDs() {
				sub := s.SubMgr.Lookup(subID)
				if sub == nil {
					continue
				}
				managed, ok := sub.ManagedNodes().LoadNode(entry.Hash)
				if !ok {
					continue
				}
				tags := managed.Tags
				for _, tag := range tags {
					displayTag := sub.Name() + "/" + tag
					if strings.Contains(strings.ToLower(displayTag), keyword) {
						matched = true
						break
					}
				}
				if matched {
					break
				}
			}
			if !matched {
				return false
			}
		}
	}

	// Region filter.
	if filters.Region != nil {
		region := entry.GetRegion(nil)
		if s.GeoIP != nil {
			region = entry.GetRegion(s.GeoIP.Lookup)
		}
		if region == "" || region != *filters.Region {
			return false
		}
	}
	// Circuit open filter.
	if filters.CircuitOpen != nil {
		if entry.IsCircuitOpen() != *filters.CircuitOpen {
			return false
		}
	}
	// Has outbound filter.
	if filters.HasOutbound != nil {
		if entry.HasOutbound() != *filters.HasOutbound {
			return false
		}
	}
	// Egress IP filter.
	if filters.EgressIP != nil {
		egressIP := entry.GetEgressIP()
		if !egressIP.IsValid() || egressIP.String() != *filters.EgressIP {
			return false
		}
	}
	// Probed since filter.
	if filters.ProbedSince != nil {
		lastUpdate := entry.LastLatencyProbeAttempt.Load()
		if lastUpdate < filters.ProbedSince.UnixNano() {
			return false
		}
	}
	// IP quality filters.
	if filters.IPQualityProbed != nil ||
		filters.IPRiskLevel != nil ||
		filters.IPType != nil ||
		filters.IPNativeType != nil {
		var quality *ipquality.Report
		if s.IPQuality != nil {
			if egressIP := entry.GetEgressIP(); egressIP.IsValid() {
				if rep, ok := s.IPQuality.Get(egressIP.String()); ok {
					quality = rep
				}
			}
		}
		if filters.IPQualityProbed != nil {
			if (quality != nil) != *filters.IPQualityProbed {
				return false
			}
		}
		if filters.IPRiskLevel != nil {
			if quality == nil || quality.RiskLevel != *filters.IPRiskLevel {
				return false
			}
		}
		if filters.IPType != nil {
			if quality == nil || quality.IPType != *filters.IPType {
				return false
			}
		}
		if filters.IPNativeType != nil {
			if quality == nil || quality.NativeType != *filters.IPNativeType {
				return false
			}
		}
	}
	return true
}

// GetNode returns a single node by hash.
func (s *ControlPlaneService) GetNode(hashStr string) (*NodeSummary, error) {
	h, err := node.ParseHex(hashStr)
	if err != nil {
		return nil, invalidArg("node_hash: invalid format")
	}
	entry, ok := s.Pool.GetEntry(h)
	if !ok {
		return nil, notFound("node not found")
	}
	ns := s.nodeEntryToSummary(h, entry)
	return &ns, nil
}

// DeleteNode removes a node from the global pool by marking it evicted in all
// referencing subscriptions so subsequent refreshes and restarts do not re-add it.
func (s *ControlPlaneService) DeleteNode(hashStr string) error {
	h, err := node.ParseHex(hashStr)
	if err != nil {
		return invalidArg("node_hash: invalid format")
	}
	entry, ok := s.Pool.GetEntry(h)
	if !ok {
		return notFound("node not found")
	}

	for pass := 0; pass < 4; pass++ {
		subIDs := entry.SubscriptionIDs()
		if len(subIDs) == 0 {
			break
		}
		slices.Sort(subIDs)

		for _, subID := range subIDs {
			var sub *subscription.Subscription
			if s.SubMgr != nil {
				sub = s.SubMgr.Lookup(subID)
			}
			if sub == nil {
				s.Pool.RemoveNodeFromSub(h, subID)
				continue
			}

			evicted := false
			sub.WithOpLock(func() {
				lockedSub := s.SubMgr.Lookup(subID)
				if lockedSub == nil {
					s.Pool.RemoveNodeFromSub(h, subID)
					return
				}
				evicted = topology.EvictSubscriptionNodeNoLock(lockedSub, s.Pool, h)
			})
			if evicted && s.Engine != nil {
				s.Engine.MarkSubscriptionNode(subID, h.Hex())
			}
		}

		entry, ok = s.Pool.GetEntry(h)
		if !ok {
			return nil
		}
	}

	return nil
}

// ProbeEgress triggers a synchronous egress probe and returns results.
func (s *ControlPlaneService) ProbeEgress(hashStr string) (*probe.EgressProbeResult, error) {
	h, err := node.ParseHex(hashStr)
	if err != nil {
		return nil, invalidArg("node_hash: invalid format")
	}
	entry, ok := s.Pool.GetEntry(h)
	if !ok {
		return nil, notFound("node not found")
	}
	result, err := s.ProbeMgr.ProbeEgressSync(h)
	if err != nil {
		return nil, internal("egress probe failed", err)
	}
	result.Region = entry.GetRegion(nil)
	if s.GeoIP != nil {
		result.Region = entry.GetRegion(s.GeoIP.Lookup)
	}
	return result, nil
}

// ProbeLatency triggers a synchronous latency probe and returns results.
func (s *ControlPlaneService) ProbeLatency(hashStr string) (*probe.LatencyProbeResult, error) {
	h, err := node.ParseHex(hashStr)
	if err != nil {
		return nil, invalidArg("node_hash: invalid format")
	}
	if _, ok := s.Pool.GetEntry(h); !ok {
		return nil, notFound("node not found")
	}
	result, err := s.ProbeMgr.ProbeLatencySync(h)
	if err != nil {
		return nil, internal("latency probe failed", err)
	}
	return result, nil
}

// ProbeIPQuality triggers a synchronous multi-source egress IP quality probe.
func (s *ControlPlaneService) ProbeIPQuality(ctx context.Context, hashStr string, force bool) (*ipquality.ProbeResult, error) {
	h, err := node.ParseHex(hashStr)
	if err != nil {
		return nil, invalidArg("node_hash: invalid format")
	}
	if _, ok := s.Pool.GetEntry(h); !ok {
		return nil, notFound("node not found")
	}
	if s.IPQuality == nil {
		return nil, internal("ip quality service unavailable", nil)
	}
	result, err := s.IPQuality.ProbeNode(ctx, h, force)
	if err != nil {
		if errors.Is(err, ipquality.ErrNodeNotFound) {
			return nil, notFound("node not found")
		}
		if errors.Is(err, ipquality.ErrOutboundNotReady) {
			return nil, conflict("node outbound not ready")
		}
		return nil, internal("ip quality probe failed: "+err.Error(), err)
	}
	return result, nil
}
