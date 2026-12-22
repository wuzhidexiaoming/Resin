import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createColumnHelper } from "@tanstack/react-table";
import { AlertTriangle, ArrowRight, Check, Copy, Eraser, Globe, Plus, RefreshCw, ShieldCheck, Sparkles, Square, Trash2, X, Zap } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { Link, useLocation } from "react-router-dom";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { DataTable } from "../../components/ui/DataTable";
import { Card } from "../../components/ui/Card";
import { Input } from "../../components/ui/Input";
import { OffsetPagination } from "../../components/ui/OffsetPagination";
import { Drawer, Modal } from "../../components/ui/OverlayDialog";
import { SearchableSelect, type SearchableSelectOption } from "../../components/ui/SearchableSelect";
import { Select } from "../../components/ui/Select";
import { Switch } from "../../components/ui/Switch";
import { ToastContainer } from "../../components/ui/Toast";
import { useToast } from "../../hooks/useToast";
import { useI18n } from "../../i18n";
import { ApiError } from "../../lib/api-client";
import { formatApiErrorMessage } from "../../lib/error-message";
import { readPageSize, savePageSize } from "../../lib/page-size";
import { formatDateTime, formatRelativeTime } from "../../lib/time";
import { listPlatforms } from "../platforms/api";
import { PlatformTokenDisplay } from "../platforms/PlatformTokenDisplay";
import {
  ALL_NODES_INDEX_QUERY_KEY,
  ALL_PLATFORMS_QUERY_KEY,
  SINGLE_NODE_BATCH_CONCURRENCY,
  SingleNodeCreationError,
  buildSingleNodeIndex,
  buildSingleNodeProxyString,
  collectCandidateTags,
  copyTextToClipboard,
  createSingleNodePlatformForNode,
  readStoredCopyFormat,
  readStoredRegionPrefix,
  runConcurrentBatch,
  saveStoredCopyFormat,
  saveStoredRegionPrefix,
  type ProxyCopyFormat,
} from "../platforms/singleNodePlatform";
import type { Platform } from "../platforms/types";
import { listSubscriptions } from "../subscriptions/api";
import type { Subscription } from "../subscriptions/types";
import { getEnvConfig } from "../systemConfig/api";
import { deleteNode, getNode, listNodes, probeEgress, probeIPQuality, probeLatency } from "./api";
import {
  IP_QUALITY_BATCH_CONCURRENCY,
  collectRiskFlagDisplays,
  formatRiskScore,
  ipTypeBadgeVariant,
  ipTypeLabel,
  nativeTypeBadgeVariant,
  nativeTypeLabel,
  riskBadgeVariant,
  riskLevelLabel,
} from "./ipQuality";
import type {
  IPQualityIPType,
  IPQualityNativeType,
  IPQualityRiskLevel,
  NodeListFilters,
  NodeSortBy,
  NodeSummary,
  PageResponse,
  SortOrder,
} from "./types";
import { getAllRegions, getRegionName } from "./regions";

type NodeStatusFilter = "all" | "healthy" | "circuit_open" | "error" | "disabled";
type NodeDisplayStatus = "healthy" | "circuit_open" | "pending_test" | "error" | "disabled";
type ProbeAction = "egress" | "latency" | "ip_quality";
type IPRiskFilter = "" | "unprobed" | IPQualityRiskLevel;
type IPTypeFilter = "" | IPQualityIPType;
type IPNativeFilter = "" | IPQualityNativeType;

type NodeFilterDraft = {
  platform_id: string;
  subscription_id: string;
  tag_keyword: string;
  region: string;
  egress_ip: string;
  status: NodeStatusFilter;
  ip_risk: IPRiskFilter;
  ip_type: IPTypeFilter;
  ip_native_type: IPNativeFilter;
};

const defaultFilterDraft: NodeFilterDraft = {
  platform_id: "",
  subscription_id: "",
  tag_keyword: "",
  region: "",
  egress_ip: "",
  status: "all",
  ip_risk: "",
  ip_type: "",
  ip_native_type: "",
};

const PAGE_SIZE_OPTIONS = [20, 50, 100, 200, 500, 1000, 2000, 5000] as const;
const EMPTY_PLATFORMS: Platform[] = [];
const EMPTY_SUBSCRIPTIONS: Subscription[] = [];

function parseBoolParam(value: string | null): boolean | undefined {
  if (value === null) {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }

  return undefined;
}

function parseStatusParam(value: string | null): NodeStatusFilter | undefined {
  if (value === null) {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === "all" || normalized === "healthy" || normalized === "circuit_open" || normalized === "error" || normalized === "disabled") {
    return normalized;
  }

  return undefined;
}

function statusFromQuery(params: URLSearchParams): NodeStatusFilter {
  const explicitStatus = parseStatusParam(params.get("status"));
  if (explicitStatus) {
    return explicitStatus;
  }

  const hasOutbound = parseBoolParam(params.get("has_outbound"));
  const circuitOpen = parseBoolParam(params.get("circuit_open"));
  const enabled = parseBoolParam(params.get("enabled"));

  if (enabled === false) {
    return "disabled";
  }

  if (hasOutbound === false) {
    return "error";
  }
  if (hasOutbound === true && circuitOpen === true) {
    return "circuit_open";
  }
  if (hasOutbound === true && circuitOpen === false) {
    return "healthy";
  }

  return "all";
}

function trimQueryValue(params: URLSearchParams, key: string): string {
  return params.get(key)?.trim() ?? "";
}

function parseIPRiskParam(params: URLSearchParams): IPRiskFilter {
  const probed = parseBoolParam(params.get("ip_quality_probed"));
  if (probed === false) {
    return "unprobed";
  }
  const raw = trimQueryValue(params, "ip_risk_level").toLowerCase();
  if (raw === "very_low" || raw === "low" || raw === "medium" || raw === "high" || raw === "very_high" || raw === "unknown") {
    return raw;
  }
  return "";
}

function parseIPTypeParam(value: string | null): IPTypeFilter {
  const raw = value?.trim().toLowerCase() ?? "";
  if (raw === "residential" || raw === "datacenter" || raw === "mobile" || raw === "business" || raw === "unknown") {
    return raw;
  }
  return "";
}

function parseIPNativeParam(value: string | null): IPNativeFilter {
  const raw = value?.trim().toLowerCase() ?? "";
  if (raw === "native" || raw === "broadcast" || raw === "unknown") {
    return raw;
  }
  return "";
}

function draftFromQuery(search: string): NodeFilterDraft {
  const params = new URLSearchParams(search);
  const tagKeyword = trimQueryValue(params, "tag_keyword") || trimQueryValue(params, "tag");

  return {
    platform_id: trimQueryValue(params, "platform_id"),
    subscription_id: trimQueryValue(params, "subscription_id"),
    tag_keyword: tagKeyword,
    region: trimQueryValue(params, "region").toUpperCase(),
    egress_ip: trimQueryValue(params, "egress_ip"),
    status: statusFromQuery(params),
    ip_risk: parseIPRiskParam(params),
    ip_type: parseIPTypeParam(params.get("ip_type")),
    ip_native_type: parseIPNativeParam(params.get("ip_native_type")),
  };
}



function draftToActiveFilters(draft: NodeFilterDraft): NodeListFilters {
  let circuit_open: boolean | undefined = undefined;
  let has_outbound: boolean | undefined = undefined;
  let enabled: boolean | undefined = undefined;

  switch (draft.status) {
    case "healthy":
      enabled = true;
      has_outbound = true;
      circuit_open = false;
      break;
    case "circuit_open":
      enabled = true;
      has_outbound = true;
      circuit_open = true;
      break;
    case "error":
      enabled = true;
      has_outbound = false;
      break;
    case "disabled":
      enabled = false;
      break;
    case "all":
    default:
      break;
  }

  return {
    platform_id: draft.platform_id,
    subscription_id: draft.subscription_id,
    tag_keyword: draft.tag_keyword,
    region: draft.region,
    egress_ip: draft.egress_ip,
    enabled,
    circuit_open,
    has_outbound,
    ip_quality_probed: draft.ip_risk === "unprobed" ? false : undefined,
    ip_risk_level: draft.ip_risk && draft.ip_risk !== "unprobed" ? draft.ip_risk : undefined,
    ip_type: draft.ip_type || undefined,
    ip_native_type: draft.ip_native_type || undefined,
  };
}

function firstTag(node: { display_tag?: string; tags: { tag: string }[] }): string {
  if (node.display_tag && node.display_tag.trim()) {
    return node.display_tag;
  }
  if (!node.tags.length) {
    return "-";
  }
  return node.tags[0].tag;
}

function hasReferenceLatency(node: NodeSummary): node is NodeSummary & { reference_latency_ms: number } {
  return typeof node.reference_latency_ms === "number";
}

function isPendingTestNode(node: NodeSummary): boolean {
  return Boolean(node.circuit_open_since) && node.failure_count === 0;
}

function getNodeDisplayStatus(node: NodeSummary): NodeDisplayStatus {
  if (!node.enabled) {
    return "disabled";
  }
  if (!node.has_outbound) {
    return "error";
  }
  if (isPendingTestNode(node)) {
    return "pending_test";
  }
  if (node.circuit_open_since) {
    return "circuit_open";
  }
  return "healthy";
}

function referenceLatencyColor(latencyMs: number): string {
  if (!Number.isFinite(latencyMs)) {
    return "var(--text-secondary)";
  }
  if (latencyMs <= 400) {
    return "var(--success)";
  }
  if (latencyMs <= 1000) {
    return "var(--warning)";
  }
  return "var(--danger)";
}

function displayableReferenceLatencyMs(node: NodeSummary): number | null {
  if (getNodeDisplayStatus(node) !== "healthy") {
    return null;
  }
  if (!hasReferenceLatency(node)) {
    return null;
  }
  return node.reference_latency_ms;
}


function formatLatency(value: number): string {
  if (!Number.isFinite(value)) {
    return "-";
  }
  return `${value.toFixed(0)} ms`;
}

function sortIndicator(active: boolean, order: SortOrder): string {
  if (!active) {
    return "↕";
  }
  return order === "asc" ? "▲" : "▼";
}

function regionToFlag(region: string | undefined): string {
  if (!region || region.length !== 2) {
    return region || "-";
  }
  const code = region.toUpperCase();
  const flag = String.fromCodePoint(...[...code].map((c) => c.charCodeAt(0) + 127397));
  const name = getRegionName(code);
  return name ? `${flag} ${code} (${name})` : `${flag} ${code}`;
}

