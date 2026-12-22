package api

import (
	"context"
	"net/http"
	"net/netip"
	"testing"
	"time"

	"github.com/Resinat/Resin/internal/config"
	"github.com/Resinat/Resin/internal/ipquality"
	"github.com/Resinat/Resin/internal/netutil"
	"github.com/Resinat/Resin/internal/node"
	"github.com/Resinat/Resin/internal/probe"
	"github.com/Resinat/Resin/internal/service"
	"github.com/Resinat/Resin/internal/subscription"
	"github.com/Resinat/Resin/internal/testutil"
)

func addNodeForNodeListTest(t *testing.T, cp *service.ControlPlaneService, sub *subscription.Subscription, raw string, egressIP string) {
	addNodeForNodeListTestWithTag(t, cp, sub, raw, egressIP, "tag")
}

func addNodeForNodeListTestWithTag(
	t *testing.T,
	cp *service.ControlPlaneService,
	sub *subscription.Subscription,
	raw string,
	egressIP string,
	tag string,
) {
	t.Helper()

	hash := node.HashFromRawOptions([]byte(raw))
	cp.Pool.AddNodeFromSub(hash, []byte(raw), sub.ID)
	sub.ManagedNodes().StoreNode(hash, subscription.ManagedNode{Tags: []string{tag}})

	if egressIP == "" {
		return
	}
	entry, ok := cp.Pool.GetEntry(hash)
	if !ok {
		t.Fatalf("node %s missing after add", hash.Hex())
	}
	entry.SetEgressIP(netip.MustParseAddr(egressIP))
}

func markNodeHealthyForNodeListTest(t *testing.T, cp *service.ControlPlaneService, raw string) {
	t.Helper()

	hash := node.HashFromRawOptions([]byte(raw))
	entry, ok := cp.Pool.GetEntry(hash)
	if !ok {
		t.Fatalf("node %s missing after add", hash.Hex())
	}
	ob := testutil.NewNoopOutbound()
	entry.Outbound.Store(&ob)
	entry.CircuitOpenSince.Store(0)
}

func TestHandleListNodes_TagKeywordFiltersByNodeName(t *testing.T) {
	srv, cp, _ := newControlPlaneTestServer(t)

	subA := subscription.NewSubscription("11111111-1111-1111-1111-111111111111", "sub-a", "https://example.com/a", true, false)
	cp.SubMgr.Register(subA)

	addNodeForNodeListTestWithTag(t, cp, subA, `{"type":"ss","server":"1.1.1.1","port":443}`, "", "hongkong-fast-01")
	addNodeForNodeListTestWithTag(t, cp, subA, `{"type":"ss","server":"2.2.2.2","port":443}`, "", "japan-slow-01")

	rec := doJSONRequest(
		t,
		srv,
		http.MethodGet,
		"/api/v1/nodes?subscription_id="+subA.ID+"&tag_keyword=FAST",
		nil,
		true,
	)
	if rec.Code != http.StatusOK {
		t.Fatalf("list nodes with tag_keyword status: got %d, want %d, body=%s", rec.Code, http.StatusOK, rec.Body.String())
	}
	body := decodeJSONMap(t, rec)
	if body["total"] != float64(1) {
		t.Fatalf("tag_keyword total: got %v, want 1", body["total"])
	}
}

