package ipquality

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/Resinat/Resin/internal/netutil"
	"github.com/Resinat/Resin/internal/node"
)

const (
	SourceIPPure = "ippure"
	SourceIPAPIs = "ipapi_is"
	SourceIPAPI  = "ip_api"
	SourceGeoIP  = "geoip"

	defaultIPPureURL = "https://my.ippure.com/v1/info"
	defaultIPAPIsURL = "https://api.ipapi.is/"
	defaultIPAPIURL  = "http://ip-api.com/json/?fields=status,message,query,countryCode,city,isp,org,as,mobile,proxy,hosting"
)

// FetchFunc executes an HTTP GET request through the specified node outbound.
type FetchFunc func(ctx context.Context, hash node.Hash, url string) (netutil.OutboundHTTPResult, error)

// Provider queries a single external IP intelligence source through a node outbound.
type Provider interface {
	Name() string
	Label() string
	Probe(ctx context.Context, hash node.Hash, fetch FetchFunc) SourceReport
}

// DefaultProviders returns the built-in free, keyless public intelligence providers.
func DefaultProviders() []Provider {
	return []Provider{
		&IPPureProvider{URL: defaultIPPureURL},
		&IPAPIsProvider{URL: defaultIPAPIsURL},
		&IPAPIProvider{URL: defaultIPAPIURL},
	}
}

// --- IPPure ---

// IPPureProvider probes https://my.ippure.com/v1/info.
type IPPureProvider struct {
	URL string
}

func (p *IPPureProvider) Name() string  { return SourceIPPure }
func (p *IPPureProvider) Label() string { return "IPPure" }

type ippurePayload struct {
	IP             string          `json:"ip"`
	ASN            json.RawMessage `json:"asn"`
	ASOrganization string          `json:"asOrganization"`
	ISP            string          `json:"isp"`
	CountryCode    string          `json:"countryCode"`
	City           string          `json:"city"`
	FraudScore     *float64        `json:"fraudScore"`
	IsResidential  *bool           `json:"isResidential"`
	IsBroadcast    *bool           `json:"isBroadcast"`
	IsDataCenter   *bool           `json:"isDataCenter"`
	IsDatacenter   *bool           `json:"isDatacenter"`
	IsProxy        *bool           `json:"isProxy"`
	IsVPN          *bool           `json:"isVpn"`
	IsTor          *bool           `json:"isTor"`
	IsMobile       *bool           `json:"isMobile"`
}

func (p *IPPureProvider) Probe(ctx context.Context, hash node.Hash, fetch FetchFunc) SourceReport {
	report := SourceReport{
		Source: p.Name(),
		Label:  p.Label(),
	}
	targetURL := p.URL
	if targetURL == "" {
		targetURL = defaultIPPureURL
	}

	start := time.Now()
	res, err := fetch(ctx, hash, targetURL)
	report.LatencyMs = elapsedMs(start, res.Latency)
	if err != nil {
		report.Error = err.Error()
		return report
	}

	var payload ippurePayload
	if err := json.Unmarshal(res.Body, &payload); err != nil {
		report.Error = fmt.Sprintf("decode response: %v", err)
		return report
	}

	ip := normalizeIP(payload.IP)
	if ip == "" && payload.FraudScore == nil && payload.IsResidential == nil && payload.IsBroadcast == nil {
		report.Error = "empty response payload"
		return report
	}

	report.OK = true
	report.ObservedIP = ip
	report.ASN = parseFlexibleASN(payload.ASN)
	report.Org = strings.TrimSpace(payload.ASOrganization)
	report.ISP = strings.TrimSpace(payload.ISP)
	if report.ISP == "" {
		report.ISP = report.Org
	}
	report.CountryCode = normalizeCountryCode(payload.CountryCode)
	report.City = strings.TrimSpace(payload.City)

	if payload.FraudScore != nil && !math.IsNaN(*payload.FraudScore) && !math.IsInf(*payload.FraudScore, 0) {
		score := clampScore(int(math.Round(*payload.FraudScore)))
		report.RiskScore = intPtr(score)
	}

	dc := payload.IsDataCenter
	if dc == nil {
		dc = payload.IsDatacenter
	}
	if dc == nil && payload.IsResidential != nil {
		v := !*payload.IsResidential
		dc = &v
	}

	report.Flags = RiskFlags{
		Proxy:      cloneBoolPtr(payload.IsProxy),
		VPN:        cloneBoolPtr(payload.IsVPN),
		Tor:        cloneBoolPtr(payload.IsTor),
		Datacenter: cloneBoolPtr(dc),
		Mobile:     cloneBoolPtr(payload.IsMobile),
	}

	switch {
	case payload.IsMobile != nil && *payload.IsMobile:
		report.IPType = IPTypeMobile
	case payload.IsResidential != nil && *payload.IsResidential:
		report.IPType = IPTypeResidential
	case dc != nil && *dc:
		report.IPType = IPTypeDatacenter
	case payload.IsResidential != nil && !*payload.IsResidential:
		report.IPType = IPTypeDatacenter
	}

	if payload.IsBroadcast != nil {
		if *payload.IsBroadcast {
			report.NativeType = NativeTypeBroadcast
		} else {
			report.NativeType = NativeTypeNative
		}
	}

	return report
}