type NodesTableMeta = {
  t: ReturnType<typeof useI18n>["t"];
  headerCheckboxRef: RefObject<HTMLInputElement | null>;
  allSelectableSelected: boolean;
  hasBatchProgress: boolean;
  selectableCount: number;
  sortBy: NodeSortBy;
  sortOrder: SortOrder;
  singleNodeIndex: ReturnType<typeof buildSingleNodeIndex>;
  selectedHashes: Set<string>;
  creatingHashes: Set<string>;
  rowCreateErrors: Record<string, string>;
  copiedPlatformId: string | null;
  revealedPlatformIds: Set<string>;
  isProbePending: (hash: string, action: ProbeAction) => boolean;
  isDeletingNode: (hash: string) => boolean;
  changeSort: (target: NodeSortBy) => void;
  toggleSelectAllOnPage: (checked: boolean) => void;
  toggleSelectNode: (hash: string, checked: boolean) => void;
  handleCopyPlatformProxy: (platform: Platform) => Promise<void>;
  handleSingleCreate: (node: NodeSummary) => Promise<void>;
  setPlatformTokenVisible: (platformId: string, visible: boolean) => void;
  runProbeEgress: (hash: string) => Promise<void>;
  runProbeLatency: (hash: string) => Promise<void>;
  runProbeIPQuality: (hash: string, force?: boolean) => Promise<void>;
  requestDeleteNode: (node: NodeSummary) => void;
};

const nodeColumnHelper = createColumnHelper<NodeSummary>();

