package main

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Resinat/Resin/internal/model"
	"github.com/Resinat/Resin/internal/platform"
	"github.com/Resinat/Resin/internal/proxy"
	"github.com/Resinat/Resin/internal/service"
)

func newInboundMux(proxyToken string, forward, reverse, apiHandler, tokenActionHandler http.Handler) http.Handler {
	return newEndpointInboundMux(
		func() model.Endpoint { return service.NewDefaultEndpoint(0) },
		proxyToken,
		nil,
		forward,
		reverse,
		apiHandler,
		tokenActionHandler,
	)
}

func tagHandler(tag string, status int) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Route", tag)
		w.WriteHeader(status)
	})
}

func TestInboundMux_PriorityForwardConnect(t *testing.T) {
	mux := newInboundMux(
		"tok",
		tagHandler("forward", http.StatusOK),
		tagHandler("reverse", http.StatusOK),
		tagHandler("api", http.StatusOK),
		tagHandler("token-action", http.StatusOK),
	)

	req := httptest.NewRequest(http.MethodConnect, "http://example.com:443", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Header().Get("X-Route") != "forward" {
		t.Fatalf("expected forward route, got %q", rec.Header().Get("X-Route"))
	}
}

func TestInboundMux_PriorityForwardAbsoluteURI(t *testing.T) {
	mux := newInboundMux(
		"tok",
		tagHandler("forward", http.StatusOK),
		tagHandler("reverse", http.StatusOK),
		tagHandler("api", http.StatusOK),
		tagHandler("token-action", http.StatusOK),
	)

	req := httptest.NewRequest(http.MethodGet, "http://example.com/v1/ping", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Header().Get("X-Route") != "forward" {
		t.Fatalf("expected forward route, got %q", rec.Header().Get("X-Route"))
	}
}

func TestInboundMux_RoutesTokenAPINamespaceToTokenActionHandler(t *testing.T) {
	mux := newInboundMux(
		"tok",
		tagHandler("forward", http.StatusOK),
		tagHandler("reverse", http.StatusOK),
		tagHandler("api", http.StatusOK),
		tagHandler("token-action", http.StatusOK),
	)

	for _, path := range []string{"/tok/api", "/tok/api/v1/platforms"} {
		t.Run(path, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, path, nil)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)

			if rec.Header().Get("X-Route") != "token-action" {
				t.Fatalf("expected token-action route, got %q", rec.Header().Get("X-Route"))
			}
		})
	}
}

func TestInboundMux_RoutesAPIForControlPlanePaths(t *testing.T) {
	mux := newInboundMux(
		"tok",
		tagHandler("forward", http.StatusOK),
		tagHandler("reverse", http.StatusOK),
		tagHandler("api", http.StatusOK),
		tagHandler("token-action", http.StatusOK),
	)

	cases := []string{
		"/",
		"/healthz",
		"/api",
		"/api/v1/system/info",
		"/ui",
		"/ui/",
		"/ui/platforms/demo",
	}
	for _, path := range cases {
		t.Run(path, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, path, nil)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Header().Get("X-Route") != "api" {
				t.Fatalf("expected api route, got %q", rec.Header().Get("X-Route"))
			}
		})
	}
}

func TestInboundMux_RoutesReverseForNonControlPlanePaths(t *testing.T) {
	mux := newInboundMux(
		"tok",
		tagHandler("forward", http.StatusOK),
		tagHandler("reverse", http.StatusOK),
		tagHandler("api", http.StatusOK),
		tagHandler("token-action", http.StatusOK),
	)

	cases := []string{
		"/tok/plat:acct/https/example.com/path",
		"/tok/plat/https/example.com/path",
	}
	for _, path := range cases {
		t.Run(path, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, path, nil)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)

			if rec.Header().Get("X-Route") != "reverse" {
				t.Fatalf("expected reverse route, got %q", rec.Header().Get("X-Route"))
			}
		})
	}
}

func TestInboundMux_RejectsReverseWhenTokenMissingOrWrong(t *testing.T) {
	mux := newInboundMux(
		"tok",
		tagHandler("forward", http.StatusOK),
		tagHandler("reverse", http.StatusOK),
		tagHandler("api", http.StatusOK),
		tagHandler("token-action", http.StatusOK),
	)

	cases := []string{
		"/dashboard",
		"/wrong/plat:acct/https/example.com/path",
	}
	for _, path := range cases {
		t.Run(path, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, path, nil)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)

			if rec.Code != http.StatusForbidden {
				t.Fatalf("status: got %d, want %d", rec.Code, http.StatusForbidden)
			}
			if got := rec.Header().Get("X-Resin-Error"); got != "AUTH_FAILED" {
				t.Fatalf("X-Resin-Error: got %q, want %q", got, "AUTH_FAILED")
			}
			if got := rec.Header().Get("X-Route"); got != "" {
				t.Fatalf("expected no downstream handler route, got %q", got)
			}
		})
	}
}

