package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/Resinat/Resin/internal/model"
	"github.com/Resinat/Resin/internal/node"
)

func doTokenJSONRequest(t *testing.T, handler http.Handler, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()

	var reqBody []byte
	var err error
	if body != nil {
		reqBody, err = json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
	}

	req := httptest.NewRequest(method, path, bytes.NewReader(reqBody))
	if body != nil {
		req.Header.Set("Content-Type", "application/json; charset=utf-8")
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func TestTokenActionInheritLease_Success(t *testing.T) {
	srv, cp, _ := newControlPlaneTestServer(t)
	platformName := "token-lease-target"
	platformID := mustCreatePlatform(t, srv, platformName)

	nowNs := time.Now().UnixNano()
	parent := model.Lease{
		PlatformID:     platformID,
		Account:        "parent-account",
		NodeHash:       node.HashFromRawOptions([]byte(`{"id":"token-parent-node"}`)).Hex(),
		EgressIP:       "203.0.113.10",
		CreatedAtNs:    nowNs - int64(10*time.Minute),
		ExpiryNs:       nowNs + int64(30*time.Minute),
		LastAccessedNs: nowNs - int64(time.Minute),
	}
	if err := cp.Router.UpsertLease(parent); err != nil {
		t.Fatalf("seed parent lease: %v", err)
	}

	handler := NewTokenActionHandler("tok", cp, 1<<20)
	rec := doTokenJSONRequest(
		t,
		handler,
		http.MethodPost,
		"/tok/api/v1/"+platformName+"/actions/inherit-lease",
		map[string]any{
			"parent_account": "parent-account",
			"new_account":    "new-account",
		},
	)
	if rec.Code != http.StatusOK {
		t.Fatalf("status: got %d, want %d, body=%s", rec.Code, http.StatusOK, rec.Body.String())
	}

	body := decodeJSONMap(t, rec)
	if body["status"] != "ok" {
		t.Fatalf("status field: got %v, want %q", body["status"], "ok")
	}

	child := cp.Router.ReadLease(model.LeaseKey{PlatformID: platformID, Account: "new-account"})
	if child == nil {
		t.Fatal("expected new-account lease to be created")
	}
	if child.NodeHash != parent.NodeHash {
		t.Fatalf("child node_hash: got %q, want %q", child.NodeHash, parent.NodeHash)
	}
	if child.EgressIP != parent.EgressIP {
		t.Fatalf("child egress_ip: got %q, want %q", child.EgressIP, parent.EgressIP)
	}
	if child.ExpiryNs != parent.ExpiryNs {
		t.Fatalf("child expiry_ns: got %d, want %d", child.ExpiryNs, parent.ExpiryNs)
	}
}

func TestTokenActionInheritLease_RejectsUnknownFields(t *testing.T) {
	srv, cp, _ := newControlPlaneTestServer(t)
	platformName := "token-lease-unknown-field"
	_ = mustCreatePlatform(t, srv, platformName)

	handler := NewTokenActionHandler("tok", cp, 1<<20)
	rec := doTokenJSONRequest(
		t,
		handler,
		http.MethodPost,
		"/tok/api/v1/"+platformName+"/actions/inherit-lease",
		map[string]any{
			"parent_account": "parent",
			"new_account":    "child",
			"extra":          "unexpected",
		},
	)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status: got %d, want %d, body=%s", rec.Code, http.StatusBadRequest, rec.Body.String())
	}
	assertErrorCode(t, rec, "INVALID_ARGUMENT")
}

func TestTokenActionInheritLease_ParentMissingOrExpiredReturnsNotFound(t *testing.T) {
	srv, cp, _ := newControlPlaneTestServer(t)
	platformName := "token-lease-parent-notfound"
	platformID := mustCreatePlatform(t, srv, platformName)
	handler := NewTokenActionHandler("tok", cp, 1<<20)

	rec := doTokenJSONRequest(
		t,
		handler,
		http.MethodPost,
		"/tok/api/v1/"+platformName+"/actions/inherit-lease",
		map[string]any{
			"parent_account": "missing-parent",
			"new_account":    "child",
		},
	)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing parent status: got %d, want %d, body=%s", rec.Code, http.StatusNotFound, rec.Body.String())
	}
	assertErrorCode(t, rec, "NOT_FOUND")

	nowNs := time.Now().UnixNano()
	expired := model.Lease{
		PlatformID:     platformID,
		Account:        "expired-parent",
		NodeHash:       node.HashFromRawOptions([]byte(`{"id":"expired-token-parent-node"}`)).Hex(),
		EgressIP:       "203.0.113.22",
		CreatedAtNs:    nowNs - int64(2*time.Hour),
		ExpiryNs:       nowNs - int64(time.Second),
		LastAccessedNs: nowNs - int64(time.Minute),
	}
	if err := cp.Router.UpsertLease(expired); err != nil {
		t.Fatalf("seed expired lease: %v", err)
	}

	rec = doTokenJSONRequest(
		t,
		handler,
		http.MethodPost,
		"/tok/api/v1/"+platformName+"/actions/inherit-lease",
		map[string]any{
			"parent_account": "expired-parent",
			"new_account":    "child",
		},
	)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expired parent status: got %d, want %d, body=%s", rec.Code, http.StatusNotFound, rec.Body.String())
	}
	assertErrorCode(t, rec, "NOT_FOUND")
}