// --- ipapi.is ---

// IPAPIsProvider probes https://api.ipapi.is/.
type IPAPIsProvider struct {
	URL string
}

func (p *IPAPIsProvider) Name() string  { return SourceIPAPIs }
func (p *IPAPIsProvider) Label() string { return "ipapi.is" }

type ipapiIsPayload struct {
	IP           string `json:"ip"`
	Error        string `json:"error"`
	IsMobile     *bool  `json:"is_mobile"`
	IsCrawler    *bool  `json:"is_crawler"`
	IsDatacenter *bool  `json:"is_datacenter"`
	IsTor        *bool  `json:"is_tor"`
	IsProxy      *bool  `json:"is_proxy"`
	IsVPN        *bool  `json:"is_vpn"`
	IsAbuser     *bool  `json:"is_abuser"`
	Company      *struct {
		Name        string          `json:"name"`
		AbuserScore json.RawMessage `json:"abuser_score"`
		Type        string          `json:"type"`
	} `json:"company"`
	ASN *struct {
		ASN         json.RawMessage `json:"asn"`
		Org         string          `json:"org"`
		Descr       string          `json:"descr"`
		Country     string          `json:"country"`
		Type        string          `json:"type"`
		AbuserScore json.RawMessage `json:"abuser_score"`
	} `json:"asn"`
	Location *struct {
		CountryCode string `json:"country_code"`
		City        string `json:"city"`
	} `json:"location"`
}

func (p *IPAPIsProvider) Probe(ctx context.Context, hash node.Hash, fetch FetchFunc) SourceReport {
	report := SourceReport{
		Source: p.Name(),
		Label:  p.Label(),
	}
	targetURL := p.URL
	if targetURL == "" {
		targetURL = defaultIPAPIsURL
	}

	start := time.Now()
	res, err := fetch(ctx, hash, targetURL)
	report.LatencyMs = elapsedMs(start, res.Latency)
	if err != nil {
		report.Error = err.Error()
		return report
	}

	var payload ipapiIsPayload
	if err := json.Unmarshal(res.Body, &payload); err != nil {
		report.Error = fmt.Sprintf("decode response: %v", err)
		return report
	}
	if strings.TrimSpace(payload.Error) != "" {
		report.Error = strings.TrimSpace(payload.Error)
		return report
	}

	ip := normalizeIP(payload.IP)
	if ip == "" {
		report.Error = "missing ip field"
		return report
	}

	report.OK = true
	report.ObservedIP = ip
	report.Flags = RiskFlags{
		Proxy:      cloneBoolPtr(payload.IsProxy),
		VPN:        cloneBoolPtr(payload.IsVPN),
		Tor:        cloneBoolPtr(payload.IsTor),
		Datacenter: cloneBoolPtr(payload.IsDatacenter),
		Abuser:     cloneBoolPtr(payload.IsAbuser),
		Mobile:     cloneBoolPtr(payload.IsMobile),
		Crawler:    cloneBoolPtr(payload.IsCrawler),
	}

	if payload.Location != nil {
		report.CountryCode = normalizeCountryCode(payload.Location.CountryCode)
		report.City = strings.TrimSpace(payload.Location.City)
	}

	var companyType, asnType string
	if payload.Company != nil {
		report.Org = strings.TrimSpace(payload.Company.Name)
		companyType = strings.ToLower(strings.TrimSpace(payload.Company.Type))
	}
	if payload.ASN != nil {
		report.ASN = parseFlexibleASN(payload.ASN.ASN)
		report.RegisteredCountry = normalizeCountryCode(payload.ASN.Country)
		asnType = strings.ToLower(strings.TrimSpace(payload.ASN.Type))
		org := strings.TrimSpace(payload.ASN.Org)
		if org == "" {
			org = strings.TrimSpace(payload.ASN.Descr)
		}
		report.ISP = org
		if report.Org == "" {
			report.Org = org
		}
	}
	if report.ISP == "" {
		report.ISP = report.Org
	}

	report.IPType = classifyIPAPIsType(payload.IsMobile, payload.IsDatacenter, companyType, asnType)
	if report.CountryCode != "" && report.RegisteredCountry != "" {
		if report.CountryCode == report.RegisteredCountry {
			report.NativeType = NativeTypeNative
		} else {
			report.NativeType = NativeTypeBroadcast
		}
	}

	var rawAbuser json.RawMessage
	if payload.Company != nil && len(payload.Company.AbuserScore) > 0 {
		rawAbuser = payload.Company.AbuserScore
	} else if payload.ASN != nil && len(payload.ASN.AbuserScore) > 0 {
		rawAbuser = payload.ASN.AbuserScore
	}
	if score, detail, ok := parseIPAPIsAbuserScore(rawAbuser, report.Flags); ok {
		report.RiskScore = intPtr(score)
		report.RiskScoreDetail = detail
	}

	return report
}