func TestInboundMux_EmptyProxyToken_AllowsDummyTokenForTokenAction(t *testing.T) {
	mux := newInboundMux(
		"",
		tagHandler("forward", http.StatusOK),
		tagHandler("reverse", http.StatusOK),
		tagHandler("api", http.StatusOK),
		tagHandler("token-action", http.StatusOK),
	)

	req := httptest.NewRequest(http.MethodPost, "/any-dummy-token/api/v1/Default/actions/inherit-lease", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Header().Get("X-Route") != "token-action" {
		t.Fatalf("expected token-action route when proxy token empty, got %q", rec.Header().Get("X-Route"))
	}
}

func TestInboundMux_EmptyProxyToken_AllowsEmptyTokenSegmentForTokenAction(t *testing.T) {
	mux := newInboundMux(
		"",
		tagHandler("forward", http.StatusOK),
		tagHandler("reverse", http.StatusOK),
		tagHandler("api", http.StatusOK),
		tagHandler("token-action", http.StatusOK),
	)

	req := httptest.NewRequest(http.MethodPost, "//api/v1/Default/actions/inherit-lease", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Header().Get("X-Route") != "token-action" {
		t.Fatalf("expected token-action route with empty token segment, got %q", rec.Header().Get("X-Route"))
	}
}

func TestInboundMux_EmptyProxyToken_RoutesNonActionTokenNamespaceToTokenAction(t *testing.T) {
	mux := newInboundMux(
		"",
		tagHandler("forward", http.StatusOK),
		tagHandler("reverse", http.StatusOK),
		tagHandler("api", http.StatusOK),
		tagHandler("token-action", http.StatusOK),
	)

	req := httptest.NewRequest(http.MethodGet, "/any-token/api/v1/system/info", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Header().Get("X-Route") != "token-action" {
		t.Fatalf("expected token-action route for non-action token namespace, got %q", rec.Header().Get("X-Route"))
	}
}

func TestInboundMux_RoutesTokenInheritLeaseAction(t *testing.T) {
	mux := newInboundMux(
		"tok",
		tagHandler("forward", http.StatusOK),
		tagHandler("reverse", http.StatusOK),
		tagHandler("api", http.StatusOK),
		tagHandler("token-action", http.StatusOK),
	)

	req := httptest.NewRequest(http.MethodPost, "/tok/api/v1/Default/actions/inherit-lease", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Header().Get("X-Route") != "token-action" {
		t.Fatalf("expected token-action route, got %q", rec.Header().Get("X-Route"))
	}
}

func TestEndpointInboundMux_AppliesCapabilities(t *testing.T) {
	endpoint := model.Endpoint{
		AllowProxy:       true,
		AllowHTTPForward: false,
		AllowHTTPReverse: false,
	}
	mux := newEndpointInboundMux(
		func() model.Endpoint { return endpoint },
		"",
		nil,
		tagHandler("forward", http.StatusOK),
		tagHandler("reverse", http.StatusOK),
		tagHandler("api", http.StatusOK),
		tagHandler("token-action", http.StatusOK),
	)

	t.Run("health remains available", func(t *testing.T) {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
		if rec.Header().Get("X-Route") != "api" {
			t.Fatalf("health route = %q, want api", rec.Header().Get("X-Route"))
		}
	})

	t.Run("management is hidden", func(t *testing.T) {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/endpoints", nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", rec.Code)
		}
	})

	t.Run("forward is forbidden", func(t *testing.T) {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://example.com/", nil))
		if rec.Code != http.StatusForbidden || rec.Header().Get("X-Resin-Error") != "ENDPOINT_CAPABILITY_DISABLED" {
			t.Fatalf("status/header = %d/%q", rec.Code, rec.Header().Get("X-Resin-Error"))
		}
	})

	t.Run("reverse is forbidden", func(t *testing.T) {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/dummy/Default/https/example.com", nil))
		if rec.Code != http.StatusForbidden || rec.Header().Get("X-Resin-Error") != "ENDPOINT_CAPABILITY_DISABLED" {
			t.Fatalf("status/header = %d/%q", rec.Code, rec.Header().Get("X-Resin-Error"))
		}
	})

	endpoint.AllowManagement = true
	endpoint.AllowHTTPReverse = true
	t.Run("updated capabilities apply without rebuilding mux", func(t *testing.T) {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/endpoints", nil))
		if rec.Header().Get("X-Route") != "api" {
			t.Fatalf("management route = %q, want api", rec.Header().Get("X-Route"))
		}

		rec = httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/dummy/Default/https/example.com", nil))
		if rec.Header().Get("X-Route") != "reverse" {
			t.Fatalf("reverse route = %q, want reverse", rec.Header().Get("X-Route"))
		}
	})
}

func TestEndpointInboundMux_InjectsProxyAuthInfoPolicy(t *testing.T) {
	seenRequired := false
	forward := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenRequired = proxy.InboundPolicyFromContext(r.Context()).RequireProxyAuthInfo
		w.WriteHeader(http.StatusNoContent)
	})
	mux := newEndpointInboundMux(
		func() model.Endpoint {
			return model.Endpoint{
				AllowProxy:           true,
				AllowHTTPForward:     true,
				RequireProxyAuthInfo: true,
			}
		},
		"",
		nil,
		forward,
		tagHandler("reverse", http.StatusOK),
		tagHandler("api", http.StatusOK),
		tagHandler("token-action", http.StatusOK),
	)

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://example.com/", nil))
	if rec.Code != http.StatusNoContent || !seenRequired {
		t.Fatalf("status/required = %d/%v, want 204/true", rec.Code, seenRequired)
	}
}

