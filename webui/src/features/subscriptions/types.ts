export type Subscription = {
  id: string;
  name: string;
  source_type: "remote" | "local";
  url: string;
  content: string;
  node_include_regexes: string[];
  node_exclude_regexes: string[];
  update_interval: string;
  node_count: number;
  healthy_node_count: number;
  ephemeral: boolean;
  incremental_alive_nodes: boolean;
  chain_proxy: boolean;
  chain_relay: boolean;
  ephemeral_node_evict_delay: string;
  enabled: boolean;
  default_routing_disabled: boolean;
  created_at: string;
  last_checked?: string;
  last_updated?: string;
  last_error?: string;
};

export type PageResponse<T> = {
  items: T[];
  total: number;
  limit: number;
  offset: number;
};

export type SubscriptionCreateInput = {
  name: string;
  source_type?: "remote" | "local";
  url?: string;
  content?: string;
  node_include_regexes?: string[];
  node_exclude_regexes?: string[];
  update_interval?: string;
  enabled?: boolean;
  default_routing_disabled?: boolean;
  ephemeral?: boolean;
  incremental_alive_nodes?: boolean;
  chain_proxy?: boolean;
  chain_relay?: boolean;
  ephemeral_node_evict_delay?: string;
};

export type SubscriptionUpdateInput = {
  name?: string;
  url?: string;
  content?: string;
  node_include_regexes?: string[];
  node_exclude_regexes?: string[];
  update_interval?: string;
  enabled?: boolean;
  default_routing_disabled?: boolean;
  ephemeral?: boolean;
  incremental_alive_nodes?: boolean;
  chain_proxy?: boolean;
  chain_relay?: boolean;
  ephemeral_node_evict_delay?: string;
};

export type SubscriptionFilterPreviewRequest = {
  url: string;
  node_include_regexes: string[];
  node_exclude_regexes: string[];
  force_refresh?: boolean;
};

export type SubscriptionFilterPreviewNode = {
  tag: string;
  type: string;
  node_hash: string;
};

export type SubscriptionFilterPreviewFilteredNode = {
  tag: string;
  type: string;
  node_hash: string;
  reason: "excluded" | "not_included";
  matched_rule?: string;
};

export type SubscriptionFilterPreviewResponse = {
  total_count: number;
  kept_count: number;
  filtered_count: number;
  unique_kept_count: number;
  from_cache: boolean;
  fetched_at: string;
  kept_nodes: SubscriptionFilterPreviewNode[];
  filtered_nodes: SubscriptionFilterPreviewFilteredNode[];
  kept_truncated: boolean;
  filtered_truncated: boolean;
};
