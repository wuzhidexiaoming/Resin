package platform

import (
	"regexp"
	"strings"
	"testing"
)

func TestGenerateProxyToken(t *testing.T) {
	urlSafePattern := regexp.MustCompile(`^[A-Za-z0-9_-]{32}$`)
	seen := make(map[string]struct{}, 64)

	for i := 0; i < 64; i++ {
		tok, err := GenerateProxyToken()
		if err != nil {
			t.Fatalf("GenerateProxyToken() iteration %d: %v", i, err)
		}
		if len(tok) != 32 {
			t.Fatalf("token length = %d, want 32 (%q)", len(tok), tok)
		}
		if !urlSafePattern.MatchString(tok) {
			t.Fatalf("token %q does not match URL-safe base64url alphabet", tok)
		}
		if err := ValidateProxyToken(tok); err != nil {
			t.Fatalf("generated token %q failed ValidateProxyToken: %v", tok, err)
		}
		if _, dup := seen[tok]; dup {
			t.Fatalf("duplicate token generated: %q", tok)
		}
		seen[tok] = struct{}{}
	}
}

func TestValidateProxyToken(t *testing.T) {
	valid := []string{
		"a",
		"proxy-secret_123",
		strings.Repeat("a", MaxProxyTokenLength),
		"AaBbCcDdEeFf0123456789_-",
	}
	for _, tok := range valid {
		if err := ValidateProxyToken(tok); err != nil {
			t.Errorf("ValidateProxyToken(%q) unexpected error: %v", tok, err)
		}
	}

	invalid := []struct {
		name  string
		token string
	}{
		{name: "empty", token: ""},
		{name: "too_long", token: strings.Repeat("a", MaxProxyTokenLength+1)},
		{name: "dot", token: "bad.token"},
		{name: "colon", token: "bad:token"},
		{name: "pipe", token: "bad|token"},
		{name: "slash", token: "bad/token"},
		{name: "backslash", token: `bad\token`},
		{name: "at", token: "bad@token"},
		{name: "question", token: "bad?token"},
		{name: "hash", token: "bad#token"},
		{name: "percent", token: "bad%token"},
		{name: "tilde", token: "bad~token"},
		{name: "space", token: "bad token"},
		{name: "tab", token: "bad\ttoken"},
		{name: "newline", token: "bad\ntoken"},
		{name: "cr", token: "bad\rtoken"},
		{name: "reserved_api", token: "api"},
		{name: "reserved_api_upper", token: "API"},
		{name: "reserved_healthz", token: "healthz"},
		{name: "reserved_healthz_mixed", token: "HealthZ"},
		{name: "reserved_ui", token: "ui"},
		{name: "reserved_ui_upper", token: "UI"},
	}
	for _, tc := range invalid {
		t.Run(tc.name, func(t *testing.T) {
			if err := ValidateProxyToken(tc.token); err == nil {
				t.Fatalf("ValidateProxyToken(%q): expected error, got nil", tc.token)
			}
		})
	}
}
