// Package ipquality implements multi-source egress IP quality probing,
// aggregation, and egress-IP-keyed persistent caching.
package ipquality

import "strings"

// RiskLevel categorizes an egress IP's overall risk profile.
type RiskLevel string

const (
	RiskLevelUnknown  RiskLevel = "unknown"
	RiskLevelVeryLow  RiskLevel = "very_low"  // 0..15
	RiskLevelLow      RiskLevel = "low"       // 16..35
	RiskLevelMedium   RiskLevel = "medium"    // 36..65
	RiskLevelHigh     RiskLevel = "high"      // 66..85
	RiskLevelVeryHigh RiskLevel = "very_high" // 86..100
)

// IPType classifies the network usage type of an egress IP.
type IPType string

const (
	IPTypeUnknown     IPType = "unknown"
	IPTypeResidential IPType = "residential"
	IPTypeDatacenter  IPType = "datacenter"
	IPTypeMobile      IPType = "mobile"
	IPTypeBusiness    IPType = "business"
)

// NativeType classifies whether an IP is native to its announced country or broadcast.
type NativeType string

const (
	NativeTypeUnknown   NativeType = "unknown"
	NativeTypeNative    NativeType = "native"
	NativeTypeBroadcast NativeType = "broadcast"
)

// RiskFlags holds normalized boolean threat and network signals.
// Nil indicates the upstream source(s) did not report that signal.
type RiskFlags struct {
	Proxy      *bool `json:"proxy,omitempty"`
	VPN        *bool `json:"vpn,omitempty"`
	Tor        *bool `json:"tor,omitempty"`
	Datacenter *bool `json:"datacenter,omitempty"`
	Abuser     *bool `json:"abuser,omitempty"`
	Mobile     *bool `json:"mobile,omitempty"`
	Crawler    *bool `json:"crawler,omitempty"`
}

// Clone returns a deep copy of RiskFlags.
func (f RiskFlags) Clone() RiskFlags {
	return RiskFlags{
		Proxy:      cloneBoolPtr(f.Proxy),
		VPN:        cloneBoolPtr(f.VPN),
		Tor:        cloneBoolPtr(f.Tor),
		Datacenter: cloneBoolPtr(f.Datacenter),
		Abuser:     cloneBoolPtr(f.Abuser),
		Mobile:     cloneBoolPtr(f.Mobile),
		Crawler:    cloneBoolPtr(f.Crawler),
	}
}

// SourceReport holds the parsed result from a single IP intelligence source.
type SourceReport struct {
	Source            string     `json:"source"`
	Label             string     `json:"label"`
	OK                bool       `json:"ok"`
	Error             string     `json:"error,omitempty"`
	LatencyMs         int64      `json:"latency_ms,omitempty"`
	ObservedIP        string     `json:"observed_ip,omitempty"`
	RiskScore         *int       `json:"risk_score,omitempty"`
	RiskScoreDetail   string     `json:"risk_score_detail,omitempty"`
	IPType            IPType     `json:"ip_type,omitempty"`
	NativeType        NativeType `json:"native_type,omitempty"`
	CountryCode       string     `json:"country_code,omitempty"`
	RegisteredCountry string     `json:"registered_country,omitempty"`
	City              string     `json:"city,omitempty"`
	ASN               int        `json:"asn,omitempty"`
	ISP               string     `json:"isp,omitempty"`
	Org               string     `json:"org,omitempty"`
	Flags             RiskFlags  `json:"flags,omitempty"`
}

// Clone returns a deep copy of SourceReport.
func (s SourceReport) Clone() SourceReport {
	out := s
	out.RiskScore = cloneIntPtr(s.RiskScore)
	out.Flags = s.Flags.Clone()
	return out
}

// Report is the aggregated egress IP quality assessment cached per egress IP.
type Report struct {
	EgressIP           string         `json:"egress_ip"`
	RiskScore          *int           `json:"risk_score,omitempty"`
	RiskScoreEstimated bool           `json:"risk_score_estimated,omitempty"`
	RiskLevel          RiskLevel      `json:"risk_level"`
	IPType             IPType         `json:"ip_type"`
	NativeType         NativeType     `json:"native_type"`
	CountryCode        string         `json:"country_code,omitempty"`
	RegisteredCountry  string         `json:"registered_country,omitempty"`
	City               string         `json:"city,omitempty"`
	ASN                int            `json:"asn,omitempty"`
	ISP                string         `json:"isp,omitempty"`
	Org                string         `json:"org,omitempty"`
	Flags              RiskFlags      `json:"flags,omitempty"`
	Sources            []SourceReport `json:"sources"`
	ProbedAt           string         `json:"probed_at"`
	ProbedAtNs         int64          `json:"-"`
}

// Clone returns a deep copy of Report.
func (r Report) Clone() Report {
	out := r
	out.RiskScore = cloneIntPtr(r.RiskScore)
	out.Flags = r.Flags.Clone()
	if len(r.Sources) > 0 {
		out.Sources = make([]SourceReport, len(r.Sources))
		for i, src := range r.Sources {
			out.Sources[i] = src.Clone()
		}
	} else {
		out.Sources = []SourceReport{}
	}
	return out
}

// ProbeResult is returned by synchronous IP quality probe endpoints.
type ProbeResult struct {
	NodeHash string `json:"node_hash"`
	Cached   bool   `json:"cached"`
	Report   Report `json:"report"`
}

// RiskLevelFromScore maps a 0..100 risk score into a discrete RiskLevel bucket.
func RiskLevelFromScore(score int) RiskLevel {
	switch {
	case score <= 15:
		return RiskLevelVeryLow
	case score <= 35:
		return RiskLevelLow
	case score <= 65:
		return RiskLevelMedium
	case score <= 85:
		return RiskLevelHigh
	default:
		return RiskLevelVeryHigh
	}
}

// ParseRiskLevel validates and normalizes a risk level query parameter.
func ParseRiskLevel(raw string) (RiskLevel, bool) {
	switch RiskLevel(strings.ToLower(strings.TrimSpace(raw))) {
	case RiskLevelUnknown, RiskLevelVeryLow, RiskLevelLow, RiskLevelMedium, RiskLevelHigh, RiskLevelVeryHigh:
		return RiskLevel(strings.ToLower(strings.TrimSpace(raw))), true
	default:
		return "", false
	}
}

// ParseIPType validates and normalizes an IP type query parameter.
func ParseIPType(raw string) (IPType, bool) {
	switch IPType(strings.ToLower(strings.TrimSpace(raw))) {
	case IPTypeUnknown, IPTypeResidential, IPTypeDatacenter, IPTypeMobile, IPTypeBusiness:
		return IPType(strings.ToLower(strings.TrimSpace(raw))), true
	default:
		return "", false
	}
}

// ParseNativeType validates and normalizes a native type query parameter.
func ParseNativeType(raw string) (NativeType, bool) {
	switch NativeType(strings.ToLower(strings.TrimSpace(raw))) {
	case NativeTypeUnknown, NativeTypeNative, NativeTypeBroadcast:
		return NativeType(strings.ToLower(strings.TrimSpace(raw))), true
	default:
		return "", false
	}
}

func boolPtr(v bool) *bool { return &v }
func intPtr(v int) *int    { return &v }

func cloneBoolPtr(v *bool) *bool {
	if v == nil {
		return nil
	}
	cp := *v
	return &cp
}

func cloneIntPtr(v *int) *int {
	if v == nil {
		return nil
	}
	cp := *v
	return &cp
}

func clampScore(v int) int {
	if v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return v
}