func classifyIPAPIsType(isMobile, isDatacenter *bool, companyType, asnType string) IPType {
	if isMobile != nil && *isMobile {
		return IPTypeMobile
	}
	if isDatacenter != nil && *isDatacenter {
		return IPTypeDatacenter
	}
	for _, t := range []string{companyType, asnType} {
		switch t {
		case "isp":
			return IPTypeResidential
		case "hosting":
			return IPTypeDatacenter
		case "business", "education", "government", "banking":
			return IPTypeBusiness
		}
	}
	return IPTypeUnknown
}

// parseIPAPIsAbuserScore converts ipapi.is's abuser_score (e.g. "0.0117 (Elevated)"
// or numeric float) plus explicit threat booleans into a 0..100 risk score.
func parseIPAPIsAbuserScore(raw json.RawMessage, flags RiskFlags) (int, string, bool) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return 0, "", false
	}

	var detail string
	var ratio float64
	var hasRatio bool

	var asStr string
	if err := json.Unmarshal(raw, &asStr); err == nil {
		detail = strings.TrimSpace(asStr)
		fields := strings.Fields(detail)
		if len(fields) > 0 {
			if f, err := strconv.ParseFloat(fields[0], 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
				ratio = f
				hasRatio = true
			}
		}
	} else {
		var asFloat float64
		if err := json.Unmarshal(raw, &asFloat); err == nil && !math.IsNaN(asFloat) && !math.IsInf(asFloat, 0) {
			ratio = asFloat
			hasRatio = true
			detail = strconv.FormatFloat(asFloat, 'f', 4, 64)
		}
	}

	if !hasRatio && detail == "" {
		return 0, "", false
	}

	lower := strings.ToLower(detail)
	score := 0
	switch {
	case strings.Contains(lower, "very high"):
		score = 90
	case strings.Contains(lower, "very low"):
		score = 8
	case strings.Contains(lower, "high"):
		score = 72
	case strings.Contains(lower, "elevated"):
		score = 48
	case strings.Contains(lower, "low"):
		score = 22
	case hasRatio:
		switch {
		case ratio <= 0.0005:
			score = 8
		case ratio <= 0.002:
			score = 22
		case ratio <= 0.01:
			score = 45
		case ratio <= 0.05:
			score = 70
		default:
			score = 90
		}
	default:
		return 0, "", false
	}

	if flags.Tor != nil && *flags.Tor && score < 85 {
		score = 85
	}
	if flags.Abuser != nil && *flags.Abuser && score < 75 {
		score = 75
	}
	if flags.Proxy != nil && *flags.Proxy && score < 55 {
		score = 55
	}
	if flags.VPN != nil && *flags.VPN && score < 50 {
		score = 50
	}
	if flags.Datacenter != nil && *flags.Datacenter && score < 35 {
		score = 35
	}

	return clampScore(score), detail, true
}