func TestHandleListNodes_UniqueEgressIPsUsesFilteredResult(t *testing.T) {
	srv, cp, _ := newControlPlaneTestServer(t)

	subA := subscription.NewSubscription("11111111-1111-1111-1111-111111111111", "sub-a", "https://example.com/a", true, false)
	subB := subscription.NewSubscription("22222222-2222-2222-2222-222222222222", "sub-b", "https://example.com/b", true, false)
	cp.SubMgr.Register(subA)
	cp.SubMgr.Register(subB)

	const rawA1 = `{"type":"ss","server":"1.1.1.1","port":443}`
	const rawA2 = `{"type":"ss","server":"2.2.2.2","port":443}`
	const rawA3 = `{"type":"ss","server":"3.3.3.3","port":443}`
	const rawA4 = `{"type":"ss","server":"4.4.4.4","port":443}`
	const rawB1 = `{"type":"ss","server":"5.5.5.5","port":443}`

	addNodeForNodeListTest(t, cp, subA, rawA1, "203.0.113.10")
	addNodeForNodeListTest(t, cp, subA, rawA2, "203.0.113.10")
	addNodeForNodeListTest(t, cp, subA, rawA3, "203.0.113.11")
	addNodeForNodeListTest(t, cp, subA, rawA4, "")
	addNodeForNodeListTest(t, cp, subB, rawB1, "203.0.113.99")

	// Healthy condition: has outbound + not circuit-open.
	markNodeHealthyForNodeListTest(t, cp, rawA1)
	markNodeHealthyForNodeListTest(t, cp, rawA2)

	rec := doJSONRequest(t, srv, http.MethodGet, "/api/v1/nodes?subscription_id="+subA.ID, nil, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("list nodes status: got %d, want %d, body=%s", rec.Code, http.StatusOK, rec.Body.String())
	}
	body := decodeJSONMap(t, rec)
	if body["total"] != float64(4) {
		t.Fatalf("total: got %v, want 4", body["total"])
	}
	if body["unique_egress_ips"] != float64(2) {
		t.Fatalf("unique_egress_ips: got %v, want 2", body["unique_egress_ips"])
	}
	if body["unique_healthy_egress_ips"] != float64(1) {
		t.Fatalf("unique_healthy_egress_ips: got %v, want 1", body["unique_healthy_egress_ips"])
	}

	rec = doJSONRequest(
		t,
		srv,
		http.MethodGet,
		"/api/v1/nodes?subscription_id="+subA.ID+"&limit=1",
		nil,
		true,
	)
	if rec.Code != http.StatusOK {
		t.Fatalf("list nodes paged status: got %d, want %d, body=%s", rec.Code, http.StatusOK, rec.Body.String())
	}
	body = decodeJSONMap(t, rec)
	if body["total"] != float64(4) {
		t.Fatalf("paged total: got %v, want 4", body["total"])
	}
	if body["unique_egress_ips"] != float64(2) {
		t.Fatalf("paged unique_egress_ips: got %v, want 2", body["unique_egress_ips"])
	}
	if body["unique_healthy_egress_ips"] != float64(1) {
		t.Fatalf("paged unique_healthy_egress_ips: got %v, want 1", body["unique_healthy_egress_ips"])
	}

	rec = doJSONRequest(
		t,
		srv,
		http.MethodGet,
		"/api/v1/nodes?subscription_id="+subA.ID+"&egress_ip=203.0.113.10",
		nil,
		true,
	)
	if rec.Code != http.StatusOK {
		t.Fatalf("list nodes with egress filter status: got %d, want %d, body=%s", rec.Code, http.StatusOK, rec.Body.String())
	}
	body = decodeJSONMap(t, rec)
	if body["total"] != float64(2) {
		t.Fatalf("filtered total: got %v, want 2", body["total"])
	}
	if body["unique_egress_ips"] != float64(1) {
		t.Fatalf("filtered unique_egress_ips: got %v, want 1", body["unique_egress_ips"])
	}
	if body["unique_healthy_egress_ips"] != float64(1) {
		t.Fatalf("filtered unique_healthy_egress_ips: got %v, want 1", body["unique_healthy_egress_ips"])
	}
}

