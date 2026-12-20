export type NodeTag = {
  subscription_id: string;
  subscription_name: string;
  tag: string;
};

export type IPQualityRiskLevel = "unknown" | "very_low" | "low" | "medium" | "high" | "very_high";
export type IPQualityIPType = "unknown" | "residential" | "datacenter" | "mobile" | "business";
export type IPQualityNativeType = "unknown" | "native" | "broadcast";

export type IPQualityRiskFlags = {
  proxy?: boolean;
  vpn?: boolean;
  tor?: boolean;
  datacenter?: boolean;
  abuser?: boolean;
  mobile?: boolean;
  crawler?: boolean;
};

export type IPQualitySourceReport = {
  source: string;
  label: string;
  ok: boolean;
  error?: string;
  latency_ms?: number;
  observed_ip?: string;
  risk_score?: number;
  risk_score_detail?: string;
  ip_type?: IPQualityIPType;
  native_type?: IPQualityNativeType;
  country_code?: string;
  registered_country?: string;
  city?: string;
  asn?: number;
  isp?: string;
  org?: string;
  flags?: IPQualityRiskFlags;
};

export type IPQualityReport = {
  egress_ip: string;
  risk_score?: number;
  risk_score_estimated?: boolean;
  risk_level: IPQualityRiskLevel;
  ip_type: IPQualityIPType;
  native_type: IPQualityNativeType;
  country_code?: string;
  registered_country?: string;
  city?: string;
  asn?: number;
  isp?: string;
  org?: string;
  flags?: IPQualityRiskFlags;
  sources: IPQualitySourceReport[];
  probed_at: string;
};

export type IPQualityProbeResult = {
  node_hash: string;
  cached: boolean;
  report: IPQualityReport;
};

export type NodeSummary = {
  node_hash: string;
  created_at: string;
  enabled: boolean;
  display_tag?: string;
  chain_proxy: boolean;
  relay_node_hash?: string;
  relay_node_tag?: string;
  has_outbound: boolean;
  last_error?: string;
  circuit_open_since?: string;
  failure_count: number;
  egress_ip?: string;
  reference_latency_ms?: number;
  region?: string;
  last_egress_update?: string;
  last_latency_probe_attempt?: string;
  last_authority_latency_probe_attempt?: string;
  last_egress_update_attempt?: string;
  ip_quality?: IPQualityReport;
  tags: NodeTag[];
};

export type PageResponse<T> = {
  items: T[];
  total: number;
  limit: number;
  offset: number;
  unique_egress_ips: number;
  unique_healthy_egress_ips: number;
};

export type NodeSortBy = "tag" | "created_at" | "failure_count" | "region" | "ip_risk_score";
export type SortOrder = "asc" | "desc";

export type NodeListFilters = {
  platform_id?: string;
  subscription_id?: string;
  tag_keyword?: string;
  region?: string;
  egress_ip?: string;
  probed_since?: string;
  enabled?: boolean;
  circuit_open?: boolean;
  has_outbound?: boolean;
  ip_risk_level?: IPQualityRiskLevel;
  ip_type?: IPQualityIPType;
  ip_native_type?: IPQualityNativeType;
  ip_quality_probed?: boolean;
};

export type NodeListQuery = NodeListFilters & {
  sort_by?: NodeSortBy;
  sort_order?: SortOrder;
  limit?: number;
  offset?: number;
};

export type EgressProbeResult = {
  egress_ip: string;
  region?: string;
  latency_ewma_ms: number;
};

export type LatencyProbeResult = {
  latency_ewma_ms: number;
};