func TestTokenActionInheritLease_InvalidArguments(t *testing.T) {
	srv, cp, _ := newControlPlaneTestServer(t)
	platformName := "token-lease-invalid-args"
	_ = mustCreatePlatform(t, srv, platformName)
	handler := NewTokenActionHandler("tok", cp, 1<<20)

	rec := doTokenJSONRequest(
		t,
		handler,
		http.MethodPost,
		"/tok/api/v1/"+platformName+"/actions/inherit-lease",
		map[string]any{
			"parent_account": "same-account",
			"new_account":    "same-account",
		},
	)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("same account status: got %d, want %d, body=%s", rec.Code, http.StatusBadRequest, rec.Body.String())
	}
	assertErrorCode(t, rec, "INVALID_ARGUMENT")
}

func TestTokenActionInheritLease_PerPlatformTokenAndIsolation(t *testing.T) {
	srv, cp, _ := newControlPlaneTestServer(t)

	// Create two platforms and retrieve their unique per-platform proxy_tokens.
	recA := doJSONRequest(t, srv, http.MethodPost, "/api/v1/platforms", map[string]any{"name": "plat-token-a"}, true)
	if recA.Code != http.StatusCreated {
		t.Fatalf("create plat-a status=%d body=%s", recA.Code, recA.Body.String())
	}
	bodyA := decodeJSONMap(t, recA)
	idA, _ := bodyA["id"].(string)
	tokA, _ := bodyA["proxy_token"].(string)

	recB := doJSONRequest(t, srv, http.MethodPost, "/api/v1/platforms", map[string]any{"name": "plat-token-b"}, true)
	if recB.Code != http.StatusCreated {
		t.Fatalf("create plat-b status=%d body=%s", recB.Code, recB.Body.String())
	}
	bodyB := decodeJSONMap(t, recB)
	idB, _ := bodyB["id"].(string)
	tokB, _ := bodyB["proxy_token"].(string)
	if tokA == "" || tokB == "" || tokA == tokB {
		t.Fatalf("expected distinct non-empty tokens, got A=%q B=%q", tokA, tokB)
	}

	nowNs := time.Now().UnixNano()
	for _, seed := range []struct {
		platID string
		nodeID string
	}{
		{idA, "node-a"},
		{idB, "node-b"},
	} {
		if err := cp.Router.UpsertLease(model.Lease{
			PlatformID:     seed.platID,
			Account:        "parent",
			NodeHash:       node.HashFromRawOptions([]byte(`{"id":"` + seed.nodeID + `"}`)).Hex(),
			EgressIP:       "203.0.113.50",
			CreatedAtNs:    nowNs - int64(5*time.Minute),
			ExpiryNs:       nowNs + int64(30*time.Minute),
			LastAccessedNs: nowNs,
		}); err != nil {
			t.Fatalf("seed lease %s: %v", seed.platID, err)
		}
	}

	handler := NewTokenActionHandler("global-tok", cp, 1<<20)

	// 1. Platform A's token succeeds on Platform A.
	rec := doTokenJSONRequest(t, handler, http.MethodPost, "/"+tokA+"/api/v1/plat-token-a/actions/inherit-lease", map[string]any{
		"parent_account": "parent",
		"new_account":    "child-a",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("plat-a with own token: got %d body=%s", rec.Code, rec.Body.String())
	}

	// 2. Platform A's token MUST be rejected when targeting Platform B or Unknown.
	for _, targetPlat := range []string{"plat-token-b", "nonexistent"} {
		rec = doTokenJSONRequest(t, handler, http.MethodPost, "/"+tokA+"/api/v1/"+targetPlat+"/actions/inherit-lease", map[string]any{
			"parent_account": "parent",
			"new_account":    "child-cross",
		})
		if rec.Code != http.StatusNotFound {
			t.Fatalf("plat-a token targeting %s: got %d, want 404 body=%s", targetPlat, rec.Code, rec.Body.String())
		}
	}
	if lease := cp.Router.ReadLease(model.LeaseKey{PlatformID: idB, Account: "child-cross"}); lease != nil {
		t.Fatal("cross-platform token action should not create lease on plat-b")
	}

	// 3. Global token still works on Platform B.
	rec = doTokenJSONRequest(t, handler, http.MethodPost, "/global-tok/api/v1/plat-token-b/actions/inherit-lease", map[string]any{
		"parent_account": "parent",
		"new_account":    "child-b-global",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("plat-b with global token: got %d body=%s", rec.Code, rec.Body.String())
	}

	// 4. Rotating Platform A's proxy_token via PATCH immediately takes effect.
	patchRec := doJSONRequest(t, srv, http.MethodPatch, "/api/v1/platforms/"+idA, map[string]any{
		"proxy_token": "rotated-plat-a-tok",
	}, true)
	if patchRec.Code != http.StatusOK {
		t.Fatalf("patch proxy_token: got %d body=%s", patchRec.Code, patchRec.Body.String())
	}
	rec = doTokenJSONRequest(t, handler, http.MethodPost, "/"+tokA+"/api/v1/plat-token-a/actions/inherit-lease", map[string]any{
		"parent_account": "parent",
		"new_account":    "child-old-tok",
	})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("old plat-a token after rotation: got %d, want 404", rec.Code)
	}
	rec = doTokenJSONRequest(t, handler, http.MethodPost, "/rotated-plat-a-tok/api/v1/plat-token-a/actions/inherit-lease", map[string]any{
		"parent_account": "parent",
		"new_account":    "child-new-tok",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("new rotated plat-a token: got %d body=%s", rec.Code, rec.Body.String())
	}

	// 5. Empty global proxyToken (auth disabled) allows platform token cleanly.
	disabledHandler := NewTokenActionHandler("", cp, 1<<20)
	rec = doTokenJSONRequest(t, disabledHandler, http.MethodPost, "/"+tokB+"/api/v1/plat-token-b/actions/inherit-lease", map[string]any{
		"parent_account": "parent",
		"new_account":    "child-b-disabled",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("auth-disabled handler with plat-b token: got %d body=%s", rec.Code, rec.Body.String())
	}
}