const NODE_COLUMNS = [
  nodeColumnHelper.display({
    id: "select",
    header: (info) => {
      const meta = info.table.options.meta as NodesTableMeta;
      return (
        <div className="nodes-select-cell" onClick={(event) => event.stopPropagation()}>
          <input
            ref={meta.headerCheckboxRef}
            type="checkbox"
            className="single-node-checkbox"
            checked={meta.allSelectableSelected}
            disabled={meta.hasBatchProgress || meta.selectableCount === 0}
            aria-label={meta.t("全选当前页节点")}
            title={meta.t("全选当前页节点")}
            onChange={(event) => meta.toggleSelectAllOnPage(event.target.checked)}
          />
        </div>
      );
    },
    cell: (info) => {
      const meta = info.table.options.meta as NodesTableMeta;
      const node = info.row.original;
      const disabled = meta.hasBatchProgress;
      return (
        <div className="nodes-select-cell" onClick={(event) => event.stopPropagation()}>
          <input
            type="checkbox"
            className="single-node-checkbox"
            checked={meta.selectedHashes.has(node.node_hash)}
            disabled={disabled}
            aria-label={meta.t("选择节点 {{name}}", { name: firstTag(node) })}
            title={meta.t("选择节点 {{name}}", { name: firstTag(node) })}
            onChange={(event) => meta.toggleSelectNode(node.node_hash, event.target.checked)}
          />
        </div>
      );
    },
  }),
  nodeColumnHelper.accessor((row) => firstTag(row), {
    id: "tag",
    header: (info) => {
      const meta = info.table.options.meta as NodesTableMeta;
      return (
        <button type="button" className="table-sort-btn" aria-description={meta.t("可排序")} onClick={() => meta.changeSort("tag")}>
          {meta.t("节点名")}
          <span aria-hidden="true">{sortIndicator(meta.sortBy === "tag", meta.sortOrder)}</span>
        </button>
      );
    },
    cell: (info) => {
      const meta = info.table.options.meta as NodesTableMeta;
      const node = info.row.original;
      const relayName = node.relay_node_tag || node.relay_node_hash;
      return (
        <div className="nodes-tag-cell">
          <span title={info.getValue() as string}>{info.getValue() as string}</span>
          {node.chain_proxy && (
            <small title={relayName || meta.t("未分配")}>
              {meta.t("线路：")}
              {relayName || <em>{meta.t("未分配")}</em>}
            </small>
          )}
        </div>
      );
    },
  }),
  nodeColumnHelper.accessor("region", {
    header: (info) => {
      const meta = info.table.options.meta as NodesTableMeta;
      return (
        <button type="button" className="table-sort-btn" aria-description={meta.t("可排序")} onClick={() => meta.changeSort("region")}>
          {meta.t("区域")}
          <span aria-hidden="true">{sortIndicator(meta.sortBy === "region", meta.sortOrder)}</span>
        </button>
      );
    },
    cell: (info) => {
      const val = regionToFlag(info.getValue());
      return (
        <div style={{ maxWidth: "100px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={val}>
          {val}
        </div>
      );
    },
  }),
  nodeColumnHelper.accessor("egress_ip", {
    header: (info) => (info.table.options.meta as NodesTableMeta).t("出口 IP"),
    cell: (info) => {
      const val = info.getValue() || "-";
      return (
        <div style={{ maxWidth: "100px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={val}>
          {val}
        </div>
      );
    },
  }),
  nodeColumnHelper.display({
    id: "ip_risk_score",
    header: (info) => {
      const meta = info.table.options.meta as NodesTableMeta;
      return (
        <button
          type="button"
          className="table-sort-btn"
          aria-description={meta.t("可排序")}
          onClick={() => meta.changeSort("ip_risk_score")}
        >
          {meta.t("IP 质量")}
          <span aria-hidden="true">{sortIndicator(meta.sortBy === "ip_risk_score", meta.sortOrder)}</span>
        </button>
      );
    },
    cell: (info) => {
      const meta = info.table.options.meta as NodesTableMeta;
      const node = info.row.original;
      if (meta.isProbePending(node.node_hash, "ip_quality")) {
        return <Badge variant="info">{meta.t("检测中...")}</Badge>;
      }
      const quality = node.ip_quality;
      if (!quality) {
        return <span className="nodes-empty-cell">-</span>;
      }
      const scoreText = formatRiskScore(quality);
      const tooltipParts = [
        `${riskLevelLabel(quality.risk_level, meta.t)}${quality.risk_score_estimated ? ` (${meta.t("估算")})` : ""}`,
        quality.asn ? `AS${quality.asn}` : "",
        quality.isp || quality.org || "",
        quality.probed_at ? formatDateTime(quality.probed_at) : "",
      ].filter(Boolean);
      return (
        <div className="ip-quality-cell" title={tooltipParts.join(" · ")}>
          <Badge variant={riskBadgeVariant(quality.risk_level)} className="ip-quality-score-badge">
            {scoreText === "-" ? riskLevelLabel(quality.risk_level, meta.t) : `${scoreText} ${meta.t("分")}`}
          </Badge>
          <div className="ip-quality-subbadges">
            {quality.ip_type && quality.ip_type !== "unknown" ? (
              <Badge variant={ipTypeBadgeVariant(quality.ip_type)} className="ip-quality-pill">
                {ipTypeLabel(quality.ip_type, meta.t)}
              </Badge>
            ) : null}
            {quality.native_type && quality.native_type !== "unknown" ? (
              <Badge variant={nativeTypeBadgeVariant(quality.native_type)} className="ip-quality-pill">
                {nativeTypeLabel(quality.native_type, meta.t)}
              </Badge>
            ) : null}
          </div>
        </div>
      );
    },
  }),
  nodeColumnHelper.display({
    id: "reference_latency_ms",
    header: (info) => (info.table.options.meta as NodesTableMeta).t("参考延迟"),
    cell: (info) => {
      const node = info.row.original;
      const latencyMs = displayableReferenceLatencyMs(node);
      if (latencyMs === null) {
        return "-";
      }
      return (
        <span style={{ color: referenceLatencyColor(latencyMs), fontWeight: 600 }}>
          {formatLatency(latencyMs)}
        </span>
      );
    },
  }),
  nodeColumnHelper.accessor("last_latency_probe_attempt", {
    header: (info) => (info.table.options.meta as NodesTableMeta).t("上次探测"),
    cell: (info) => formatRelativeTime(info.getValue()),
  }),
  nodeColumnHelper.accessor("failure_count", {
    header: (info) => {
      const meta = info.table.options.meta as NodesTableMeta;
      return (
        <button type="button" className="table-sort-btn" onClick={() => meta.changeSort("failure_count")}>
          {meta.t("连续失败")}
          <span>{sortIndicator(meta.sortBy === "failure_count", meta.sortOrder)}</span>
        </button>
      );
    },
    cell: (info) => {
      const node = info.row.original;
      return !node.has_outbound ? "-" : node.failure_count;
    },
  }),
  nodeColumnHelper.display({
    id: "status",
    header: (info) => (info.table.options.meta as NodesTableMeta).t("状态"),
    cell: (info) => {
      const meta = info.table.options.meta as NodesTableMeta;
      const node = info.row.original;
      const status = getNodeDisplayStatus(node);
      if (status === "disabled") return <Badge variant="neutral">{meta.t("禁用")}</Badge>;
      if (status === "error") return <Badge variant="danger">{meta.t("错误")}</Badge>;
      if (status === "pending_test") return <Badge variant="muted">{meta.t("待测")}</Badge>;
      if (status === "circuit_open") return <Badge variant="warning">{meta.t("熔断")}</Badge>;
      return <Badge variant="success">{meta.t("健康")}</Badge>;
    },
  }),
  nodeColumnHelper.accessor("created_at", {
    header: (info) => {
      const meta = info.table.options.meta as NodesTableMeta;
      return (
        <button type="button" className="table-sort-btn" onClick={() => meta.changeSort("created_at")}>
          {meta.t("创建时间")}
          <span>{sortIndicator(meta.sortBy === "created_at", meta.sortOrder)}</span>
        </button>
      );
    },
    cell: (info) => {
      const val = formatDateTime(info.getValue());
      if (val === "-") return val;
      const parts = val.split(" ");
      if (parts.length >= 2) {
        return (
          <div className="logs-cell-stack">
            <span>{parts[0]}</span>
            <small>{parts.slice(1).join(" ")}</small>
          </div>
        );
      }
      return val;
    },
  }),
  nodeColumnHelper.display({
    id: "single_node_platform",
    header: (info) => (info.table.options.meta as NodesTableMeta).t("专属平台"),
    cell: (info) => {
      const meta = info.table.options.meta as NodesTableMeta;
      const node = info.row.original;
      const boundPlatforms = meta.singleNodeIndex.byNodeHash.get(node.node_hash) ?? [];
      const primaryPlatform = boundPlatforms[0] ?? null;
      const isCreating = meta.creatingHashes.has(node.node_hash);
      const createError = meta.rowCreateErrors[node.node_hash];
      const hasTags = collectCandidateTags(node).length > 0;

      return (
        <div className="nodes-single-platform-cell" onClick={(event) => event.stopPropagation()}>
          {primaryPlatform ? (
            <>
              <div className="single-node-bound-row">
                <Link
                  to={`/platforms/${primaryPlatform.id}`}
                  className="single-node-platform-link"
                  title={meta.t("打开平台 {{name}} 详情", { name: primaryPlatform.name })}
                >
                  {primaryPlatform.name}
                </Link>
                {boundPlatforms.length > 1 ? (
                  <Badge variant="muted" title={boundPlatforms.map((p) => p.name).join(", ")}>
                    +{boundPlatforms.length - 1}
                  </Badge>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  className="single-node-copy-btn"
                  aria-label={meta.t("复制 {{name}} 代理", { name: primaryPlatform.name })}
                  title={meta.t("复制 {{name}} 代理", { name: primaryPlatform.name })}
                  onClick={() => void meta.handleCopyPlatformProxy(primaryPlatform)}
                >
                  {meta.copiedPlatformId === primaryPlatform.id ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                </Button>
              </div>
              <PlatformTokenDisplay
                key={primaryPlatform.id}
                token={primaryPlatform.proxy_token}
                variant="compact"
                platformName={primaryPlatform.name}
                visible={meta.revealedPlatformIds.has(primaryPlatform.id)}
                onVisibleChange={(visible) => meta.setPlatformTokenVisible(primaryPlatform.id, visible)}
                className="single-node-table-token"
              />
            </>
          ) : hasTags ? (
            <div className="single-node-create-wrap">
              <Button
                size="sm"
                variant="secondary"
                className="single-node-create-btn"
                disabled={meta.hasBatchProgress || isCreating}
                onClick={() => void meta.handleSingleCreate(node)}
                title={meta.t("为该节点创建单节点专属平台")}
              >
                <Plus size={13} aria-hidden="true" />
                {isCreating ? meta.t("创建中...") : meta.t("建平台")}
              </Button>
              {createError ? (
                <span className="single-node-inline-error" title={createError}>
                  {createError}
                </span>
              ) : null}
            </div>
          ) : (
            <span className="nodes-empty-cell">-</span>
          )}
        </div>
      );
    },
  }),
  nodeColumnHelper.display({
    id: "actions",
    header: (info) => (info.table.options.meta as NodesTableMeta).t("操作"),
    cell: (info) => {
      const meta = info.table.options.meta as NodesTableMeta;
      const node = info.row.original;
      const isDeleting = meta.isDeletingNode(node.node_hash);
      return (
        <div className="subscriptions-row-actions" onClick={(event) => event.stopPropagation()}>
          <Button
            size="sm"
            variant="ghost"
            title={node.ip_quality ? meta.t("重新检测 IP 质量") : meta.t("触发 IP 质量探测")}
            aria-label={node.ip_quality ? meta.t("重新检测 IP 质量") : meta.t("触发 IP 质量探测")}
            onClick={() => void meta.runProbeIPQuality(node.node_hash, Boolean(node.ip_quality))}
            disabled={isDeleting || meta.isProbePending(node.node_hash, "ip_quality") || !node.has_outbound}
          >
            <ShieldCheck size={14} />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            title={meta.t("触发出口探测")}
            aria-label={meta.t("触发出口探测")}
            onClick={() => void meta.runProbeEgress(node.node_hash)}
            disabled={isDeleting || meta.isProbePending(node.node_hash, "egress")}
          >
            <Globe size={14} />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            title={meta.t("触发延迟探测")}
            aria-label={meta.t("触发延迟探测")}
            onClick={() => void meta.runProbeLatency(node.node_hash)}
            disabled={isDeleting || meta.isProbePending(node.node_hash, "latency")}
          >
            <Zap size={14} />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            title={meta.t("删除节点")}
            aria-label={meta.t("删除节点 {{name}}", { name: firstTag(node) })}
            onClick={() => meta.requestDeleteNode(node)}
            disabled={meta.hasBatchProgress || isDeleting}
            style={{ color: "var(--delete-btn-color, #c27070)" }}
          >
            <Trash2 size={14} aria-hidden="true" />
          </Button>
        </div>
      );
    },
  }),
];

export function NodesPage() {
  const { locale, t } = useI18n();
  const location = useLocation();
  const [draftFilters, setDraftFilters] = useState<NodeFilterDraft>(() => draftFromQuery(location.search));
  const [activeFilters, setActiveFilters] = useState<NodeListFilters>(() =>
    draftToActiveFilters(draftFromQuery(location.search))
  );
  const [sortBy, setSortBy] = useState<NodeSortBy>("tag");
  const [sortOrder, setSortOrder] = useState<SortOrder>("asc");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState<number>(() => readPageSize("nodes", PAGE_SIZE_OPTIONS, 200));
  const [selectedNodeHash, setSelectedNodeHash] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [pendingEgressHashes, setPendingEgressHashes] = useState<Set<string>>(() => new Set());
  const [pendingLatencyHashes, setPendingLatencyHashes] = useState<Set<string>>(() => new Set());
  const [pendingQualityHashes, setPendingQualityHashes] = useState<Set<string>>(() => new Set());
  const [selectedHashes, setSelectedHashes] = useState<Set<string>>(() => new Set());
  const [useRegionPrefix, setUseRegionPrefix] = useState<boolean>(() => readStoredRegionPrefix());
  const [forceQualityRetest, setForceQualityRetest] = useState(false);
  const [copyFormat, setCopyFormat] = useState<ProxyCopyFormat>(() => readStoredCopyFormat());
  const [creatingHashes, setCreatingHashes] = useState<Set<string>>(() => new Set());
  const [deletingHashes, setDeletingHashes] = useState<Set<string>>(() => new Set());
  const [deleteConfirm, setDeleteConfirm] = useState<{ mode: "single" | "batch"; nodes: NodeSummary[] } | null>(null);
  const [rowCreateErrors, setRowCreateErrors] = useState<Record<string, string>>({});
  const [copiedPlatformId, setCopiedPlatformId] = useState<string | null>(null);
  const [revealedPlatformIds, setRevealedPlatformIds] = useState<Set<string>>(() => new Set());
  const [batchProgress, setBatchProgress] = useState<{
    kind: "create_platform" | "probe_ip_quality" | "delete_nodes";
    done: number;
    total: number;
    stopping: boolean;
  } | null>(null);
  const deleteConfirmTitleId = useId();
  const { toasts, showToast, dismissToast } = useToast();
  const pendingEgressHashesRef = useRef<Set<string>>(new Set());
  const pendingLatencyHashesRef = useRef<Set<string>>(new Set());
  const pendingQualityHashesRef = useRef<Set<string>>(new Set());
  const creatingHashesRef = useRef<Set<string>>(new Set());
  const deletingHashesRef = useRef<Set<string>>(new Set());
  const batchStopRef = useRef(false);
  const batchAbortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const headerCheckboxRef = useRef<HTMLInputElement | null>(null);

  const queryClient = useQueryClient();

  const allRegions = useMemo(() => getAllRegions(locale), [locale]);

  const envQuery = useQuery({
    queryKey: ["system-env-config"],
    queryFn: getEnvConfig,
    staleTime: 60_000,
  });
  const proxyTokenSet = envQuery.data?.proxy_token_set ?? true;
  const resinPort = envQuery.data?.resin_port ?? 2260;
  const publicProxyHost = envQuery.data?.public_proxy_host ?? "";

  const platformsQuery = useQuery({
    queryKey: ALL_PLATFORMS_QUERY_KEY,
    queryFn: async () => {
      const data = await listPlatforms({
        limit: 100000,
        offset: 0,
      });
      return data.items;
    },
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
  const platforms = platformsQuery.data ?? EMPTY_PLATFORMS;

  const allNodesQuery = useQuery({
    queryKey: ALL_NODES_INDEX_QUERY_KEY,
    queryFn: () =>
      listNodes({
        limit: 100000,
        offset: 0,
      }),
    staleTime: 30_000,
    refetchInterval: 30_000,
  });

  const subscriptionsQuery = useQuery({
    queryKey: ["subscriptions", "all"],
    queryFn: async () => {
      const data = await listSubscriptions({
        limit: 100000,
        offset: 0,
      });
      return data.items;
    },
    staleTime: 60_000,
  });
  const subscriptions = subscriptionsQuery.data ?? EMPTY_SUBSCRIPTIONS;

  const nodesQuery = useQuery({
    queryKey: ["nodes", activeFilters, sortBy, sortOrder, page, pageSize],
    queryFn: () =>
      listNodes({
        ...activeFilters,
        sort_by: sortBy,
        sort_order: sortOrder,
        limit: pageSize,
        offset: page * pageSize,
      }),
    refetchInterval: 30_000,
    placeholderData: (prev) => prev,
  });

  const nodesPage = nodesQuery.data ?? {
    items: [],
    total: 0,
    limit: pageSize,
    offset: page * pageSize,
    unique_egress_ips: 0,
    unique_healthy_egress_ips: 0,
  };
  const nodes = nodesPage.items;

  const allNodesComplete = Boolean(
    allNodesQuery.isSuccess && allNodesQuery.data && allNodesQuery.data.items.length >= allNodesQuery.data.total
  );
  const indexNodes = useMemo(
    () => (allNodesComplete && allNodesQuery.data ? allNodesQuery.data.items : nodes),
    [allNodesComplete, allNodesQuery.data, nodes]
  );
  const singleNodeIndex = useMemo(
    () => buildSingleNodeIndex(platforms, indexNodes),
    [platforms, indexNodes]
  );

  const platformFilterOptions = useMemo<SearchableSelectOption[]>(
    () => [
      { value: "", label: t("无限制") },
      ...platforms.map((platform) => {
        const singleMeta = singleNodeIndex.byPlatformId.get(platform.id);
        return {
          value: platform.id,
          label: platform.name,
          description: singleMeta?.targetTag,
          meta: String(platform.routable_node_count),
          keywords: singleMeta ? [singleMeta.targetTag] : undefined,
        };
      }),
    ],
    [platforms, singleNodeIndex, t]
  );

  const subscriptionFilterOptions = useMemo<SearchableSelectOption[]>(
    () => [
      { value: "", label: t("全部") },
      ...subscriptions.map((subscription) => ({
        value: subscription.id,
        label: subscription.name,
        meta: String(subscription.node_count),
      })),
    ],
    [subscriptions, t]
  );

  const regionFilterOptions = useMemo<SearchableSelectOption[]>(
    () => [
      { value: "", label: t("全部") },
      ...allRegions.map((region) => ({
        value: region.code,
        label: region.name,
        keywords: region.keywords,
      })),
    ],
    [allRegions, t]
  );
  const orphanedCount = allNodesComplete ? singleNodeIndex.orphanedPlatforms.length : 0;

  const creatableNodesOnPage = useMemo(
    () =>
      nodes.filter(
        (node) =>
          !singleNodeIndex.byNodeHash.has(node.node_hash) &&
          collectCandidateTags(node).length > 0
      ),
    [nodes, singleNodeIndex]
  );

  const selectedNodesOnPage = useMemo(
    () => nodes.filter((node) => selectedHashes.has(node.node_hash)),
    [nodes, selectedHashes]
  );

  const selectedCreatableNodes = useMemo(
    () => creatableNodesOnPage.filter((node) => selectedHashes.has(node.node_hash)),
    [creatableNodesOnPage, selectedHashes]
  );

  const selectedProbableNodes = useMemo(
    () => selectedNodesOnPage.filter((node) => node.has_outbound),
    [selectedNodesOnPage]
  );

  const allSelectableSelected =
    nodes.length > 0 && selectedNodesOnPage.length === nodes.length;
  const someSelectableSelected =
    selectedNodesOnPage.length > 0 && selectedNodesOnPage.length < nodes.length;

  useEffect(() => {
    if (headerCheckboxRef.current) {
      headerCheckboxRef.current.indeterminate = someSelectableSelected;
    }
  }, [someSelectableSelected]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      batchAbortRef.current?.abort();
    };
  }, []);

  const totalPages = Math.max(1, Math.ceil(nodesPage.total / pageSize));

  const selectedNode = useMemo(() => {
    if (!selectedNodeHash) {
      return null;
    }
    return nodes.find((item) => item.node_hash === selectedNodeHash) ?? null;
  }, [nodes, selectedNodeHash]);

  const selectedHash = selectedNode?.node_hash || "";

  const nodeDetailQuery = useQuery({
    queryKey: ["node", selectedHash],
    queryFn: () => getNode(selectedHash),
    enabled: Boolean(selectedHash) && drawerOpen,
    refetchInterval: 30_000,
  });

  const detailNode = nodeDetailQuery.data ?? selectedNode;
  const drawerVisible = drawerOpen && Boolean(detailNode);

  const openDrawer = (hash: string) => {
    setSelectedNodeHash(hash);
    setDrawerOpen(true);
  };

  const refreshNodes = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["nodes"] }),
      queryClient.invalidateQueries({ queryKey: ["platforms"] }),
    ]);
    if (selectedHash) {
      await queryClient.invalidateQueries({ queryKey: ["node", selectedHash] });
    }
  };

  const formatSingleNodeError = (error: unknown): string => {
    if (error instanceof SingleNodeCreationError) {
      return t(error.message);
    }
    return formatApiErrorMessage(error, t);
  };

  const handleToggleRegionPrefix = (checked: boolean) => {
    setUseRegionPrefix(checked);
    saveStoredRegionPrefix(checked);
  };

  const handleCopyFormatChange = (next: ProxyCopyFormat) => {
    setCopyFormat(next);
    saveStoredCopyFormat(next);
  };

  const handleCopyPlatformProxy = async (platform: Platform) => {
    const value = buildSingleNodeProxyString({
      platformName: platform.name,
      format: copyFormat,
      proxyToken: platform.proxy_token,
      proxyTokenSet,
      publicProxyHost,
      fallbackPort: resinPort,
    });
    const ok = await copyTextToClipboard(value);
    if (!ok) {
      showToast("error", t("复制失败，请检查浏览器剪贴板权限"));
      return;
    }
    setCopiedPlatformId(platform.id);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedPlatformId((prev) => (prev === platform.id ? null : prev));
    }, 1500);
    showToast("success", t("已复制 {{name}}", { name: platform.name }));
  };

  const toggleSelectNode = (hash: string, checked: boolean) => {
    setSelectedHashes((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(hash);
      } else {
        next.delete(hash);
      }
      return next;
    });
  };

  const toggleSelectAllOnPage = (checked: boolean) => {
    setSelectedHashes((prev) => {
      const next = new Set(prev);
      for (const node of nodes) {
        if (checked) {
          next.add(node.node_hash);
        } else {
          next.delete(node.node_hash);
        }
      }
      return next;
    });
  };

  const clearSelectedNodes = () => {
    setSelectedHashes(new Set());
  };

  const markCreating = (hash: string, active: boolean) => {
    const next = new Set(creatingHashesRef.current);
    if (active) {
      next.add(hash);
    } else {
      next.delete(hash);
    }
    creatingHashesRef.current = next;
    setCreatingHashes(next);
  };

  const markDeleting = (hash: string, active: boolean) => {
    const next = new Set(deletingHashesRef.current);
    if (active) {
      next.add(hash);
    } else {
      next.delete(hash);
    }
    deletingHashesRef.current = next;
    setDeletingHashes(next);
  };

  const isDeletingNode = (hash: string): boolean => deletingHashes.has(hash);

  const refreshAfterDelete = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["nodes"] }),
      queryClient.invalidateQueries({ queryKey: ["platforms"] }),
      queryClient.invalidateQueries({ queryKey: ["subscriptions"] }),
    ]);
  };

  const removeNodeLocalState = (hashes: string[]) => {
    if (hashes.length === 0) {
      return;
    }
    const removedSet = new Set(hashes);
    setSelectedHashes((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const hash of removedSet) {
        if (next.delete(hash)) {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setRowCreateErrors((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const hash of removedSet) {
        if (hash in next) {
          delete next[hash];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    for (const hash of removedSet) {
      queryClient.removeQueries({ queryKey: ["node", hash] });
    }
    if (selectedNodeHash && removedSet.has(selectedNodeHash)) {
      setDrawerOpen(false);
      setSelectedNodeHash("");
    }
  };

  const requestDeleteNode = (node: NodeSummary) => {
    if (batchProgress || deletingHashesRef.current.has(node.node_hash)) {
      return;
    }
    setDeleteConfirm({ mode: "single", nodes: [node] });
  };

  const requestBatchDelete = () => {
    if (batchProgress || selectedNodesOnPage.length === 0) {
      return;
    }
    setDeleteConfirm({ mode: "batch", nodes: [...selectedNodesOnPage] });
  };

  const executeSingleDelete = async (node: NodeSummary) => {
    if (batchProgress || deletingHashesRef.current.has(node.node_hash)) {
      return;
    }
    markDeleting(node.node_hash, true);
    try {
      await deleteNode(node.node_hash);
      setDeleteConfirm(null);
      removeNodeLocalState([node.node_hash]);
      if (nodes.length === 1 && page > 0) {
        setPage(page - 1);
      }
      await refreshAfterDelete();
      showToast("success", t("节点 {{name}} 已删除", { name: firstTag(node) }));
    } catch (error) {
      showToast("error", formatApiErrorMessage(error, t));
      if (error instanceof ApiError && error.status === 404) {
        setDeleteConfirm(null);
        removeNodeLocalState([node.node_hash]);
        if (nodes.length === 1 && page > 0) {
          setPage(page - 1);
        }
        await refreshAfterDelete();
      } else {
        await queryClient.invalidateQueries({ queryKey: ["nodes"] });
      }
    } finally {
      markDeleting(node.node_hash, false);
    }
  };

  const executeBatchDelete = async (targets: NodeSummary[]) => {
    if (batchProgress || targets.length === 0) {
      return;
    }
    setDeleteConfirm(null);

    const abortController = new AbortController();
    batchAbortRef.current = abortController;
    batchStopRef.current = false;
    setBatchProgress({ kind: "delete_nodes", done: 0, total: targets.length, stopping: false });

    const deletedHashes: string[] = [];
    let completed = 0;
    let deletedCount = 0;
    let failedCount = 0;

    await runConcurrentBatch(
      targets,
      SINGLE_NODE_BATCH_CONCURRENCY,
      async (node) => {
        if (batchStopRef.current) {
          return;
        }
        markDeleting(node.node_hash, true);
        try {
          await deleteNode(node.node_hash, abortController.signal);
          deletedHashes.push(node.node_hash);
          deletedCount += 1;
          completed += 1;
          setBatchProgress((prev) => (prev ? { ...prev, done: completed } : null));
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") {
            return;
          }
          if (error instanceof ApiError && error.status === 404) {
            deletedHashes.push(node.node_hash);
            deletedCount += 1;
          } else {
            failedCount += 1;
          }
          completed += 1;
          setBatchProgress((prev) => (prev ? { ...prev, done: completed } : null));
        } finally {
          markDeleting(node.node_hash, false);
        }
      },
      () => batchStopRef.current
    );

    if (deletedHashes.length > 0) {
      removeNodeLocalState(deletedHashes);
      if (deletedHashes.length >= nodes.length && page > 0) {
        setPage(page - 1);
      }
    }

    const stopped = batchStopRef.current;
    batchAbortRef.current = null;
    batchStopRef.current = false;
    setBatchProgress(null);

    await refreshAfterDelete();

    if (stopped) {
      showToast(
        failedCount > 0 ? "error" : "success",
        t("批量删除已停止：已删除 {{deleted}} 个，失败 {{failed}} 个", {
          deleted: deletedCount,
          failed: failedCount,
        })
      );
    } else if (failedCount > 0) {
      showToast(
        "error",
        t("批量删除完成：已删除 {{deleted}} 个，失败 {{failed}} 个", {
          deleted: deletedCount,
          failed: failedCount,
        })
      );
    } else {
      showToast("success", t("已批量删除 {{deleted}} 个节点", { deleted: deletedCount }));
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteConfirm) {
      return;
    }
    if (deleteConfirm.mode === "single") {
      const target = deleteConfirm.nodes[0];
      if (target) {
        await executeSingleDelete(target);
      }
      return;
    }
    await executeBatchDelete([...deleteConfirm.nodes]);
  };

  const appendCreatedPlatformToCache = (created: Platform) => {
    queryClient.setQueryData<Platform[]>(ALL_PLATFORMS_QUERY_KEY, (prev) => {
      if (!prev) {
        return [created];
      }
      if (prev.some((item) => item.id === created.id)) {
        return prev;
      }
      return [...prev, created];
    });
  };

  const handleSingleCreate = async (node: NodeSummary) => {
    if (batchProgress || creatingHashesRef.current.has(node.node_hash)) {
      return;
    }
    if (singleNodeIndex.byNodeHash.has(node.node_hash)) {
      return;
    }

    markCreating(node.node_hash, true);
    setRowCreateErrors((prev) => {
      if (!(node.node_hash in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[node.node_hash];
      return next;
    });

    const usedNames = new Set(singleNodeIndex.usedNames);
    try {
      const created = await createSingleNodePlatformForNode({
        node,
        useRegionPrefix,
        usedNames,
      });
      appendCreatedPlatformToCache(created);
      toggleSelectNode(node.node_hash, false);
      showToast("success", t("专属平台 {{name}} 创建成功", { name: created.name }));
      await queryClient.invalidateQueries({ queryKey: ["platforms"] });
    } catch (error) {
      const message = formatSingleNodeError(error);
      setRowCreateErrors((prev) => ({ ...prev, [node.node_hash]: message }));
      showToast("error", message);
    } finally {
      markCreating(node.node_hash, false);
    }
  };

  const handleBatchCreate = async () => {
    if (batchProgress || selectedCreatableNodes.length === 0) {
      return;
    }
    const targets = [...selectedCreatableNodes];
    const confirmed = window.confirm(
      t("确认为选中的 {{count}} 个节点批量创建单节点专属平台？创建后默认禁用请求失败熔断。", {
        count: targets.length,
      })
    );
    if (!confirmed) {
      return;
    }

    const abortController = new AbortController();
    batchAbortRef.current = abortController;
    batchStopRef.current = false;
    setBatchProgress({ kind: "create_platform", done: 0, total: targets.length, stopping: false });

    const usedNames = new Set(singleNodeIndex.usedNames);
    let completed = 0;
    let succeeded = 0;
    let failed = 0;
    const succeededHashes = new Set<string>();

    await runConcurrentBatch(
      targets,
      SINGLE_NODE_BATCH_CONCURRENCY,
      async (node) => {
        if (batchStopRef.current) {
          return;
        }
        markCreating(node.node_hash, true);
        try {
          const created = await createSingleNodePlatformForNode({
            node,
            useRegionPrefix,
            usedNames,
            signal: abortController.signal,
          });
          appendCreatedPlatformToCache(created);
          succeededHashes.add(node.node_hash);
          setRowCreateErrors((prev) => {
            if (!(node.node_hash in prev)) {
              return prev;
            }
            const next = { ...prev };
            delete next[node.node_hash];
            return next;
          });
          succeeded += 1;
          completed += 1;
          setBatchProgress((prev) => (prev ? { ...prev, done: completed } : null));
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") {
            return;
          }
          const message = formatSingleNodeError(error);
          setRowCreateErrors((prev) => ({ ...prev, [node.node_hash]: message }));
          failed += 1;
          completed += 1;
          setBatchProgress((prev) => (prev ? { ...prev, done: completed } : null));
        } finally {
          markCreating(node.node_hash, false);
        }
      },
      () => batchStopRef.current
    );

    if (succeededHashes.size > 0) {
      setSelectedHashes((prev) => {
        const next = new Set(prev);
        for (const hash of succeededHashes) {
          next.delete(hash);
        }
        return next;
      });
    }

    const stopped = batchStopRef.current;
    batchAbortRef.current = null;
    batchStopRef.current = false;
    setBatchProgress(null);

    await queryClient.invalidateQueries({ queryKey: ["platforms"] });

    if (stopped) {
      showToast(
        failed > 0 ? "error" : "success",
        t("批量创建已停止：成功 {{succeeded}} 个，失败 {{failed}} 个", { succeeded, failed })
      );
    } else if (failed > 0) {
      showToast(
        "error",
        t("批量创建完成：成功 {{succeeded}} 个，失败 {{failed}} 个（可查看行内错误提示）", { succeeded, failed })
      );
    } else {
      showToast("success", t("已批量创建 {{succeeded}} 个专属平台", { succeeded }));
    }
  };

  const handleStopBatch = () => {
    if (!batchProgress || batchStopRef.current) {
      return;
    }
    batchStopRef.current = true;
    batchAbortRef.current?.abort();
    setBatchProgress((prev) => (prev ? { ...prev, stopping: true } : null));
  };

  const applyIPQualityReportToCache = (nodeHash: string, report: NonNullable<NodeSummary["ip_quality"]>) => {
    queryClient.setQueriesData<PageResponse<NodeSummary>>({ queryKey: ["nodes"] }, (prev) => {
      if (!prev || !Array.isArray(prev.items)) {
        return prev;
      }
      let changed = false;
      const nextItems = prev.items.map((item) => {
        const matchHash = item.node_hash === nodeHash;
        const matchIP = Boolean(report.egress_ip) && item.egress_ip === report.egress_ip;
        if (!matchHash && !matchIP) {
          return item;
        }
        changed = true;
        return {
          ...item,
          egress_ip: item.egress_ip || report.egress_ip,
          region: item.region || report.country_code || "",
          ip_quality: report,
        };
      });
      return changed ? { ...prev, items: nextItems } : prev;
    });
    if (selectedHash === nodeHash) {
      queryClient.setQueryData<NodeSummary>(["node", nodeHash], (prev) =>
        prev
          ? {
              ...prev,
              egress_ip: prev.egress_ip || report.egress_ip,
              region: prev.region || report.country_code || "",
              ip_quality: report,
            }
          : prev
      );
    }
  };

  const handleBatchProbeIPQuality = async () => {
    if (batchProgress || selectedProbableNodes.length === 0) {
      return;
    }
    const targets = [...selectedProbableNodes];
    const abortController = new AbortController();
    batchAbortRef.current = abortController;
    batchStopRef.current = false;
    setBatchProgress({ kind: "probe_ip_quality", done: 0, total: targets.length, stopping: false });

    let completed = 0;
    let succeeded = 0;
    let cachedCount = 0;
    let failed = 0;

    await runConcurrentBatch(
      targets,
      IP_QUALITY_BATCH_CONCURRENCY,
      async (node) => {
        if (batchStopRef.current) {
          return;
        }
        markProbePending(node.node_hash, "ip_quality");
        try {
          const result = await probeIPQuality(node.node_hash, {
            force: forceQualityRetest,
            signal: abortController.signal,
          });
          applyIPQualityReportToCache(node.node_hash, result.report);
          succeeded += 1;
          if (result.cached) {
            cachedCount += 1;
          }
          completed += 1;
          setBatchProgress((prev) => (prev ? { ...prev, done: completed } : null));
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") {
            return;
          }
          failed += 1;
          completed += 1;
          setBatchProgress((prev) => (prev ? { ...prev, done: completed } : null));
        } finally {
          clearProbePending(node.node_hash, "ip_quality");
        }
      },
      () => batchStopRef.current
    );

    const stopped = batchStopRef.current;
    batchAbortRef.current = null;
    batchStopRef.current = false;
    setBatchProgress(null);

    await refreshNodes();

    if (stopped) {
      showToast(
        failed > 0 ? "error" : "success",
        t("批量 IP 质量检测已停止：成功 {{succeeded}}（缓存 {{cached}}），失败 {{failed}}", {
          succeeded,
          cached: cachedCount,
          failed,
        })
      );
    } else if (failed > 0) {
      showToast(
        "error",
        t("批量 IP 质量检测完成：成功 {{succeeded}}（缓存 {{cached}}），失败 {{failed}}", {
          succeeded,
          cached: cachedCount,
          failed,
        })
      );
    } else {
      showToast(
        "success",
        t("批量 IP 质量检测完成：共 {{succeeded}} 个（缓存命中 {{cached}} 个）", {
          succeeded,
          cached: cachedCount,
        })
      );
    }
  };

  const probeEgressMutation = useMutation({
    mutationFn: async (hash: string) => probeEgress(hash),
    onSuccess: async (result) => {
      await refreshNodes();
      showToast(
        "success",
        t("出口探测完成：出口 IP={{ip}}，区域={{region}}，延迟={{latency}}", {
          ip: result.egress_ip || "-",
          region: result.region || "-",
          latency: formatLatency(result.latency_ewma_ms),
        })
      );
    },
    onError: async (error) => {
      await refreshNodes();
      showToast("error", formatApiErrorMessage(error, t));
    },
  });

  const probeLatencyMutation = useMutation({
    mutationFn: async (hash: string) => probeLatency(hash),
    onSuccess: async (result) => {
      await refreshNodes();
      showToast("success", t("延迟探测完成：延迟={{latency}}", { latency: formatLatency(result.latency_ewma_ms) }));
    },
    onError: async (error) => {
      await refreshNodes();
      showToast("error", formatApiErrorMessage(error, t));
    },
  });

  const probeIPQualityMutation = useMutation({
    mutationFn: async ({ hash, force }: { hash: string; force: boolean }) => probeIPQuality(hash, { force }),
    onSuccess: async (result) => {
      applyIPQualityReportToCache(result.node_hash, result.report);
      await refreshNodes();
      const scoreText = formatRiskScore(result.report);
      const summary = {
        score: scoreText,
        level: riskLevelLabel(result.report.risk_level, t),
        type: ipTypeLabel(result.report.ip_type, t),
        native: nativeTypeLabel(result.report.native_type, t),
      };
      showToast(
        "success",
        result.cached
          ? t("IP 质量检测（命中缓存）：{{score}} 分（{{level}}）· {{type}} · {{native}}", summary)
          : t("IP 质量检测完成：{{score}} 分（{{level}}）· {{type}} · {{native}}", summary)
      );
    },
    onError: async (error) => {
      await refreshNodes();
      showToast("error", formatApiErrorMessage(error, t));
    },
  });

  const markProbePending = (hash: string, action: ProbeAction): boolean => {
    if (action === "egress") {
      if (pendingEgressHashesRef.current.has(hash)) {
        return false;
      }
      const next = new Set(pendingEgressHashesRef.current);
      next.add(hash);
      pendingEgressHashesRef.current = next;
      setPendingEgressHashes(next);
      return true;
    }

    if (action === "ip_quality") {
      if (pendingQualityHashesRef.current.has(hash)) {
        return false;
      }
      const next = new Set(pendingQualityHashesRef.current);
      next.add(hash);
      pendingQualityHashesRef.current = next;
      setPendingQualityHashes(next);
      return true;
    }

    if (pendingLatencyHashesRef.current.has(hash)) {
      return false;
    }
    const next = new Set(pendingLatencyHashesRef.current);
    next.add(hash);
    pendingLatencyHashesRef.current = next;
    setPendingLatencyHashes(next);
    return true;
  };

  const clearProbePending = (hash: string, action: ProbeAction) => {
    if (action === "egress") {
      if (!pendingEgressHashesRef.current.has(hash)) {
        return;
      }
      const next = new Set(pendingEgressHashesRef.current);
      next.delete(hash);
      pendingEgressHashesRef.current = next;
      setPendingEgressHashes(next);
      return;
    }

    if (action === "ip_quality") {
      if (!pendingQualityHashesRef.current.has(hash)) {
        return;
      }
      const next = new Set(pendingQualityHashesRef.current);
      next.delete(hash);
      pendingQualityHashesRef.current = next;
      setPendingQualityHashes(next);
      return;
    }

    if (!pendingLatencyHashesRef.current.has(hash)) {
      return;
    }
    const next = new Set(pendingLatencyHashesRef.current);
    next.delete(hash);
    pendingLatencyHashesRef.current = next;
    setPendingLatencyHashes(next);
  };

  const isProbePending = (hash: string, action: ProbeAction): boolean => {
    if (action === "egress") return pendingEgressHashes.has(hash);
    if (action === "ip_quality") return pendingQualityHashes.has(hash);
    return pendingLatencyHashes.has(hash);
  };

  const runProbeEgress = async (hash: string) => {
    if (!markProbePending(hash, "egress")) {
      return;
    }
    try {
      await probeEgressMutation.mutateAsync(hash);
    } catch {
      // Mutation callbacks already surface the failure to the user.
    } finally {
      clearProbePending(hash, "egress");
    }
  };

  const runProbeLatency = async (hash: string) => {
    if (!markProbePending(hash, "latency")) {
      return;
    }
    try {
      await probeLatencyMutation.mutateAsync(hash);
    } catch {
      // Mutation callbacks already surface the failure to the user.
    } finally {
      clearProbePending(hash, "latency");
    }
  };

  const runProbeIPQuality = async (hash: string, force = false) => {
    if (!markProbePending(hash, "ip_quality")) {
      return;
    }
    try {
      await probeIPQualityMutation.mutateAsync({ hash, force });
    } catch {
      // Mutation callbacks already surface the failure to the user.
    } finally {
      clearProbePending(hash, "ip_quality");
    }
  };

  const handleFilterChange = (key: keyof NodeFilterDraft, value: string) => {
    setDraftFilters((prev) => {
      const next = { ...prev, [key]: value };
      setActiveFilters(draftToActiveFilters(next));
      setSelectedNodeHash("");
      setSelectedHashes(new Set());
      setDrawerOpen(false);
      setPage(0);
      return next;
    });
  };

  const resetFilters = () => {
    setDraftFilters(defaultFilterDraft);
    setActiveFilters(draftToActiveFilters(defaultFilterDraft));
    setSelectedNodeHash("");
    setSelectedHashes(new Set());
    setDrawerOpen(false);
    setPage(0);
  };

  const changeSort = (target: NodeSortBy) => {
    if (sortBy === target) {
      setSortOrder((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(target);
      setSortOrder("asc");
    }
    setSelectedHashes(new Set());
    setPage(0);
  };

  const setPlatformTokenVisible = (platformId: string, visible: boolean) => {
    setRevealedPlatformIds((prev) => {
      const has = prev.has(platformId);
      if (visible === has) {
        return prev;
      }
      const next = new Set(prev);
      if (visible) {
        next.add(platformId);
      } else {
        next.delete(platformId);
      }
      return next;
    });
  };

  const changePageSize = (next: number) => {
    savePageSize("nodes", next);
    setPageSize(next);
    setSelectedHashes(new Set());
    setPage(0);
  };

  const deleteConfirmTarget = deleteConfirm?.mode === "single" ? (deleteConfirm.nodes[0] ?? null) : null;
  const isSingleConfirmDeleting = Boolean(
    deleteConfirmTarget && deletingHashes.has(deleteConfirmTarget.node_hash)
  );
  const deleteConfirmDetails = useMemo(() => {
    if (!deleteConfirm) {
      return {
        multiSubNodeCount: 0,
        singleNodeSubCount: 0,
        boundPlatformNames: [] as string[],
        boundPlatformCount: 0,
      };
    }
    let multiSubNodeCount = 0;
    let singleNodeSubCount = 0;
    const boundPlatformsById = new Map<string, string>();
    for (const node of deleteConfirm.nodes) {
      const subCount = new Set(node.tags.map((tag) => tag.subscription_id)).size;
      if (deleteConfirm.mode === "single") {
        singleNodeSubCount = subCount;
      }
      if (subCount > 1) {
        multiSubNodeCount += 1;
      }
      for (const plat of singleNodeIndex.byNodeHash.get(node.node_hash) ?? []) {
        if (!boundPlatformsById.has(plat.id)) {
          boundPlatformsById.set(plat.id, plat.name);
        }
      }
    }
    const allNames = Array.from(boundPlatformsById.values());
    return {
      multiSubNodeCount,
      singleNodeSubCount,
      boundPlatformNames: allNames.slice(0, 3),
      boundPlatformCount: allNames.length,
    };
  }, [deleteConfirm, singleNodeIndex]);
  const boundPlatformNameSeparator = locale === "en-US" ? ", " : "、";
  const formattedBoundPlatformNames =
    deleteConfirmDetails.boundPlatformCount > 3
      ? `${deleteConfirmDetails.boundPlatformNames.join(boundPlatformNameSeparator)}${locale === "en-US" ? ", ..." : " 等"}`
      : deleteConfirmDetails.boundPlatformNames.join(boundPlatformNameSeparator);

  const tableMeta: NodesTableMeta = {
    t,
    headerCheckboxRef,
    allSelectableSelected,
    hasBatchProgress: Boolean(batchProgress),
    selectableCount: nodes.length,
    sortBy,
    sortOrder,
    singleNodeIndex,
    selectedHashes,
    creatingHashes,
    rowCreateErrors,
    copiedPlatformId,
    revealedPlatformIds,
    isProbePending,
    isDeletingNode,
    changeSort,
    toggleSelectAllOnPage,
    toggleSelectNode,
    handleCopyPlatformProxy,
    handleSingleCreate,
    setPlatformTokenVisible,
    runProbeEgress,
    runProbeLatency,
    runProbeIPQuality,
    requestDeleteNode,
  };

  const getHeaderAriaSort = (columnId: string): "ascending" | "descending" | undefined => {
    if (columnId !== sortBy) {
      return undefined;
    }
    return sortOrder === "asc" ? "ascending" : "descending";
  };

  return (
    <section className="nodes-page">
      <header className="module-header">
        <div>
          <h2>{t("节点池")}</h2>
          <p className="module-description">{t("快速定位异常节点并进行探测处理。")}</p>
        </div>
        {orphanedCount > 0 ? (
          <Link to="/platforms?filter=orphaned" className="single-node-orphan-banner">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{t("发现 {{count}} 个失效专属平台 · 去清理", { count: orphanedCount })}</span>
            <ArrowRight size={14} aria-hidden="true" />
          </Link>
        ) : null}
      </header>

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />

      <Card className="filter-card platform-list-card platform-directory-card">
        <div className="list-card-header list-card-header-responsive nodes-filter-header">
          <div>
            <h3>{t("节点列表")}</h3>
            <p>{t("共 {{total}} 个节点，{{healthy}} 个健康 IP", { total: nodesPage.total, healthy: nodesPage.unique_healthy_egress_ips })}</p>
          </div>

          <div className="nodes-inline-filters">
            <div className="nodes-filter-item">
              <label htmlFor="node-tag-keyword" className="inline-filter-label">
                {t("节点名")}
              </label>
              <Input
                id="node-tag-keyword"
                value={draftFilters.tag_keyword}
                onChange={(event) => handleFilterChange("tag_keyword", event.target.value)}
                placeholder={t("模糊搜索")}
                className="inline-filter-control"
              />
            </div>

            <div className="nodes-filter-item">
              <label htmlFor="node-platform-id" className="inline-filter-label">
                {t("被此平台路由")}
              </label>
              <SearchableSelect
                id="node-platform-id"
                value={draftFilters.platform_id}
                options={platformFilterOptions}
                onChange={(nextValue) => handleFilterChange("platform_id", nextValue)}
                searchPlaceholder={t("搜索平台名或节点标签...")}
                className="inline-filter-control"
              />
            </div>

            <div className="nodes-filter-item">
              <label htmlFor="node-subscription-id" className="inline-filter-label">
                {t("来自此订阅")}
              </label>
              <SearchableSelect
                id="node-subscription-id"
                value={draftFilters.subscription_id}
                options={subscriptionFilterOptions}
                onChange={(nextValue) => handleFilterChange("subscription_id", nextValue)}
                searchPlaceholder={t("搜索订阅...")}
                className="inline-filter-control"
              />
            </div>

            <div className="nodes-filter-item">
              <label htmlFor="node-region" className="inline-filter-label">
                {t("区域")}
              </label>
              <SearchableSelect
                id="node-region"
                value={draftFilters.region}
                options={regionFilterOptions}
                onChange={(nextValue) => handleFilterChange("region", nextValue)}
                searchPlaceholder={t("搜索区域或代码...")}
                className="inline-filter-control"
              />
            </div>

            <div className="nodes-filter-item">
              <label htmlFor="node-egress-ip" className="inline-filter-label">
                {t("出口 IP")}
              </label>
              <Input
                id="node-egress-ip"
                value={draftFilters.egress_ip}
                onChange={(event) => handleFilterChange("egress_ip", event.target.value)}
                placeholder="IP / CIDR"
                className="inline-filter-control"
              />
            </div>

            <div className="nodes-filter-item">
              <label htmlFor="node-status" className="inline-filter-label">
                {t("状态")}
              </label>
              <Select
                id="node-status"
                value={draftFilters.status}
                onChange={(event) => handleFilterChange("status", event.target.value)}
                className="inline-filter-control"
              >
                <option value="all">{t("全部")}</option>
                <option value="healthy">{t("健康")}</option>
                <option value="circuit_open">{t("熔断 / 待测")}</option>
                <option value="error">{t("错误")}</option>
                <option value="disabled">{t("禁用")}</option>
              </Select>
            </div>

            <div className="nodes-filter-item">
              <label htmlFor="node-ip-risk" className="inline-filter-label">
                {t("IP 风险")}
              </label>
              <Select
                id="node-ip-risk"
                value={draftFilters.ip_risk}
                onChange={(event) => handleFilterChange("ip_risk", event.target.value)}
                className="inline-filter-control"
              >
                <option value="">{t("全部")}</option>
                <option value="unprobed">{t("未检测")}</option>
                <option value="very_low">{t("极低风险")}</option>
                <option value="low">{t("低风险")}</option>
                <option value="medium">{t("中风险")}</option>
                <option value="high">{t("高风险")}</option>
                <option value="very_high">{t("极高风险")}</option>
              </Select>
            </div>

            <div className="nodes-filter-item">
              <label htmlFor="node-ip-type" className="inline-filter-label">
                {t("IP 类型")}
              </label>
              <Select
                id="node-ip-type"
                value={draftFilters.ip_type}
                onChange={(event) => handleFilterChange("ip_type", event.target.value)}
                className="inline-filter-control"
              >
                <option value="">{t("全部")}</option>
                <option value="residential">{t("住宅")}</option>
                <option value="datacenter">{t("机房")}</option>
                <option value="mobile">{t("移动")}</option>
                <option value="business">{t("商业")}</option>
              </Select>
            </div>

            <div className="nodes-filter-item">
              <label htmlFor="node-ip-native" className="inline-filter-label">
                {t("原生属性")}
              </label>
              <Select
                id="node-ip-native"
                value={draftFilters.ip_native_type}
                onChange={(event) => handleFilterChange("ip_native_type", event.target.value)}
                className="inline-filter-control"
              >
                <option value="">{t("全部")}</option>
                <option value="native">{t("原生")}</option>
                <option value="broadcast">{t("广播")}</option>
              </Select>
            </div>

            <div className="inline-filter-actions">
              <Button size="sm" variant="secondary" onClick={refreshNodes} disabled={nodesQuery.isFetching} className="inline-filter-action-btn">
                <RefreshCw size={16} className={nodesQuery.isFetching ? "spin" : undefined} />
                {t("刷新")}
              </Button>
              <Button size="sm" variant="secondary" onClick={resetFilters} className="inline-filter-action-btn">
                <Eraser size={16} />
                {t("重置")}
              </Button>
            </div>
          </div>
        </div>
      </Card>

      <Card className="nodes-table-card platform-cards-container subscriptions-table-card">
        <div className="single-node-toolbar" role="toolbar" aria-label={t("节点批量操作栏")}>
          <div className="single-node-toolbar-group">
            <span className="single-node-selection-meta" role="status">
              {batchProgress
                ? batchProgress.stopping
                  ? t("正在停止… 已完成 {{done}} / {{total}}", {
                      done: batchProgress.done,
                      total: batchProgress.total,
                    })
                  : batchProgress.kind === "probe_ip_quality"
                    ? t("正在检测 IP 质量 {{done}} / {{total}}…", {
                        done: batchProgress.done,
                        total: batchProgress.total,
                      })
                    : batchProgress.kind === "delete_nodes"
                      ? t("正在删除 {{done}} / {{total}}…", {
                          done: batchProgress.done,
                          total: batchProgress.total,
                        })
                      : t("正在创建 {{done}} / {{total}}…", {
                          done: batchProgress.done,
                          total: batchProgress.total,
                        })
                : t("已选 {{selected}} / 当前页 {{total}} 个", {
                    selected: selectedNodesOnPage.length,
                    total: nodes.length,
                  })}
            </span>
            <Button
              size="sm"
              variant="secondary"
              disabled={Boolean(batchProgress) || selectedProbableNodes.length === 0}
              onClick={() => void handleBatchProbeIPQuality()}
            >
              <ShieldCheck size={14} aria-hidden="true" />
              {t("批量检测 IP 质量")}
              {selectedProbableNodes.length > 0 ? ` (${selectedProbableNodes.length})` : ""}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={Boolean(batchProgress) || selectedCreatableNodes.length === 0}
              onClick={() => void handleBatchCreate()}
            >
              <Plus size={14} aria-hidden="true" />
              {t("批量创建专属平台")}
              {selectedCreatableNodes.length > 0 ? ` (${selectedCreatableNodes.length})` : ""}
            </Button>
            <Button
              size="sm"
              variant="danger"
              disabled={Boolean(batchProgress) || selectedNodesOnPage.length === 0}
              onClick={requestBatchDelete}
            >
              <Trash2 size={14} aria-hidden="true" />
              {t("批量删除")}
              {selectedNodesOnPage.length > 0 ? ` (${selectedNodesOnPage.length})` : ""}
            </Button>
            {selectedNodesOnPage.length > 0 && !batchProgress ? (
              <Button size="sm" variant="ghost" onClick={clearSelectedNodes}>
                {t("清空选择")}
              </Button>
            ) : null}
            {batchProgress ? (
              <Button
                size="sm"
                variant={batchProgress.kind === "delete_nodes" ? "secondary" : "danger"}
                disabled={batchProgress.stopping}
                onClick={handleStopBatch}
              >
                <Square size={12} aria-hidden="true" />
                {t("停止")}
              </Button>
            ) : null}
          </div>

          <div className="single-node-toolbar-group single-node-toolbar-prefs">
            <label
              className="single-node-pref-toggle"
              htmlFor="ip-quality-force-retest"
              title={t("开启后批量检测将跳过 24 小时缓存强制重新探测")}
            >
              <span>{t("强制重测")}</span>
              <Switch
                id="ip-quality-force-retest"
                checked={forceQualityRetest}
                disabled={Boolean(batchProgress)}
                onChange={(event) => setForceQualityRetest(event.target.checked)}
              />
            </label>
            <label className="single-node-pref-toggle" htmlFor="single-node-region-prefix">
              <span>{t("名称加地区前缀")}</span>
              <Switch
                id="single-node-region-prefix"
                checked={useRegionPrefix}
                disabled={Boolean(batchProgress)}
                onChange={(event) => handleToggleRegionPrefix(event.target.checked)}
              />
            </label>
            <div className="single-node-pref-select">
              <label htmlFor="single-node-copy-format">{t("复制格式")}</label>
              <Select
                id="single-node-copy-format"
                value={copyFormat}
                onChange={(event) => handleCopyFormatChange(event.target.value as ProxyCopyFormat)}
              >
                <option value="http">{t("HTTP 正向代理")}</option>
                <option value="socks5">{t("SOCKS5 代理")}</option>
                <option value="name">{t("仅平台名")}</option>
              </Select>
            </div>
          </div>
        </div>

        {nodesQuery.isLoading ? <p className="muted">{t("正在加载节点数据...")}</p> : null}

        {nodesQuery.isError ? (
          <div className="callout callout-error">
            <AlertTriangle size={14} />
            <span>{formatApiErrorMessage(nodesQuery.error, t)}</span>
          </div>
        ) : null}

        {!nodesQuery.isLoading && !nodes.length ? (
          <div className="empty-box">
            <Sparkles size={16} />
            <p>{t("没有匹配的节点")}</p>
          </div>
        ) : null}

        {nodes.length ? (
          <DataTable
            data={nodes}
            columns={NODE_COLUMNS}
            meta={tableMeta}
            onRowClick={(node) => openDrawer(node.node_hash)}
            getRowId={(node) => node.node_hash}
            getHeaderAriaSort={getHeaderAriaSort}
          />
        ) : null}

        <OffsetPagination
          page={page}
          totalPages={totalPages}
          totalItems={nodesPage.total}
          pageSize={pageSize}
          pageSizeOptions={PAGE_SIZE_OPTIONS}
          onPageChange={(nextPage) => {
            setSelectedHashes(new Set());
            setPage(nextPage);
          }}
          onPageSizeChange={changePageSize}
        />
      </Card>

      <Drawer
        open={Boolean(drawerVisible && detailNode)}
        onClose={() => setDrawerOpen(false)}
        ariaLabel={detailNode ? t("节点详情 {{name}}", { name: firstTag(detailNode) }) : undefined}
      >
        {detailNode ? (
          <>
            <div className="drawer-header">
              <div>
                <h3 title={firstTag(detailNode)}>{firstTag(detailNode)}</h3>
                <p title={detailNode.node_hash}>{detailNode.node_hash}</p>
              </div>
              <div className="drawer-header-actions">
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={t("关闭详情面板")}
                  onClick={() => setDrawerOpen(false)}
                >
                  <X size={16} />
                </Button>
              </div>
            </div>

            <div className="platform-drawer-layout">
              <section className="platform-drawer-section">
                <div className="platform-drawer-section-head">
                  <h4>{t("节点状态")}</h4>
                  <p>{t("节点的网络出口、探测状态以及失败历史。")}</p>
                </div>

                <div className="stats-grid">
                  <div>
                    <span>{t("创建时间")}</span>
                    <p>{formatDateTime(detailNode.created_at)}</p>
                  </div>
                  <div>
                    <span>{t("连续失败")}</span>
                    <p>{!detailNode.has_outbound ? "-" : detailNode.failure_count}</p>
                  </div>
                  <div>
                    <span>{t("状态")}</span>
                    <div>
                      {(() => {
                        const status = getNodeDisplayStatus(detailNode);
                        return (
                          <div style={{ display: "flex", alignItems: "baseline", gap: "4px", flexWrap: "wrap" }}>
                            {status === "error" ? (
                              <Badge variant="danger">{t("错误")}</Badge>
                            ) : status === "disabled" ? (
                              <Badge variant="neutral">{t("禁用")}</Badge>
                            ) : status === "pending_test" ? (
                              <Badge variant="muted">{t("待测")}</Badge>
                            ) : status === "circuit_open" ? (
                              <Badge variant="warning">{t("熔断")}</Badge>
                            ) : (
                              <Badge variant="success">{t("健康")}</Badge>
                            )}
                            {(status === "circuit_open" || status === "pending_test") && detailNode.circuit_open_since ? (
                              <span
                                style={{
                                  fontSize: "11px",
                                  color: "var(--text-muted)",
                                  fontWeight: "normal",
                                }}
                              >
                                ({formatRelativeTime(detailNode.circuit_open_since)})
                              </span>
                            ) : null}
                          </div>
                        );
                      })()}
                    </div>
                  </div>
                  <div>
                    <span>{t("出口 / 区域")}</span>
                    <p>
                      {detailNode.egress_ip || "-"} / {regionToFlag(detailNode.region)}
                    </p>
                  </div>
                  <div>
                    <span>{t("参考延迟")}</span>
                    {(() => {
                      const latencyMs = displayableReferenceLatencyMs(detailNode);
                      if (latencyMs === null) {
                        return <p>-</p>;
                      }
                      return <p style={{ color: referenceLatencyColor(latencyMs) }}>{formatLatency(latencyMs)}</p>;
                    })()}
                  </div>
                  <div>
                    <span>{t("上次探测")}</span>
                    <p>{formatDateTime(detailNode.last_latency_probe_attempt || "")}</p>
                  </div>
                </div>

                {detailNode.last_error ? (
                  <div className="callout callout-error">{t("最近错误：{{message}}", { message: detailNode.last_error })}</div>
                ) : null}
              </section>

              <section className="platform-drawer-section">
                <div className="platform-drawer-section-head ip-quality-drawer-head">
                  <div>
                    <h4>{t("IP 质量评估")}</h4>
                    <p>
                      {detailNode.ip_quality?.probed_at
                        ? t("上次检测：{{time}}（{{relative}}）", {
                            time: formatDateTime(detailNode.ip_quality.probed_at),
                            relative: formatRelativeTime(detailNode.ip_quality.probed_at),
                          })
                        : t("通过多源公开情报接口评估出口 IP 风险与网络属性（按出口 IP 缓存 24 小时）。")}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void runProbeIPQuality(detailNode.node_hash, Boolean(detailNode.ip_quality))}
                    disabled={isProbePending(detailNode.node_hash, "ip_quality") || !detailNode.has_outbound}
                  >
                    <ShieldCheck size={14} aria-hidden="true" />
                    {isProbePending(detailNode.node_hash, "ip_quality")
                      ? t("检测中...")
                      : detailNode.ip_quality
                        ? t("重新检测")
                        : t("立即检测")}
                  </Button>
                </div>

                {detailNode.ip_quality ? (
                  (() => {
                    const q = detailNode.ip_quality;
                    const flagDisplays = collectRiskFlagDisplays(q.flags, t);
                    const locationParts = [
                      q.country_code ? regionToFlag(q.country_code) : "",
                      q.city || "",
                    ].filter(Boolean);
                    const asnOrg = [q.asn ? `AS${q.asn}` : "", q.isp || q.org || ""].filter(Boolean).join(" · ");
                    return (
                      <div className="ip-quality-drawer-body">
                        <div className="stats-grid">
                          <div>
                            <span>{t("综合风险分")}</span>
                            <div className="ip-quality-drawer-metric">
                              <Badge variant={riskBadgeVariant(q.risk_level)}>
                                {formatRiskScore(q) === "-"
                                  ? riskLevelLabel(q.risk_level, t)
                                  : `${formatRiskScore(q)} ${t("分")} · ${riskLevelLabel(q.risk_level, t)}`}
                              </Badge>
                              {q.risk_score_estimated ? (
                                <small className="ip-quality-estimated-note">{t("启发式估算")}</small>
                              ) : null}
                            </div>
                          </div>
                          <div>
                            <span>{t("IP 类型")}</span>
                            <div className="ip-quality-drawer-metric">
                              <Badge variant={ipTypeBadgeVariant(q.ip_type)}>
                                {ipTypeLabel(q.ip_type, t)}
                              </Badge>
                            </div>
                          </div>
                          <div>
                            <span>{t("原生属性")}</span>
                            <div className="ip-quality-drawer-metric">
                              <Badge variant={nativeTypeBadgeVariant(q.native_type)}>
                                {nativeTypeLabel(q.native_type, t)}
                              </Badge>
                              {q.registered_country && q.country_code && q.registered_country !== q.country_code ? (
                                <small className="ip-quality-estimated-note">
                                  {`${q.registered_country.toUpperCase()} → ${q.country_code.toUpperCase()}`}
                                </small>
                              ) : null}
                            </div>
                          </div>
                          <div>
                            <span>{t("观测出口 IP")}</span>
                            <p>{q.egress_ip || "-"}</p>
                          </div>
                          <div className="stats-grid-item-wide">
                            <span>{t("ASN / 运营商")}</span>
                            <p title={asnOrg || "-"}>{asnOrg || "-"}</p>
                          </div>
                          <div className="stats-grid-item-wide">
                            <span>{t("地理归属")}</span>
                            <p title={locationParts.join(" · ") || "-"}>{locationParts.join(" · ") || "-"}</p>
                          </div>
                        </div>

                        <div className="ip-quality-subblock">
                          <h5>{t("风险标记")}</h5>
                          {flagDisplays.length > 0 ? (
                            <div className="ip-quality-flags-list">
                              {flagDisplays.map((flag) => (
                                <Badge key={flag.key} variant={flag.variant}>
                                  {flag.label}: {flag.value ? t("是") : t("否")}
                                </Badge>
                              ))}
                            </div>
                          ) : (
                            <p className="muted">{t("无风险标记信息")}</p>
                          )}
                        </div>

                        <div className="ip-quality-subblock">
                          <h5>{t("多源探测明细")}</h5>
                          {q.sources.length > 0 ? (
                            <div className="ip-quality-sources-list">
                              {q.sources.map((src) => (
                                <div key={src.source} className="ip-quality-source-card">
                                  <div className="ip-quality-source-head">
                                    <strong>{src.label || src.source}</strong>
                                    <div className="ip-quality-source-meta">
                                      {typeof src.latency_ms === "number" && src.latency_ms > 0 ? (
                                        <span className="ip-quality-source-latency">{`${src.latency_ms} ms`}</span>
                                      ) : null}
                                      <Badge variant={src.ok ? "success" : "danger"}>
                                        {src.ok ? t("成功") : t("失败")}
                                      </Badge>
                                    </div>
                                  </div>
                                  {src.ok ? (
                                    <div className="ip-quality-source-details">
                                      {typeof src.risk_score === "number" ? (
                                        <span>
                                          {t("风险分")}：{src.risk_score}
                                          {src.risk_score_detail ? ` (${src.risk_score_detail})` : ""}
                                        </span>
                                      ) : null}
                                      {src.ip_type && src.ip_type !== "unknown" ? (
                                        <span>
                                          {t("IP 类型")}：{ipTypeLabel(src.ip_type, t)}
                                        </span>
                                      ) : null}
                                      {src.native_type && src.native_type !== "unknown" ? (
                                        <span>
                                          {t("原生属性")}：{nativeTypeLabel(src.native_type, t)}
                                        </span>
                                      ) : null}
                                      {src.asn ? <span>{`AS${src.asn}`}</span> : null}
                                      {src.isp || src.org ? <span>{src.isp || src.org}</span> : null}
                                    </div>
                                  ) : (
                                    <p className="ip-quality-source-error">{src.error || t("探测失败")}</p>
                                  )}
                                </div>
                              ))}
                            </div>
                          ) : (
                            <p className="muted">{t("无来源明细")}</p>
                          )}
                        </div>
                      </div>
                    );
                  })()
                ) : (
                  <p className="muted">{t("尚未检测该节点的出口 IP 质量，点击右上角按钮立即探测。")}</p>
                )}
              </section>

              <section className="platform-drawer-section">
                <div className="platform-drawer-section-head">
                  <h4>{t("节点别名")}</h4>
                </div>
                {!detailNode.tags.length ? (
                  <p className="muted">{t("无节点名信息")}</p>
                ) : (
                  <div className="tag-list">
                    {detailNode.tags.map((tag) => (
                      <div key={`${tag.subscription_id}:${tag.tag}`} className="tag-item">
                        <p>{tag.tag}</p>
                        <span>{tag.subscription_name}</span>
                        <code>{tag.subscription_id}</code>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="platform-drawer-section platform-ops-section">
                <div className="platform-drawer-section-head">
                  <h4>{t("运维操作")}</h4>
                </div>
                <div className="platform-ops-list">
                  {(() => {
                    const bound = singleNodeIndex.byNodeHash.get(detailNode.node_hash)?.[0] ?? null;
                    return (
                      <div className="platform-op-item platform-op-item-single-node">
                        <div className="platform-op-copy">
                          <h5>{t("单节点专属平台")}</h5>
                          <p className="platform-op-hint">
                            {bound
                              ? t("已映射专属平台：{{name}}", { name: bound.name })
                              : t("创建一个只固定映射到当前节点的专属平台（默认禁用请求失败熔断）。")}
                          </p>
                          {bound ? (
                            <PlatformTokenDisplay
                              key={bound.id}
                              token={bound.proxy_token}
                              variant="default"
                              label={t("专属 Token")}
                              platformName={bound.name}
                              className="single-node-drawer-token"
                            />
                          ) : null}
                        </div>
                        {bound ? (
                          <div className="single-node-drawer-actions">
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => void handleCopyPlatformProxy(bound)}
                            >
                              {copiedPlatformId === bound.id ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                              {copiedPlatformId === bound.id ? t("已复制") : t("复制代理")}
                            </Button>
                            <Link to={`/platforms/${bound.id}`} className="btn btn-secondary btn-sm">
                              {t("查看平台")}
                            </Link>
                          </div>
                        ) : (
                          <Button
                            variant="secondary"
                            onClick={() => void handleSingleCreate(detailNode)}
                            disabled={
                              Boolean(batchProgress) ||
                              creatingHashes.has(detailNode.node_hash) ||
                              collectCandidateTags(detailNode).length === 0
                            }
                          >
                            {creatingHashes.has(detailNode.node_hash) ? t("创建中...") : t("创建专属平台")}
                          </Button>
                        )}
                      </div>
                    );
                  })()}
                  <div className="platform-op-item">
                    <div className="platform-op-copy">
                      <h5>{t("IP 质量探测")}</h5>
                      <p className="platform-op-hint">{t("聚合多源公开接口检测出口 IP 风险分、住宅/机房及原生/广播属性。")}</p>
                    </div>
                    <Button
                      variant="secondary"
                      onClick={() => void runProbeIPQuality(detailNode.node_hash, Boolean(detailNode.ip_quality))}
                      disabled={isProbePending(detailNode.node_hash, "ip_quality") || !detailNode.has_outbound}
                    >
                      {isProbePending(detailNode.node_hash, "ip_quality")
                        ? t("检测中...")
                        : detailNode.ip_quality
                          ? t("重新检测 IP 质量")
                          : t("触发 IP 质量探测")}
                    </Button>
                  </div>
                  <div className="platform-op-item">
                    <div className="platform-op-copy">
                      <h5>{t("出口探测")}</h5>
                      <p className="platform-op-hint">{t("检查节点当前出口 IP。")}</p>
                    </div>
                    <Button
                      variant="secondary"
                      onClick={() => void runProbeEgress(detailNode.node_hash)}
                      disabled={isProbePending(detailNode.node_hash, "egress")}
                    >
                      {isProbePending(detailNode.node_hash, "egress") ? t("探测中...") : t("触发出口探测")}
                    </Button>
                  </div>
                  <div className="platform-op-item">
                    <div className="platform-op-copy">
                      <h5>{t("延迟探测")}</h5>
                      <p className="platform-op-hint">{t("检测节点网络延迟。")}</p>
                    </div>
                    <Button
                      variant="secondary"
                      onClick={() => void runProbeLatency(detailNode.node_hash)}
                      disabled={isProbePending(detailNode.node_hash, "latency")}
                    >
                      {isProbePending(detailNode.node_hash, "latency") ? t("探测中...") : t("触发延迟探测")}
                    </Button>
                  </div>
                  <div className="platform-op-item">
                    <div className="platform-op-copy">
                      <h5>{t("删除节点")}</h5>
                      <p className="platform-op-hint">{t("从节点池中移除该节点并在所属订阅中标记为已驱逐，后续订阅刷新不会重新加入，操作不可撤销。")}</p>
                    </div>
                    <Button
                      variant="danger"
                      onClick={() => requestDeleteNode(detailNode)}
                      disabled={Boolean(batchProgress) || isDeletingNode(detailNode.node_hash)}
                    >
                      {isDeletingNode(detailNode.node_hash) ? t("删除中...") : t("删除节点")}
                    </Button>
                  </div>
                </div>
              </section>
            </div>
          </>
        ) : null}
      </Drawer>

      <Modal
        open={Boolean(deleteConfirm)}
        onClose={() => {
          if (!isSingleConfirmDeleting) {
            setDeleteConfirm(null);
          }
        }}
        dismissable={!isSingleConfirmDeleting}
        ariaLabelledBy={deleteConfirmTitleId}
        panelClassName="nodes-delete-confirm-modal"
      >
        {deleteConfirm ? (
          <>
            <div className="modal-header">
              <h3 id={deleteConfirmTitleId}>
                {deleteConfirm.mode === "single" ? t("确认删除节点") : t("确认批量删除节点")}
              </h3>
              <Button
                variant="ghost"
                size="sm"
                aria-label={t("关闭")}
                disabled={isSingleConfirmDeleting}
                onClick={() => setDeleteConfirm(null)}
              >
                <X size={16} aria-hidden="true" />
              </Button>
            </div>
            <div className="modal-body nodes-delete-confirm-body">
              <p>
                {deleteConfirm.mode === "single" && deleteConfirmTarget
                  ? t("确认删除节点 {{name}}？该节点将从节点池中移除，并在所属订阅中标记为已驱逐，后续订阅刷新不会重新加入。此操作不可撤销。", {
                      name: firstTag(deleteConfirmTarget),
                    })
                  : t("确认删除选中的 {{count}} 个节点？这些节点将从节点池中移除，并在所属订阅中标记为已驱逐，后续订阅刷新不会重新加入。此操作不可撤销。", {
                      count: deleteConfirm.nodes.length,
                    })}
              </p>
              {deleteConfirm.mode === "single" && deleteConfirmDetails.singleNodeSubCount > 1 ? (
                <div className="callout callout-warning">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>
                    {t("该节点同时属于 {{count}} 个订阅，删除后将从这些订阅中全部移除。", {
                      count: deleteConfirmDetails.singleNodeSubCount,
                    })}
                  </span>
                </div>
              ) : null}
              {deleteConfirm.mode === "batch" && deleteConfirmDetails.multiSubNodeCount > 0 ? (
                <div className="callout callout-warning">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>
                    {t("选中的节点中有 {{count}} 个同时属于多个订阅，删除后将从所有关联订阅中移除。", {
                      count: deleteConfirmDetails.multiSubNodeCount,
                    })}
                  </span>
                </div>
              ) : null}
              {deleteConfirmDetails.boundPlatformCount > 0 ? (
                <div className="callout callout-warning">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>
                    {t("注意：涉及 {{count}} 个已绑定的单节点专属平台（{{names}}），删除节点后这些平台将变为失效状态，可前往平台管理清理。", {
                      count: deleteConfirmDetails.boundPlatformCount,
                      names: formattedBoundPlatformNames,
                    })}
                  </span>
                </div>
              ) : null}
              <div className="detail-actions" style={{ justifyContent: "flex-end" }}>
                <Button
                  variant="secondary"
                  autoFocus
                  disabled={isSingleConfirmDeleting}
                  onClick={() => setDeleteConfirm(null)}
                >
                  {t("取消")}
                </Button>
                <Button
                  variant="danger"
                  disabled={isSingleConfirmDeleting}
                  onClick={() => void handleConfirmDelete()}
                >
                  {isSingleConfirmDeleting ? t("删除中...") : t("确认删除")}
                </Button>
              </div>
            </div>
          </>
        ) : null}
      </Modal>
    </section>
  );
}
