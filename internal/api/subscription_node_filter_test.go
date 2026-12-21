package api

import (
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Resinat/Resin/internal/netutil"
	"github.com/Resinat/Resin/internal/node"
	"github.com/Resinat/Resin/internal/topology"
)

func TestAPIContract_SubscriptionNodeFiltersCRUDAndValidation(t *testing.T) {
	srv, _, _ := newControlPlaneTestServer(t)

	// Default remote subscription returns empty non-nil arrays.
	createRec := doJSONRequest(t, srv, http.MethodPost, "/api/v1/subscriptions", map[string]any{
		"name": "sub-default",
		"url":  "https://example.com/sub",
	}, true)
	if createRec.Code != http.StatusCreated {
		t.Fatalf("create remote status: got %d, want %d, body=%s", createRec.Code, http.StatusCreated, createRec.Body.String())
	}
	created := decodeJSONMap(t, createRec)
	subID, _ := created["id"].(string)
	for _, field := range []string{"node_include_regexes", "node_exclude_regexes"} {
		arr, ok := created[field].([]any)
		if !ok || len(arr) != 0 {
			t.Fatalf("field %s = %#v, want empty []any", field, created[field])
		}
	}

	// Patch valid filters.
	patchRec := doJSONRequest(t, srv, http.MethodPatch, "/api/v1/subscriptions/"+subID, map[string]any{
		"node_include_regexes": []string{"香港|HK", "日本|JP"},
		"node_exclude_regexes": []string{"剩余流量", "过期"},
	}, true)
	if patchRec.Code != http.StatusOK {
		t.Fatalf("patch filters status: got %d, want %d, body=%s", patchRec.Code, http.StatusOK, patchRec.Body.String())
	}
	patched := decodeJSONMap(t, patchRec)
	if got := toStringSlice(t, patched["node_include_regexes"]); !reflect.DeepEqual(got, []string{"香港|HK", "日本|JP"}) {
		t.Fatalf("node_include_regexes = %v", got)
	}
	if got := toStringSlice(t, patched["node_exclude_regexes"]); !reflect.DeepEqual(got, []string{"剩余流量", "过期"}) {
		t.Fatalf("node_exclude_regexes = %v", got)
	}

	// Invalid regex & empty pattern rejected.
	for _, payload := range []map[string]any{
		{"node_include_regexes": []string{"[unclosed"}},
		{"node_exclude_regexes": []string{"   "}},
		{"node_exclude_regexes": []string{""}},
	} {
		rec := doJSONRequest(t, srv, http.MethodPatch, "/api/v1/subscriptions/"+subID, payload, true)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("invalid patch %v status: got %d, want 400, body=%s", payload, rec.Code, rec.Body.String())
		}
		assertErrorCode(t, rec, "INVALID_ARGUMENT")
	}

	// Local create rejects non-empty filters.
	localBadRec := doJSONRequest(t, srv, http.MethodPost, "/api/v1/subscriptions", map[string]any{
		"name":                 "local-bad",
		"source_type":          "local",
		"content":              "vmess://example",
		"node_exclude_regexes": []string{"过期"},
	}, true)
	if localBadRec.Code != http.StatusBadRequest {
		t.Fatalf("create local with exclude filter status: got %d, want 400, body=%s", localBadRec.Code, localBadRec.Body.String())
	}
	assertErrorCode(t, localBadRec, "INVALID_ARGUMENT")

	// Local create without filters succeeds, then PATCH with any filter field is rejected.
	localRec := doJSONRequest(t, srv, http.MethodPost, "/api/v1/subscriptions", map[string]any{
		"name":        "local-ok",
		"source_type": "local",
		"content":     "vmess://example",
	}, true)
	if localRec.Code != http.StatusCreated {
		t.Fatalf("create local ok status: got %d, want 201, body=%s", localRec.Code, localRec.Body.String())
	}
	localID, _ := decodeJSONMap(t, localRec)["id"].(string)
	for _, payload := range []map[string]any{
		{"node_include_regexes": []string{}},
		{"node_exclude_regexes": []string{"过期"}},
	} {
		rec := doJSONRequest(t, srv, http.MethodPatch, "/api/v1/subscriptions/"+localID, payload, true)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("patch local with %v status: got %d, want 400, body=%s", payload, rec.Code, rec.Body.String())
		}
		assertErrorCode(t, rec, "INVALID_ARGUMENT")
	}
}