type mockMuxPlatformLookup struct {
	byID   map[string]*platform.Platform
	byName map[string]*platform.Platform
}

func (m *mockMuxPlatformLookup) GetPlatform(id string) (*platform.Platform, bool) {
	p, ok := m.byID[id]
	return p, ok
}

func (m *mockMuxPlatformLookup) GetPlatformByName(name string) (*platform.Platform, bool) {
	p, ok := m.byName[name]
	return p, ok
}

func TestInboundMux_PerPlatformTokenRoutingAndIsolation(t *testing.T) {
	defPlat := &platform.Platform{ID: platform.DefaultPlatformID, Name: platform.DefaultPlatformName, ProxyToken: "def-tok"}
	platA := &platform.Platform{ID: "id-a", Name: "PlatformA", ProxyToken: "tok-a"}
	platB := &platform.Platform{ID: "id-b", Name: "PlatformB", ProxyToken: "tok-b"}
	lookup := &mockMuxPlatformLookup{
		byID:   map[string]*platform.Platform{defPlat.ID: defPlat, platA.ID: platA, platB.ID: platB},
		byName: map[string]*platform.Platform{defPlat.Name: defPlat, platA.Name: platA, platB.Name: platB},
	}

	mux := newEndpointInboundMux(
		func() model.Endpoint { return service.NewDefaultEndpoint(0) },
		"global-tok",
		lookup,
		tagHandler("forward", http.StatusOK),
		tagHandler("reverse", http.StatusOK),
		tagHandler("api", http.StatusOK),
		tagHandler("token-action", http.StatusOK),
	)

	allowedRoutes := []struct {
		method    string
		path      string
		wantRoute string
	}{
		{http.MethodGet, "/tok-a/PlatformA/https/example.com/p", "reverse"},
		{http.MethodGet, "/tok-a/PlatformA.acct/https/example.com/p", "reverse"},
		{http.MethodGet, "/tok-a/PlatformA:acct/https/example.com/p", "reverse"},
		{http.MethodGet, "/def-tok/:acct/https/example.com/p", "reverse"},
		{http.MethodGet, "/def-tok//https/example.com/p", "reverse"},
		{http.MethodGet, "/def-tok/Default/https/example.com/p", "reverse"},
		{http.MethodGet, "/global-tok/PlatformB/https/example.com/p", "reverse"},
		{http.MethodPost, "/tok-a/api/v1/PlatformA/actions/inherit-lease", "token-action"},
		{http.MethodPost, "/def-tok/api/v1/Default/actions/inherit-lease", "token-action"},
		{http.MethodPost, "/global-tok/api/v1/PlatformB/actions/inherit-lease", "token-action"},
	}
	for _, tc := range allowedRoutes {
		t.Run("allow_"+tc.path, func(t *testing.T) {
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
			if rec.Code != http.StatusOK || rec.Header().Get("X-Route") != tc.wantRoute {
				t.Fatalf("got status=%d route=%q, want 200 %q", rec.Code, rec.Header().Get("X-Route"), tc.wantRoute)
			}
		})
	}

	rejected := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/dashboard"},
		{http.MethodGet, "/tok-a/PlatformB/https/example.com/p"},
		{http.MethodGet, "/tok-a/:acct/https/example.com/p"},
		{http.MethodGet, "/tok-a/Default/https/example.com/p"},
		{http.MethodGet, "/tok-a/Unknown/https/example.com/p"},
		{http.MethodGet, "//PlatformA/https/example.com/p"},
		{http.MethodPost, "/tok-a/api/v1/PlatformB/actions/inherit-lease"},
		{http.MethodPost, "/tok-a/api/v1/Default/actions/inherit-lease"},
		{http.MethodPost, "/tok-a/api/v1/Unknown/actions/inherit-lease"},
		{http.MethodPost, "/def-tok/api/v1/%20/actions/inherit-lease"},
		{http.MethodGet, "/tok-a/api/v1/platforms"},
	}
	for _, tc := range rejected {
		t.Run("reject_"+tc.path, func(t *testing.T) {
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
			if rec.Code != http.StatusForbidden || rec.Header().Get("X-Resin-Error") != "AUTH_FAILED" {
				t.Fatalf("got status=%d err=%q route=%q, want 403 AUTH_FAILED",
					rec.Code, rec.Header().Get("X-Resin-Error"), rec.Header().Get("X-Route"))
			}
		})
	}
}
