package platform

import (
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"strings"
)

const (
	// ProxyTokenRandomBytes is the number of cryptographic random bytes used
	// when generating a per-platform proxy token (24 bytes -> 32 base64url chars).
	ProxyTokenRandomBytes = 24

	// MaxProxyTokenLength is the maximum permitted byte length of a proxy token
	// (comfortably under the 255-byte RFC 1929 SOCKS5 password limit).
	MaxProxyTokenLength = 128

	proxyTokenForbiddenChars   = ".:|/\\@?#%~"
	proxyTokenForbiddenSpacing = " \t\r\n"
)

// GenerateProxyToken generates a cryptographically random, URL-safe, V1-safe
// proxy token (32 characters from [A-Za-z0-9_-], 192 bits of entropy).
func GenerateProxyToken() (string, error) {
	var raw [ProxyTokenRandomBytes]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("read random bytes: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(raw[:]), nil
}

// ValidateProxyToken validates a proxy token against V1 proxy auth, URL path,
// and SOCKS5 credential rules.
func ValidateProxyToken(token string) error {
	if token == "" {
		return fmt.Errorf("must be non-empty")
	}
	if len(token) > MaxProxyTokenLength {
		return fmt.Errorf("must be at most %d bytes", MaxProxyTokenLength)
	}
	if strings.ContainsAny(token, proxyTokenForbiddenChars) {
		return fmt.Errorf("must not contain any of %q", proxyTokenForbiddenChars)
	}
	if strings.ContainsAny(token, proxyTokenForbiddenSpacing) {
		return fmt.Errorf("must not contain spaces, tabs, newlines, or carriage returns")
	}
	if strings.EqualFold(token, "api") || strings.EqualFold(token, "healthz") || strings.EqualFold(token, "ui") {
		return fmt.Errorf("must not be reserved keyword: api, healthz, ui")
	}
	return nil
}