func TestAPIContract_SubscriptionNodeFilters_RefreshAndPreviewE2E(t *testing.T) {
	srv, cp, _ := newControlPlaneTestServer(t)

	var hits atomic.Int32
	var statusCode atomic.Int32
	statusCode.Store(http.StatusOK)
	var responseBody atomic.Value
	responseBody.Store(`{"outbounds":[
		{"type":"shadowsocks","tag":"香港-IEPL-01","server":"1.1.1.1","server_port":443,"method":"aes-256-gcm","password":"secret"},
		{"type":"shadowsocks","tag":"香港-IEPL-01-dup","server":"1.1.1.1","server_port":443,"method":"aes-256-gcm","password":"secret"},
		{"type":"vless","tag":"香港-过期-02","server":"2.2.2.2","server_port":443,"uuid":"11111111-1111-1111-1111-111111111111"},
		{"type":"trojan","tag":"剩余流量：99GB","server":"3.3.3.3","server_port":443,"password":"pw"},
		{"type":"vmess","tag":"US-01","server":"4.4.4.4","server_port":443,"uuid":"22222222-2222-2222-2222-222222222222"}
	]}`)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		code := int(statusCode.Load())
		if code != http.StatusOK {
			w.WriteHeader(code)
			_, _ = w.Write([]byte("upstream error"))
			return
		}
		_, _ = w.Write([]byte(responseBody.Load().(string)))
	}))
	defer upstream.Close()

	cp.Scheduler = topology.NewSubscriptionScheduler(topology.SchedulerConfig{
		SubManager: cp.SubMgr,
		Pool:       cp.Pool,
		Downloader: netutil.NewDirectDownloader(
			func() time.Duration { return 2 * time.Second },
			func() string { return "resin-test" },
		),
	})

	subURL := upstream.URL + "/sub"

	// 1. Preview first fetch (cache miss).
	prevRec := doJSONRequest(t, srv, http.MethodPost, "/api/v1/subscriptions/preview-filter", map[string]any{
		"url":                  subURL,
		"node_include_regexes": []string{"香港|HK"},
		"node_exclude_regexes": []string{"过期|剩余流量"},
	}, true)
	if prevRec.Code != http.StatusOK {
		t.Fatalf("preview status: got %d, want 200, body=%s", prevRec.Code, prevRec.Body.String())
	}
	prev := decodeJSONMap(t, prevRec)
	if prev["from_cache"] != false {
		t.Fatalf("first preview from_cache = %v, want false", prev["from_cache"])
	}
	if prev["total_count"] != float64(5) || prev["kept_count"] != float64(2) || prev["filtered_count"] != float64(3) || prev["unique_kept_count"] != float64(1) {
		t.Fatalf("unexpected counts: %+v", prev)
	}
	if hits.Load() != 1 {
		t.Fatalf("upstream hits after first preview = %d, want 1", hits.Load())
	}
	filteredNodes := prev["filtered_nodes"].([]any)
	if len(filteredNodes) != 3 {
		t.Fatalf("filtered_nodes len = %d, want 3", len(filteredNodes))
	}
	reasonsByTag := make(map[string]map[string]any)
	for _, raw := range filteredNodes {
		item := raw.(map[string]any)
		reasonsByTag[item["tag"].(string)] = item
	}
	if r := reasonsByTag["香港-过期-02"]; r["reason"] != "excluded" || r["matched_rule"] != "过期|剩余流量" {
		t.Fatalf("香港-过期-02 reason = %+v", r)
	}
	if r := reasonsByTag["剩余流量：99GB"]; r["reason"] != "not_included" {
		t.Fatalf("剩余流量：99GB reason = %+v, want not_included (include runs first)", r)
	}
	if r := reasonsByTag["US-01"]; r["reason"] != "not_included" {
		t.Fatalf("US-01 reason = %+v, want not_included", r)
	}

	// 2. Second preview with tweaked rules hits cache (no extra upstream request).
	prevCachedRec := doJSONRequest(t, srv, http.MethodPost, "/api/v1/subscriptions/preview-filter", map[string]any{
		"url":                  subURL,
		"node_exclude_regexes": []string{"剩余流量"},
	}, true)
	if prevCachedRec.Code != http.StatusOK {
		t.Fatalf("cached preview status: got %d, want 200, body=%s", prevCachedRec.Code, prevCachedRec.Body.String())
	}
	prevCached := decodeJSONMap(t, prevCachedRec)
	if prevCached["from_cache"] != true {
		t.Fatalf("second preview from_cache = %v, want true", prevCached["from_cache"])
	}
	if hits.Load() != 1 {
		t.Fatalf("upstream hits after cached preview = %d, want 1", hits.Load())
	}
	if prevCached["kept_count"] != float64(4) || prevCached["filtered_count"] != float64(1) {
		t.Fatalf("unexpected cached preview counts: %+v", prevCached)
	}

	// 3. force_refresh bypasses cache.
	prevForceRec := doJSONRequest(t, srv, http.MethodPost, "/api/v1/subscriptions/preview-filter", map[string]any{
		"url":           subURL,
		"force_refresh": true,
	}, true)
	if prevForceRec.Code != http.StatusOK {
		t.Fatalf("force preview status: got %d, want 200, body=%s", prevForceRec.Code, prevForceRec.Body.String())
	}
	prevForce := decodeJSONMap(t, prevForceRec)
	if prevForce["from_cache"] != false {
		t.Fatalf("force preview from_cache = %v, want false", prevForce["from_cache"])
	}
	if hits.Load() != 2 {
		t.Fatalf("upstream hits after force preview = %d, want 2", hits.Load())
	}

	// 4. Invalid regex -> 400.
	badRegexRec := doJSONRequest(t, srv, http.MethodPost, "/api/v1/subscriptions/preview-filter", map[string]any{
		"url":                  subURL,
		"node_exclude_regexes": []string{"[bad"},
	}, true)
	if badRegexRec.Code != http.StatusBadRequest {
		t.Fatalf("bad regex preview status: got %d, want 400, body=%s", badRegexRec.Code, badRegexRec.Body.String())
	}
	assertErrorCode(t, badRegexRec, "INVALID_ARGUMENT")

	// 5. Upstream HTTP 500 -> 502 UPSTREAM_ERROR.
	statusCode.Store(http.StatusInternalServerError)
	upstreamErrRec := doJSONRequest(t, srv, http.MethodPost, "/api/v1/subscriptions/preview-filter", map[string]any{
		"url":           subURL,
		"force_refresh": true,
	}, true)
	if upstreamErrRec.Code != http.StatusBadGateway {
		t.Fatalf("upstream 500 preview status: got %d, want 502, body=%s", upstreamErrRec.Code, upstreamErrRec.Body.String())
	}
	assertErrorCode(t, upstreamErrRec, "UPSTREAM_ERROR")

	// 6. Unparseable upstream payload -> 502 UPSTREAM_ERROR.
	statusCode.Store(http.StatusOK)
	responseBody.Store("not a valid subscription")
	parseErrRec := doJSONRequest(t, srv, http.MethodPost, "/api/v1/subscriptions/preview-filter", map[string]any{
		"url":           subURL,
		"force_refresh": true,
	}, true)
	if parseErrRec.Code != http.StatusBadGateway {
		t.Fatalf("parse error preview status: got %d, want 502, body=%s", parseErrRec.Code, parseErrRec.Body.String())
	}
	assertErrorCode(t, parseErrRec, "UPSTREAM_ERROR")

	// Restore valid payload for refresh E2E.
	responseBody.Store(`{"outbounds":[
		{"type":"shadowsocks","tag":"香港-IEPL-01","server":"1.1.1.1","server_port":443,"method":"aes-256-gcm","password":"secret"},
		{"type":"vless","tag":"香港-过期-02","server":"2.2.2.2","server_port":443,"uuid":"11111111-1111-1111-1111-111111111111"},
		{"type":"trojan","tag":"剩余流量：99GB","server":"3.3.3.3","server_port":443,"password":"pw"},
		{"type":"vmess","tag":"US-01","server":"4.4.4.4","server_port":443,"uuid":"22222222-2222-2222-2222-222222222222"}
	]}`)

	// Create remote subscription with filter and incremental alive mode enabled.
	createRec := doJSONRequest(t, srv, http.MethodPost, "/api/v1/subscriptions", map[string]any{
		"name":                    "sub-filter-e2e",
		"url":                     subURL,
		"incremental_alive_nodes": true,
		"node_exclude_regexes":    []string{"剩余流量", "过期"},
	}, true)
	if createRec.Code != http.StatusCreated {
		t.Fatalf("create filtered sub status: got %d, want 201, body=%s", createRec.Code, createRec.Body.String())
	}
	subID, _ := decodeJSONMap(t, createRec)["id"].(string)

	refreshRec := doJSONRequest(t, srv, http.MethodPost, "/api/v1/subscriptions/"+subID+"/actions/refresh", nil, true)
	if refreshRec.Code != http.StatusOK {
		t.Fatalf("refresh filtered sub status: got %d, want 200, body=%s", refreshRec.Code, refreshRec.Body.String())
	}

	// Only 香港-IEPL-01 and US-01 should exist in /api/v1/nodes.
	nodesRec := doJSONRequest(t, srv, http.MethodGet, "/api/v1/nodes?subscription_id="+subID, nil, true)
	if nodesRec.Code != http.StatusOK {
		t.Fatalf("list nodes status: got %d, want 200, body=%s", nodesRec.Code, nodesRec.Body.String())
	}
	items := decodeJSONMap(t, nodesRec)["items"].([]any)
	if len(items) != 2 {
		t.Fatalf("expected 2 kept nodes, got %d, body=%s", len(items), nodesRec.Body.String())
	}

	// Mark existing nodes alive and tighten filter to include only HK.
	hHK := node.HashFromRawOptions([]byte(`{"type":"shadowsocks","tag":"香港-IEPL-01","server":"1.1.1.1","server_port":443,"method":"aes-256-gcm","password":"secret"}`))
	hUS := node.HashFromRawOptions([]byte(`{"type":"vmess","tag":"US-01","server":"4.4.4.4","server_port":443,"uuid":"22222222-2222-2222-2222-222222222222"}`))
	if entry, ok := cp.Pool.GetEntry(hHK); ok {
		entry.CircuitOpenSince.Store(0)
	}
	if entry, ok := cp.Pool.GetEntry(hUS); ok {
		entry.CircuitOpenSince.Store(0)
	}

	tightenRec := doJSONRequest(t, srv, http.MethodPatch, "/api/v1/subscriptions/"+subID, map[string]any{
		"node_include_regexes": []string{"香港"},
	}, true)
	if tightenRec.Code != http.StatusOK {
		t.Fatalf("tighten filter status: got %d, want 200, body=%s", tightenRec.Code, tightenRec.Body.String())
	}

	// Wait briefly for the async refresh triggered by PATCH, and verify convergence.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, okUS := cp.Pool.GetEntry(hUS); !okUS {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, okHK := cp.Pool.GetEntry(hHK); !okHK {
		t.Fatal("expected 香港-IEPL-01 to remain in pool after tightening filter")
	}
	if _, okUS := cp.Pool.GetEntry(hUS); okUS {
		t.Fatal("expected US-01 to be pruned after tightening filter (even with incremental_alive_nodes=true)")
	}
}

func toStringSlice(t *testing.T, raw any) []string {
	t.Helper()
	arr, ok := raw.([]any)
	if !ok {
		t.Fatalf("expected []any, got %T (%#v)", raw, raw)
	}
	out := make([]string, len(arr))
	for i, item := range arr {
		s, ok := item.(string)
		if !ok {
			t.Fatalf("expected string element at %d, got %T", i, item)
		}
		out[i] = s
	}
	return out
}
