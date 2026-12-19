package proxy

import (
	"crypto/subtle"

	"github.com/Resinat/Resin/internal/outbound"
	"github.com/Resinat/Resin/internal/platform"
)

func resolvePlatformLookup(platLook PlatformLookup, pool outbound.PoolAccessor) PlatformLookup {
	if platLook != nil {
		return platLook
	}
	if lookup, ok := pool.(PlatformLookup); ok {
		return lookup
	}
	return nil
}

// ResolvePlatformForAuth resolves the target platform for proxy token authentication.
// Empty platformName maps to the built-in Default platform; non-empty names resolve
// by exact platform name.
func ResolvePlatformForAuth(platLook PlatformLookup, platformName string) *platform.Platform {
	if platLook == nil {
		return nil
	}
	if platformName == "" {
		plat, ok := platLook.GetPlatform(platform.DefaultPlatformID)
		if !ok {
			return nil
		}
		return plat
	}
	plat, ok := platLook.GetPlatformByName(platformName)
	if !ok {
		return nil
	}
	return plat
}

func constantTimeTokenEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func matchesPlatformProxyToken(platLook PlatformLookup, platformName, candidate string) bool {
	if candidate == "" {
		return false
	}
	plat := ResolvePlatformForAuth(platLook, platformName)
	if plat == nil || plat.ProxyToken == "" {
		return false
	}
	return constantTimeTokenEqual(candidate, plat.ProxyToken)
}

// ValidateProxyToken validates providedToken against globalToken or the target
// platform's custom ProxyToken using constant-time comparison.
//
// When globalToken is empty, global proxy authentication is disabled and this
// returns true. When globalToken is non-empty, providedToken must be non-empty
// and must match either globalToken or the resolved target platform's non-empty
// ProxyToken. Platform tokens are strictly scoped to their own platform.
func ValidateProxyToken(globalToken string, platLook PlatformLookup, platformName, providedToken string) bool {
	if globalToken == "" {
		return true
	}
	if providedToken == "" {
		return false
	}
	if constantTimeTokenEqual(providedToken, globalToken) {
		return true
	}
	return matchesPlatformProxyToken(platLook, platformName, providedToken)
}