func TestHandleListNodes_IncludesReferenceLatencyMs(t *testing.T) {
	srv, cp, runtimeCfg := newControlPlaneTestServer(t)

	cfg := config.NewDefaultRuntimeConfig()
	cfg.LatencyAuthorities = []string{"cloudflare.com", "github.com", "google.com"}
	runtimeCfg.Store(cfg)

	subA := subscription.NewSubscription("11111111-1111-1111-1111-111111111111", "sub-a", "https://example.com/a", true, false)
	cp.SubMgr.Register(subA)

	raw := `{"type":"ss","server":"1.1.1.1","port":443}`
	hash := node.HashFromRawOptions([]byte(raw))
	addNodeForNodeListTest(t, cp, subA, raw, "203.0.113.10")

	entry, ok := cp.Pool.GetEntry(hash)
	if !ok {
		t.Fatalf("node %s missing after add", hash.Hex())
	}
	entry.LatencyTable.LoadEntry("cloudflare.com", node.DomainLatencyStats{
		Ewma:        40 * time.Millisecond,
		LastUpdated: time.Now(),
	})
	entry.LatencyTable.LoadEntry("github.com", node.DomainLatencyStats{
		Ewma:        80 * time.Millisecond,
		LastUpdated: time.Now(),
	})
	entry.LatencyTable.LoadEntry("example.com", node.DomainLatencyStats{
		Ewma:        10 * time.Millisecond,
		LastUpdated: time.Now(),
	})

	rec := doJSONRequest(t, srv, http.MethodGet, "/api/v1/nodes?subscription_id="+subA.ID, nil, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("list nodes status: got %d, want %d, body=%s", rec.Code, http.StatusOK, rec.Body.String())
	}

	body := decodeJSONMap(t, rec)
	items, ok := body["items"].([]any)
	if !ok || len(items) != 1 {
		t.Fatalf("items mismatch: got %T len=%d", body["items"], len(items))
	}
	item, ok := items[0].(map[string]any)
	if !ok {
		t.Fatalf("item type: got %T", items[0])
	}
	if item["reference_latency_ms"] != float64(60) {
		t.Fatalf("reference_latency_ms: got %v, want 60", item["reference_latency_ms"])
	}
}

func TestHandleProbeEgress_ReturnsRegion(t *testing.T) {
	srv, cp, _ := newControlPlaneTestServer(t)

	sub := subscription.NewSubscription("11111111-1111-1111-1111-111111111111", "sub-a", "https://example.com/a", true, false)
	cp.SubMgr.Register(sub)

	raw := []byte(`{"type":"ss","server":"1.1.1.1","port":443}`)
	hash := node.HashFromRawOptions(raw)
	cp.Pool.AddNodeFromSub(hash, raw, sub.ID)
	sub.ManagedNodes().StoreNode(hash, subscription.ManagedNode{Tags: []string{"tag"}})

	entry, ok := cp.Pool.GetEntry(hash)
	if !ok {
		t.Fatalf("node %s missing after add", hash.Hex())
	}
	ob := testutil.NewNoopOutbound()
	entry.Outbound.Store(&ob)

	cp.ProbeMgr = probe.NewProbeManager(probe.ProbeConfig{
		Pool: cp.Pool,
		Fetcher: func(_ node.Hash, _ string) (netutil.OutboundHTTPResult, error) {
			return netutil.OutboundHTTPResult{Body: []byte("ip=203.0.113.88\nloc=JP"), Latency: 25 * time.Millisecond}, nil
		},
	})

	rec := doJSONRequest(t, srv, http.MethodPost, "/api/v1/nodes/"+hash.Hex()+"/actions/probe-egress", nil, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("probe-egress status: got %d, want %d, body=%s", rec.Code, http.StatusOK, rec.Body.String())
	}
	body := decodeJSONMap(t, rec)
	if body["egress_ip"] != "203.0.113.88" {
		t.Fatalf("egress_ip: got %v, want %q", body["egress_ip"], "203.0.113.88")
	}
	if body["region"] != "jp" {
		t.Fatalf("region: got %v, want %q", body["region"], "jp")
	}
}