// --- ip-api.com ---

// IPAPIProvider probes http://ip-api.com/json/.
type IPAPIProvider struct {
	URL string
}

func (p *IPAPIProvider) Name() string  { return SourceIPAPI }
func (p *IPAPIProvider) Label() string { return "ip-api.com" }

type ipAPIResponse struct {
	Status      string `json:"status"`
	Message     string `json:"message"`
	Query       string `json:"query"`
	CountryCode string `json:"countryCode"`
	City        string `json:"city"`
	ISP         string `json:"isp"`
	Org         string `json:"org"`
	AS          string `json:"as"`
	Mobile      *bool  `json:"mobile"`
	Proxy       *bool  `json:"proxy"`
	Hosting     *bool  `json:"hosting"`
}

func (p *IPAPIProvider) Probe(ctx context.Context, hash node.Hash, fetch FetchFunc) SourceReport {
	report := SourceReport{
		Source: p.Name(),
		Label:  p.Label(),
	}
	targetURL := p.URL
	if targetURL == "" {
		targetURL = defaultIPAPIURL
	}

	start := time.Now()
	res, err := fetch(ctx, hash, targetURL)
	report.LatencyMs = elapsedMs(start, res.Latency)
	if err != nil {
		report.Error = err.Error()
		return report
	}

	var payload ipAPIResponse
	if err := json.Unmarshal(res.Body, &payload); err != nil {
		report.Error = fmt.Sprintf("decode response: %v", err)
		return report
	}
	if strings.ToLower(strings.TrimSpace(payload.Status)) != "success" {
		msg := strings.TrimSpace(payload.Message)
		if msg == "" {
			msg = "status=" + payload.Status
		}
		report.Error = msg
		return report
	}

	ip := normalizeIP(payload.Query)
	if ip == "" {
		report.Error = "missing query ip"
		return report
	}

	report.OK = true
	report.ObservedIP = ip
	report.CountryCode = normalizeCountryCode(payload.CountryCode)
	report.City = strings.TrimSpace(payload.City)
	report.ISP = strings.TrimSpace(payload.ISP)
	report.Org = strings.TrimSpace(payload.Org)
	if report.Org == "" {
		report.Org = report.ISP
	}
	report.ASN = parseASString(payload.AS)

	report.Flags = RiskFlags{
		Proxy:      cloneBoolPtr(payload.Proxy),
		Datacenter: cloneBoolPtr(payload.Hosting),
		Mobile:     cloneBoolPtr(payload.Mobile),
	}

	switch {
	case payload.Mobile != nil && *payload.Mobile:
		report.IPType = IPTypeMobile
	case payload.Hosting != nil && *payload.Hosting:
		report.IPType = IPTypeDatacenter
	case payload.Hosting != nil && !*payload.Hosting && report.ISP != "":
		report.IPType = IPTypeResidential
	}

	return report
}

// --- Parsing helpers ---

func elapsedMs(start time.Time, measured time.Duration) int64 {
	d := time.Since(start)
	if d <= 0 && measured > 0 {
		d = measured
	}
	ms := d.Milliseconds()
	if ms < 1 && d > 0 {
		return 1
	}
	return ms
}

func normalizeIP(raw string) string {
	addr, err := netip.ParseAddr(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	return addr.Unmap().String()
}

func normalizeCountryCode(raw string) string {
	code := strings.ToLower(strings.TrimSpace(raw))
	if len(code) != 2 {
		return ""
	}
	for i := 0; i < 2; i++ {
		if code[i] < 'a' || code[i] > 'z' {
			return ""
		}
	}
	return code
}

func parseFlexibleASN(raw json.RawMessage) int {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return 0
	}
	var n int
	if err := json.Unmarshal(raw, &n); err == nil && n > 0 {
		return n
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return parseASString(s)
	}
	return 0
}

func parseASString(raw string) int {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0
	}
	fields := strings.Fields(s)
	if len(fields) == 0 {
		return 0
	}
	token := strings.TrimPrefix(strings.ToUpper(fields[0]), "AS")
	n, err := strconv.Atoi(token)
	if err != nil || n <= 0 {
		return 0
	}
	return n
}
