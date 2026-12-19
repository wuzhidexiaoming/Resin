package proxy

import (
	"testing"

	"github.com/Resinat/Resin/internal/platform"
)

func newAuthTestPlatformLookup() *mockPlatformLookup {
	defPlat := &platform.Platform{
		ID:         platform.DefaultPlatformID,
		Name:       platform.DefaultPlatformName,
		ProxyToken: "default-plat-token",
	}
	platA := &platform.Platform{
		ID:         "plat-a-id",
		Name:       "PlatformA",
		ProxyToken: "plat-a-token",
	}
	platB := &platform.Platform{
		ID:         "plat-b-id",
		Name:       "PlatformB",
		ProxyToken: "plat-b-token",
	}
	platNoTok := &platform.Platform{
		ID:         "plat-empty-id",
		Name:       "PlatformNoToken",
		ProxyToken: "",
	}
	return &mockPlatformLookup{
		platforms: map[string]*platform.Platform{
			defPlat.ID:   defPlat,
			platA.ID:     platA,
			platB.ID:     platB,
			platNoTok.ID: platNoTok,
		},
		platformNames: map[string]*platform.Platform{
			defPlat.Name:   defPlat,
			platA.Name:     platA,
			platB.Name:     platB,
			platNoTok.Name: platNoTok,
		},
	}
}

func TestResolvePlatformForAuth(t *testing.T) {
	lookup := newAuthTestPlatformLookup()

	if got := ResolvePlatformForAuth(nil, "PlatformA"); got != nil {
		t.Fatalf("nil lookup should return nil, got %+v", got)
	}
	if got := ResolvePlatformForAuth(lookup, ""); got == nil || got.ID != platform.DefaultPlatformID {
		t.Fatalf("empty name should resolve Default platform, got %+v", got)
	}
	if got := ResolvePlatformForAuth(lookup, "Default"); got == nil || got.ID != platform.DefaultPlatformID {
		t.Fatalf("Default name should resolve Default platform, got %+v", got)
	}
	if got := ResolvePlatformForAuth(lookup, "PlatformA"); got == nil || got.ID != "plat-a-id" {
		t.Fatalf("PlatformA should resolve plat-a-id, got %+v", got)
	}
	if got := ResolvePlatformForAuth(lookup, "Unknown"); got != nil {
		t.Fatalf("unknown platform should return nil, got %+v", got)
	}
}

func TestValidateProxyToken_StrictIsolation(t *testing.T) {
	lookup := newAuthTestPlatformLookup()
	const globalTok = "global-secret"

	tests := []struct {
		name         string
		globalToken  string
		platLook     PlatformLookup
		platformName string
		provided     string
		want         bool
	}{
		// Global auth disabled (RESIN_PROXY_TOKEN="")
		{name: "disabled_empty_provided", globalToken: "", platLook: lookup, platformName: "PlatformA", provided: "", want: true},
		{name: "disabled_any_provided", globalToken: "", platLook: lookup, platformName: "PlatformA", provided: "anything", want: true},
		{name: "disabled_plat_token", globalToken: "", platLook: lookup, platformName: "PlatformA", provided: "plat-a-token", want: true},

		// Global token works everywhere
		{name: "global_matches_default_empty", globalToken: globalTok, platLook: lookup, platformName: "", provided: globalTok, want: true},
		{name: "global_matches_default_named", globalToken: globalTok, platLook: lookup, platformName: "Default", provided: globalTok, want: true},
		{name: "global_matches_platA", globalToken: globalTok, platLook: lookup, platformName: "PlatformA", provided: globalTok, want: true},
		{name: "global_matches_unknown", globalToken: globalTok, platLook: lookup, platformName: "Unknown", provided: globalTok, want: true},
		{name: "global_matches_nil_lookup", globalToken: globalTok, platLook: nil, platformName: "PlatformA", provided: globalTok, want: true},

		// Platform-specific token works ONLY for its own platform
		{name: "platA_token_for_platA", globalToken: globalTok, platLook: lookup, platformName: "PlatformA", provided: "plat-a-token", want: true},
		{name: "platB_token_for_platB", globalToken: globalTok, platLook: lookup, platformName: "PlatformB", provided: "plat-b-token", want: true},
		{name: "default_token_for_empty_name", globalToken: globalTok, platLook: lookup, platformName: "", provided: "default-plat-token", want: true},
		{name: "default_token_for_Default_name", globalToken: globalTok, platLook: lookup, platformName: "Default", provided: "default-plat-token", want: true},

		// Cross-platform isolation: MUST reject
		{name: "platA_token_rejected_for_platB", globalToken: globalTok, platLook: lookup, platformName: "PlatformB", provided: "plat-a-token", want: false},
		{name: "platA_token_rejected_for_default_empty", globalToken: globalTok, platLook: lookup, platformName: "", provided: "plat-a-token", want: false},
		{name: "platA_token_rejected_for_Default_name", globalToken: globalTok, platLook: lookup, platformName: "Default", provided: "plat-a-token", want: false},
		{name: "platA_token_rejected_for_unknown", globalToken: globalTok, platLook: lookup, platformName: "Unknown", provided: "plat-a-token", want: false},
		{name: "default_token_rejected_for_platA", globalToken: globalTok, platLook: lookup, platformName: "PlatformA", provided: "default-plat-token", want: false},
		{name: "platA_token_rejected_with_nil_lookup", globalToken: globalTok, platLook: nil, platformName: "PlatformA", provided: "plat-a-token", want: false},

		// Empty tokens and platforms without tokens MUST reject
		{name: "empty_provided_rejected_for_platA", globalToken: globalTok, platLook: lookup, platformName: "PlatformA", provided: "", want: false},
		{name: "empty_provided_rejected_for_platNoToken", globalToken: globalTok, platLook: lookup, platformName: "PlatformNoToken", provided: "", want: false},
		{name: "other_token_rejected_for_platNoToken", globalToken: globalTok, platLook: lookup, platformName: "PlatformNoToken", provided: "plat-a-token", want: false},
		{name: "global_matches_platNoToken", globalToken: globalTok, platLook: lookup, platformName: "PlatformNoToken", provided: globalTok, want: true},
		{name: "wrong_token_rejected", globalToken: globalTok, platLook: lookup, platformName: "PlatformA", provided: "wrong", want: false},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := ValidateProxyToken(tc.globalToken, tc.platLook, tc.platformName, tc.provided)
			if got != tc.want {
				t.Fatalf("ValidateProxyToken(%q, lookup, %q, %q) = %v, want %v",
					tc.globalToken, tc.platformName, tc.provided, got, tc.want)
			}
		})
	}
}