func TestHandleListNodes_EnabledFilter(t *testing.T) {
	srv, cp, _ := newControlPlaneTestServer(t)

	subEnabled := subscription.NewSubscription("11111111-1111-1111-1111-111111111111", "sub-enabled", "https://example.com/a", true, false)
	subDisabled := subscription.NewSubscription("22222222-2222-2222-2222-222222222222", "sub-disabled", "https://example.com/b", false, false)
	cp.SubMgr.Register(subEnabled)
	cp.SubMgr.Register(subDisabled)

	addNodeForNodeListTestWithTag(t, cp, subEnabled, `{"type":"ss","server":"1.1.1.1","port":443}`, "", "enabled-tag")
	addNodeForNodeListTestWithTag(t, cp, subDisabled, `{"type":"ss","server":"2.2.2.2","port":443}`, "", "disabled-tag")

	rec := doJSONRequest(t, srv, http.MethodGet, "/api/v1/nodes?enabled=true", nil, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("enabled=true status: got %d, want %d, body=%s", rec.Code, http.StatusOK, rec.Body.String())
	}
	body := decodeJSONMap(t, rec)
	if body["total"] != float64(1) {
		t.Fatalf("enabled=true total: got %v, want 1", body["total"])
	}

	rec = doJSONRequest(t, srv, http.MethodGet, "/api/v1/nodes?enabled=false", nil, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("enabled=false status: got %d, want %d, body=%s", rec.Code, http.StatusOK, rec.Body.String())
	}
	body = decodeJSONMap(t, rec)
	if body["total"] != float64(1) {
		t.Fatalf("enabled=false total: got %v, want 1", body["total"])
	}
}

