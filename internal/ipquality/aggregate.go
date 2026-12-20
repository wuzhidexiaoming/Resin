package ipquality

import (
	"net/netip"
	"time"
)

// GeoCountriesFunc returns lowercase ISO country code and registered country code
// from local GeoIP MMDB, if available.
type GeoCountriesFunc func(ip netip.Addr) (country, registeredCountry string)

// Aggregate combines individual provider reports plus optional local GeoIP MMDB
// fallback into a single unified egress IP quality Report.
func Aggregate(
	sources []SourceReport,
	fallbackIP string,
	geoLookup GeoCountriesFunc,
	probedAt time.Time,
) Report {
	clonedSources := make([]SourceReport, len(sources))
	for i, s := range sources {
		clonedSources[i] = s.Clone()
	}

	egressIP := chooseObservedIP(clonedSources, fallbackIP)

	// Optional local GeoIP MMDB country + registered_country lookup for zero-cost fallback.
	var geoCountry, geoRegistered string
	if geoLookup != nil && egressIP != "" {
		if addr, err := netip.ParseAddr(egressIP); err == nil {
			geoCountry, geoRegistered = geoLookup(addr)
			geoCountry = normalizeCountryCode(geoCountry)
			geoRegistered = normalizeCountryCode(geoRegistered)
		}
	}

	flags := mergeFlags(clonedSources)
	ipType := chooseIPType(clonedSources, flags)
	nativeType := chooseNativeType(clonedSources, geoCountry, geoRegistered)

	countryCode := firstNonEmpty(clonedSources, func(s SourceReport) string { return s.CountryCode })
	if countryCode == "" {
		countryCode = geoCountry
	}
	registeredCountry := firstNonEmpty(clonedSources, func(s SourceReport) string { return s.RegisteredCountry })
	if registeredCountry == "" {
		registeredCountry = geoRegistered
	}
	city := firstNonEmpty(clonedSources, func(s SourceReport) string { return s.City })
	isp := firstNonEmpty(clonedSources, func(s SourceReport) string { return s.ISP })
	org := firstNonEmpty(clonedSources, func(s SourceReport) string { return s.Org })
	if org == "" {
		org = isp
	}
	if isp == "" {
		isp = org
	}
	asn := firstPositiveInt(clonedSources, func(s SourceReport) int { return s.ASN })

	score, estimated := chooseRiskScore(clonedSources, flags, nativeType, ipType)
	riskLevel := RiskLevelUnknown
	if score != nil {
		riskLevel = RiskLevelFromScore(*score)
	}

	utcTime := probedAt.UTC()
	return Report{
		EgressIP:           egressIP,
		RiskScore:          score,
		RiskScoreEstimated: estimated,
		RiskLevel:          riskLevel,
		IPType:             ipType,
		NativeType:         nativeType,
		CountryCode:        countryCode,
		RegisteredCountry:  registeredCountry,
		City:               city,
		ASN:                asn,
		ISP:                isp,
		Org:                org,
		Flags:              flags,
		Sources:            clonedSources,
		ProbedAt:           utcTime.Format(time.RFC3339Nano),
		ProbedAtNs:         utcTime.UnixNano(),
	}
}

func chooseObservedIP(sources []SourceReport, fallbackIP string) string {
	counts := make(map[string]int)
	var order []string
	for _, s := range sources {
		if !s.OK || s.ObservedIP == "" {
			continue
		}
		if _, seen := counts[s.ObservedIP]; !seen {
			order = append(order, s.ObservedIP)
		}
		counts[s.ObservedIP]++
	}
	if len(order) > 0 {
		bestIP := order[0]
		bestCount := counts[bestIP]
		for _, ip := range order[1:] {
			if counts[ip] > bestCount {
				bestIP = ip
				bestCount = counts[ip]
			}
		}
		return bestIP
	}
	return normalizeIP(fallbackIP)
}