func TestHandleProbeIPQuality_AndFiltersSorting(t *testing.T) {
	srv, cp, _ := newControlPlaneTestServer(t)

	sub := subscription.NewSubscription("11111111-1111-1111-1111-111111111111", "sub-a", "https://example.com/a", true, false)
	cp.SubMgr.Register(sub)

	rawClean := `{"type":"ss","server":"1.1.1.1","port":443}`
	rawRisky := `{"type":"ss","server":"2.2.2.2","port":443}`
	rawUnprobed := `{"type":"ss","server":"3.3.3.3","port":443}`
	addNodeForNodeListTestWithTag(t, cp, sub, rawClean, "198.51.100.1", "alpha-clean")
	addNodeForNodeListTestWithTag(t, cp, sub, rawRisky, "198.51.100.2", "beta-risky")
	addNodeForNodeListTestWithTag(t, cp, sub, rawUnprobed, "198.51.100.3", "gamma-unprobed")
	markNodeHealthyForNodeListTest(t, cp, rawClean)
	markNodeHealthyForNodeListTest(t, cp, rawRisky)

	hashClean := node.HashFromRawOptions([]byte(rawClean))
	hashRisky := node.HashFromRawOptions([]byte(rawRisky))

	fetchCount := 0
	cp.IPQuality = ipquality.NewService(ipquality.Config{
		Pool:  cp.Pool,
		Store: cp.Engine,
		Providers: []ipquality.Provider{
			&ipquality.IPPureProvider{},
		},
		Fetch: func(_ context.Context, h node.Hash, _ string) (netutil.OutboundHTTPResult, error) {
			fetchCount++
			if h == hashClean {
				return netutil.OutboundHTTPResult{
					Body: []byte(`{"ip":"198.51.100.1","fraudScore":10,"isResidential":true,"isBroadcast":false,"countryCode":"US","asn":7922,"asOrganization":"Comcast"}`),
				}, nil
			}
			return netutil.OutboundHTTPResult{
				Body: []byte(`{"ip":"198.51.100.2","fraudScore":82,"isResidential":false,"isBroadcast":true,"countryCode":"JP","asn":14061,"asOrganization":"DO"}`),
			}, nil
		},
	})

	// 1. Probe clean node (empty body).
	rec := doJSONRequest(t, srv, http.MethodPost, "/api/v1/nodes/"+hashClean.Hex()+"/actions/probe-ip-quality", nil, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("probe clean status: got %d, body=%s", rec.Code, rec.Body.String())
	}
	res1 := decodeJSONMap(t, rec)
	if res1["cached"] != false {
		t.Fatalf("expected cached=false, got %v", res1["cached"])
	}

	// 2. Second probe without force returns cached=true.
	rec = doJSONRequest(t, srv, http.MethodPost, "/api/v1/nodes/"+hashClean.Hex()+"/actions/probe-ip-quality", nil, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("probe clean cached status: got %d, body=%s", rec.Code, rec.Body.String())
	}
	resCached := decodeJSONMap(t, rec)
	if resCached["cached"] != true || fetchCount != 1 {
		t.Fatalf("expected cached=true & fetchCount=1, got cached=%v fetchCount=%d", resCached["cached"], fetchCount)
	}

	// 3. Probe with JSON body force=true bypasses cache.
	rec = doJSONRequest(t, srv, http.MethodPost, "/api/v1/nodes/"+hashClean.Hex()+"/actions/probe-ip-quality", map[string]any{"force": true}, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("probe clean forced status: got %d, body=%s", rec.Code, rec.Body.String())
	}
	resForced := decodeJSONMap(t, rec)
	if resForced["cached"] != false || fetchCount != 2 {
		t.Fatalf("expected cached=false & fetchCount=2, got cached=%v fetchCount=%d", resForced["cached"], fetchCount)
	}

	// 4. Probe risky node via query ?force=true.
	rec = doJSONRequest(t, srv, http.MethodPost, "/api/v1/nodes/"+hashRisky.Hex()+"/actions/probe-ip-quality?force=true", nil, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("probe risky status: got %d, body=%s", rec.Code, rec.Body.String())
	}

	// 5. Filter by ip_quality_probed, ip_risk_level, ip_type, ip_native_type.
	rec = doJSONRequest(t, srv, http.MethodGet, "/api/v1/nodes?ip_quality_probed=true", nil, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("filter probed status: got %d", rec.Code)
	}
	if decodeJSONMap(t, rec)["total"] != float64(2) {
		t.Fatalf("expected 2 probed nodes")
	}

	rec = doJSONRequest(t, srv, http.MethodGet, "/api/v1/nodes?ip_quality_probed=false", nil, true)
	if decodeJSONMap(t, rec)["total"] != float64(1) {
		t.Fatalf("expected 1 unprobed node")
	}

	rec = doJSONRequest(t, srv, http.MethodGet, "/api/v1/nodes?ip_risk_level=very_low&ip_type=residential&ip_native_type=native", nil, true)
	if decodeJSONMap(t, rec)["total"] != float64(1) {
		t.Fatalf("expected 1 clean residential native node")
	}

	rec = doJSONRequest(t, srv, http.MethodGet, "/api/v1/nodes?ip_risk_level=invalid", nil, true)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid ip_risk_level, got %d", rec.Code)
	}

	// 6. Sort by ip_risk_score asc and desc: unprobed node MUST remain last in both!
	for _, tc := range []struct {
		order    string
		wantTags []string
	}{
		{order: "asc", wantTags: []string{"sub-a/alpha-clean", "sub-a/beta-risky", "sub-a/gamma-unprobed"}},
		{order: "desc", wantTags: []string{"sub-a/beta-risky", "sub-a/alpha-clean", "sub-a/gamma-unprobed"}},
	} {
		rec = doJSONRequest(t, srv, http.MethodGet, "/api/v1/nodes?sort_by=ip_risk_score&sort_order="+tc.order, nil, true)
		if rec.Code != http.StatusOK {
			t.Fatalf("sort %s status: got %d, body=%s", tc.order, rec.Code, rec.Body.String())
		}
		items := decodeJSONMap(t, rec)["items"].([]any)
		if len(items) != 3 {
			t.Fatalf("sort %s len=%d", tc.order, len(items))
		}
		for i, wantTag := range tc.wantTags {
			gotTag := items[i].(map[string]any)["display_tag"].(string)
			if gotTag != wantTag {
				t.Fatalf("sort %s index %d: got %q, want %q", tc.order, i, gotTag, wantTag)
			}
		}
	}
}

func TestHandleDeleteNode_E2E(t *testing.T) {
	srv, cp, _ := newControlPlaneTestServer(t)

	createRec := doJSONRequest(t, srv, http.MethodPost, "/api/v1/subscriptions", map[string]any{
		"name": "sub-delete-node-e2e",
		"url":  "https://example.com/sub",
	}, true)
	if createRec.Code != http.StatusCreated {
		t.Fatalf("create subscription status: got %d, want %d, body=%s", createRec.Code, http.StatusCreated, createRec.Body.String())
	}
	subID, _ := decodeJSONMap(t, createRec)["id"].(string)
	if subID == "" {
		t.Fatalf("create subscription missing id: body=%s", createRec.Body.String())
	}
	sub := cp.SubMgr.Lookup(subID)
	if sub == nil {
		t.Fatalf("subscription %s not found in manager", subID)
	}

	raw1 := `{"type":"ss","server":"1.1.1.1","port":443}`
	raw2 := `{"type":"ss","server":"2.2.2.2","port":443}`
	hash1 := node.HashFromRawOptions([]byte(raw1))
	hash2 := node.HashFromRawOptions([]byte(raw2))
	addNodeForNodeListTestWithTag(t, cp, sub, raw1, "198.51.100.1", "node-1")
	addNodeForNodeListTestWithTag(t, cp, sub, raw2, "198.51.100.2", "node-2")

	// Invalid hex hash -> 400 INVALID_ARGUMENT
	rec := doJSONRequest(t, srv, http.MethodDelete, "/api/v1/nodes/not-hex", nil, true)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid hash delete status: got %d, want %d, body=%s", rec.Code, http.StatusBadRequest, rec.Body.String())
	}
	assertErrorCode(t, rec, "INVALID_ARGUMENT")

	// Missing node -> 404 NOT_FOUND
	rec = doJSONRequest(t, srv, http.MethodDelete, "/api/v1/nodes/00000000000000000000000000000000", nil, true)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing node delete status: got %d, want %d, body=%s", rec.Code, http.StatusNotFound, rec.Body.String())
	}
	assertErrorCode(t, rec, "NOT_FOUND")

	// Delete node 1 -> 204 No Content
	rec = doJSONRequest(t, srv, http.MethodDelete, "/api/v1/nodes/"+hash1.Hex(), nil, true)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("delete node 1 status: got %d, want %d, body=%s", rec.Code, http.StatusNoContent, rec.Body.String())
	}

	// GET deleted node -> 404
	rec = doJSONRequest(t, srv, http.MethodGet, "/api/v1/nodes/"+hash1.Hex(), nil, true)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("get deleted node status: got %d, want %d, body=%s", rec.Code, http.StatusNotFound, rec.Body.String())
	}

	// List nodes by subscription -> only node 2 remains
	rec = doJSONRequest(t, srv, http.MethodGet, "/api/v1/nodes?subscription_id="+subID, nil, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("list nodes status: got %d, want %d, body=%s", rec.Code, http.StatusOK, rec.Body.String())
	}
	nodesBody := decodeJSONMap(t, rec)
	if got := nodesBody["total"]; got != float64(1) {
		t.Fatalf("remaining node total: got %v, want 1", got)
	}
	items := nodesBody["items"].([]any)
	if got := items[0].(map[string]any)["node_hash"].(string); got != hash2.Hex() {
		t.Fatalf("remaining node hash: got %q, want %q", got, hash2.Hex())
	}

	// Subscription node_count updated to 1
	rec = doJSONRequest(t, srv, http.MethodGet, "/api/v1/subscriptions/"+subID, nil, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("get subscription status: got %d, want %d, body=%s", rec.Code, http.StatusOK, rec.Body.String())
	}
	if got := decodeJSONMap(t, rec)["node_count"]; got != float64(1) {
		t.Fatalf("subscription node_count: got %v, want 1", got)
	}

	// Repeat delete -> 404 NOT_FOUND
	rec = doJSONRequest(t, srv, http.MethodDelete, "/api/v1/nodes/"+hash1.Hex(), nil, true)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("repeat delete node 1 status: got %d, want %d, body=%s", rec.Code, http.StatusNotFound, rec.Body.String())
	}
	assertErrorCode(t, rec, "NOT_FOUND")
}