func mergeFlags(sources []SourceReport) RiskFlags {
	var out RiskFlags
	for _, s := range sources {
		if !s.OK {
			continue
		}
		out.Proxy = mergeBoolFlag(out.Proxy, s.Flags.Proxy)
		out.VPN = mergeBoolFlag(out.VPN, s.Flags.VPN)
		out.Tor = mergeBoolFlag(out.Tor, s.Flags.Tor)
		out.Datacenter = mergeBoolFlag(out.Datacenter, s.Flags.Datacenter)
		out.Abuser = mergeBoolFlag(out.Abuser, s.Flags.Abuser)
		out.Mobile = mergeBoolFlag(out.Mobile, s.Flags.Mobile)
		out.Crawler = mergeBoolFlag(out.Crawler, s.Flags.Crawler)
	}
	return out
}

// mergeBoolFlag merges two nullable booleans conservatively: true > false > nil.
func mergeBoolFlag(cur, next *bool) *bool {
	if next == nil {
		return cur
	}
	if cur == nil {
		return cloneBoolPtr(next)
	}
	if *cur || *next {
		return boolPtr(true)
	}
	return boolPtr(false)
}

func chooseIPType(sources []SourceReport, flags RiskFlags) IPType {
	// Priority order follows provider slice order (IPPure -> ipapi.is -> ip-api.com).
	for _, s := range sources {
		if !s.OK || s.IPType == "" || s.IPType == IPTypeUnknown {
			continue
		}
		return s.IPType
	}
	if flags.Mobile != nil && *flags.Mobile {
		return IPTypeMobile
	}
	if flags.Datacenter != nil && *flags.Datacenter {
		return IPTypeDatacenter
	}
	return IPTypeUnknown
}

func chooseNativeType(sources []SourceReport, geoCountry, geoRegistered string) NativeType {
	// 1. Trust IPPure's explicit isBroadcast signal first.
	for _, s := range sources {
		if s.OK && s.Source == SourceIPPure && s.NativeType != "" && s.NativeType != NativeTypeUnknown {
			return s.NativeType
		}
	}
	// 2. Local MMDB country vs registered_country comparison.
	if geoCountry != "" && geoRegistered != "" {
		if geoCountry == geoRegistered {
			return NativeTypeNative
		}
		return NativeTypeBroadcast
	}
	// 3. Any other provider that supplied both location country and registered ASN country.
	for _, s := range sources {
		if s.OK && s.NativeType != "" && s.NativeType != NativeTypeUnknown {
			return s.NativeType
		}
	}
	return NativeTypeUnknown
}

func chooseRiskScore(
	sources []SourceReport,
	flags RiskFlags,
	nativeType NativeType,
	ipType IPType,
) (*int, bool) {
	// 1. Prefer IPPure's direct 0..100 fraudScore.
	for _, s := range sources {
		if s.OK && s.Source == SourceIPPure && s.RiskScore != nil {
			v := clampScore(*s.RiskScore)
			return intPtr(v), false
		}
	}
	// 2. Fall back to any other source that produced a numeric risk score (e.g. ipapi.is).
	for _, s := range sources {
		if s.OK && s.RiskScore != nil {
			v := clampScore(*s.RiskScore)
			return intPtr(v), false
		}
	}
	// 3. Deterministic heuristic fallback when only flag-based sources (e.g. ip-api.com) succeeded.
	anyOK := false
	for _, s := range sources {
		if s.OK {
			anyOK = true
			break
		}
	}
	if !anyOK {
		return nil, false
	}

	score := 10
	if flags.Tor != nil && *flags.Tor {
		score += 55
	}
	if (flags.Proxy != nil && *flags.Proxy) || (flags.VPN != nil && *flags.VPN) {
		score += 35
	}
	if flags.Abuser != nil && *flags.Abuser {
		score += 35
	}
	if (flags.Datacenter != nil && *flags.Datacenter) || ipType == IPTypeDatacenter {
		score += 25
	}
	if nativeType == NativeTypeBroadcast {
		score += 10
	}
	if flags.Crawler != nil && *flags.Crawler {
		score += 15
	}
	return intPtr(clampScore(score)), true
}

func firstNonEmpty(sources []SourceReport, getter func(SourceReport) string) string {
	for _, s := range sources {
		if !s.OK {
			continue
		}
		if v := getter(s); v != "" {
			return v
		}
	}
	return ""
}

func firstPositiveInt(sources []SourceReport, getter func(SourceReport) int) int {
	for _, s := range sources {
		if !s.OK {
			continue
		}
		if v := getter(s); v > 0 {
			return v
		}
	}
	return 0
}
