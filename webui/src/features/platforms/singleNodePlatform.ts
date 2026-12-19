import { ApiError } from "../../lib/api-client";
import type { NodeSummary } from "../nodes/types";
import { createPlatform, previewPlatformFilter } from "./api";
import type { Platform } from "./types";

export const DEFAULT_PLATFORM_ID = "00000000-0000-0000-0000-000000000000";
export const ALL_PLATFORMS_QUERY_KEY = ["platforms", "all"] as const;
export const ALL_NODES_INDEX_QUERY_KEY = ["nodes", "all-for-single-node-index"] as const;
export const SINGLE_NODE_BATCH_CONCURRENCY = 5;

export const PROXY_TOKEN_STORAGE_KEY = "resin_proxy_token";
export const PUBLIC_PROXY_HOST_STORAGE_KEY = "resin_public_proxy_host";
export const REGION_PREFIX_STORAGE_KEY = "resin_single_node_region_prefix";
export const COPY_FORMAT_STORAGE_KEY = "resin_single_node_copy_format";

export type ProxyCopyFormat = "http" | "socks5" | "name";
export type SingleNodePlatformStatus = "available" | "unavailable" | "orphaned";

export type SingleNodePlatformMeta = {
  platform: Platform;
  rule: string;
  targetTag: string;
  matchedNodes: NodeSummary[];
  primaryNode: NodeSummary | null;
  status: SingleNodePlatformStatus;
};

export type SingleNodeIndex = {
  usedNames: Set<string>;
  byPlatformId: Map<string, SingleNodePlatformMeta>;
  byNodeHash: Map<string, Platform[]>;
  singleNodePlatforms: SingleNodePlatformMeta[];
  orphanedPlatforms: SingleNodePlatformMeta[];
  unavailablePlatforms: SingleNodePlatformMeta[];
};

const CODE_SPACE = 36 ** 6;
const REGION_CODE_PATTERN = /^[a-z]{2}$/i;
const NODE_HASH_PATTERN = /^[0-9a-f]{32}$/i;
const MANAGED_SHORT_NAME_PATTERN = /^(?:[a-z]{2}-)?[a-z0-9]{6}$/;
const RE2_META_CHARS = new Set([".", "*", "+", "?", "^", "$", "{", "}", "(", ")", "|", "[", "]", "\\"]);
const RE2_ALLOWED_ESCAPES = new Set([
  "\\",
  ".",
  "*",
  "+",
  "?",
  "^",
  "$",
  "{",
  "}",
  "(",
  ")",
  "|",
  "[",
  "]",
  "r",
  "n",
]);
const TOKEN_PLACEHOLDER = "<token>";

export function readStoredRegionPrefix(): boolean {
  if (typeof window === "undefined") {
    return true;
  }
  try {
    const raw = window.localStorage.getItem(REGION_PREFIX_STORAGE_KEY);
    return raw === null ? true : raw === "1";
  } catch {
    return true;
  }
}

export function saveStoredRegionPrefix(enabled: boolean): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(REGION_PREFIX_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function readStoredCopyFormat(): ProxyCopyFormat {
  if (typeof window === "undefined") {
    return "http";
  }
  try {
    const raw = window.localStorage.getItem(COPY_FORMAT_STORAGE_KEY);
    if (raw === "http" || raw === "socks5" || raw === "name") {
      return raw;
    }
    return "http";
  } catch {
    return "http";
  }
}

export function saveStoredCopyFormat(format: ProxyCopyFormat): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(COPY_FORMAT_STORAGE_KEY, format);
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function readStoredProxyToken(): string {
  if (typeof window === "undefined") {
    return "";
  }
  try {
    return window.localStorage.getItem(PROXY_TOKEN_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function readStoredProxyHost(): string {
  if (typeof window === "undefined") {
    return "";
  }
  try {
    return window.localStorage.getItem(PUBLIC_PROXY_HOST_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveStoredProxyHost(value: string): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    const trimmed = value.trim();
    if (trimmed) {
      window.localStorage.setItem(PUBLIC_PROXY_HOST_STORAGE_KEY, trimmed);
    } else {
      window.localStorage.removeItem(PUBLIC_PROXY_HOST_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function tagToExactRule(tag: string): string {
  const literal = tag
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
  return `^${literal}$`;
}

/**
 * Parses a strictly literal Go RE2 exact-tag rule ("^<escaped sub/tag>$").
 * Rejects rules containing unescaped regex metacharacters (such as ".*" or "(a|b)")
 * or non-literal escapes (such as "\d"), ensuring regular regex platforms are never
 * misclassified as Single-Node Platforms.
 */
export function parseExactLiteralTagRule(rule: string): string | null {
  if (typeof rule !== "string" || rule.length <= 2 || !rule.startsWith("^") || !rule.endsWith("$")) {
    return null;
  }

  const body = rule.slice(1, -1);
  let decoded = "";

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "\\") {
      if (i + 1 >= body.length) {
        return null;
      }
      const next = body[i + 1];
      if (!RE2_ALLOWED_ESCAPES.has(next)) {
        return null;
      }
      decoded += next === "r" ? "\r" : next === "n" ? "\n" : next;
      i += 1;
      continue;
    }
    if (RE2_META_CHARS.has(ch)) {
      return null;
    }
    decoded += ch;
  }

  if (!decoded || !decoded.includes("/")) {
    return null;
  }
  if (tagToExactRule(decoded) !== rule) {
    return null;
  }
  return decoded;
}

export function isSingleNodePlatform(platform: Platform): boolean {
  if (!platform || platform.id === DEFAULT_PLATFORM_ID) {
    return false;
  }
  if (platform.region_filters.length !== 0 || platform.regex_filters.length !== 1) {
    return false;
  }
  return parseExactLiteralTagRule(platform.regex_filters[0]) !== null;
}

export function collectCandidateTags(node: NodeSummary): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  const add = (value: string | undefined) => {
    if (typeof value === "string" && value.length > 0 && value.includes("/") && !seen.has(value)) {
      seen.add(value);
      tags.push(value);
    }
  };

  const primaryFromTags = node.tags.find((item) => item.tag === node.display_tag)?.tag;
  add(primaryFromTags ?? node.display_tag);
  for (const item of node.tags) {
    add(item.tag);
  }
  return tags;
}

function comparePreferredBoundPlatform(a: Platform, b: Platform): number {
  if (a.passive_circuit_breaker_disabled !== b.passive_circuit_breaker_disabled) {
    return a.passive_circuit_breaker_disabled ? -1 : 1;
  }
  const aShort = MANAGED_SHORT_NAME_PATTERN.test(a.name);
  const bShort = MANAGED_SHORT_NAME_PATTERN.test(b.name);
  if (aShort !== bShort) {
    return aShort ? -1 : 1;
  }
  return a.name.localeCompare(b.name);
}

export function buildSingleNodeIndex(platforms: Platform[], nodes: NodeSummary[]): SingleNodeIndex {
  const usedNames = new Set<string>();
  const nodesByRule = new Map<string, NodeSummary[]>();

  for (const node of nodes) {
    for (const tag of collectCandidateTags(node)) {
      const rule = tagToExactRule(tag);
      let group = nodesByRule.get(rule);
      if (!group) {
        group = [];
        nodesByRule.set(rule, group);
      }
      group.push(node);
    }
  }

  const byPlatformId = new Map<string, SingleNodePlatformMeta>();
  const byNodeHash = new Map<string, Platform[]>();
  const singleNodePlatforms: SingleNodePlatformMeta[] = [];
  const orphanedPlatforms: SingleNodePlatformMeta[] = [];
  const unavailablePlatforms: SingleNodePlatformMeta[] = [];

  for (const platform of platforms) {
    usedNames.add(platform.name);
    if (!isSingleNodePlatform(platform)) {
      continue;
    }

    const rule = platform.regex_filters[0];
    const targetTag = parseExactLiteralTagRule(rule);
    if (!targetTag) {
      continue;
    }

    const matchedNodes = nodesByRule.get(rule) ?? [];
    const primaryNode = matchedNodes[0] ?? null;
    const status: SingleNodePlatformStatus =
      matchedNodes.length === 0
        ? "orphaned"
        : platform.routable_node_count > 0
          ? "available"
          : "unavailable";

    const meta: SingleNodePlatformMeta = {
      platform,
      rule,
      targetTag,
      matchedNodes,
      primaryNode,
      status,
    };

    byPlatformId.set(platform.id, meta);
    singleNodePlatforms.push(meta);
    if (status === "orphaned") {
      orphanedPlatforms.push(meta);
    } else if (status === "unavailable") {
      unavailablePlatforms.push(meta);
    }

    for (const node of matchedNodes) {
      let bound = byNodeHash.get(node.node_hash);
      if (!bound) {
        bound = [];
        byNodeHash.set(node.node_hash, bound);
      }
      if (!bound.some((item) => item.id === platform.id)) {
        bound.push(platform);
      }
    }
  }

  for (const bound of byNodeHash.values()) {
    bound.sort(comparePreferredBoundPlatform);
  }

  return {
    usedNames,
    byPlatformId,
    byNodeHash,
    singleNodePlatforms,
    orphanedPlatforms,
    unavailablePlatforms,
  };
}

export function regionPrefixForNode(region: string | undefined, useRegionPrefix: boolean): string {
  if (!useRegionPrefix || !region) {
    return "";
  }
  const trimmed = region.trim();
  return REGION_CODE_PATTERN.test(trimmed) ? `${trimmed.toLowerCase()}-` : "";
}

function hashToInitialCodeIndex(nodeHash: string): number {
  if (NODE_HASH_PATTERN.test(nodeHash)) {
    return Number(BigInt(`0x${nodeHash}`) % BigInt(CODE_SPACE));
  }
  let acc = 0;
  for (let i = 0; i < nodeHash.length; i += 1) {
    acc = (acc * 31 + nodeHash.charCodeAt(i)) % CODE_SPACE;
  }
  return Math.abs(acc) % CODE_SPACE;
}

export function reserveSingleNodePlatformName(
  nodeHash: string,
  region: string | undefined,
  useRegionPrefix: boolean,
  usedNames: Set<string>
): string {
  const prefix = regionPrefixForNode(region, useRegionPrefix);
  let index = hashToInitialCodeIndex(nodeHash);
  let candidate = `${prefix}${index.toString(36).padStart(6, "0")}`;

  while (
    usedNames.has(candidate) ||
    candidate.toLowerCase() === "api" ||
    candidate === "Default"
  ) {
    index = (index + 1) % CODE_SPACE;
    candidate = `${prefix}${index.toString(36).padStart(6, "0")}`;
  }

  usedNames.add(candidate);
  return candidate;
}

export class SingleNodeCreationError extends Error {
  readonly code: "NO_TAGS" | "AMBIGUOUS_TAG" | "CONFLICT" | "API_ERROR";

  constructor(code: SingleNodeCreationError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export async function createSingleNodePlatformForNode(params: {
  node: NodeSummary;
  useRegionPrefix: boolean;
  usedNames: Set<string>;
  signal?: AbortSignal;
}): Promise<Platform> {
  const { node, useRegionPrefix, usedNames, signal } = params;
  const candidateTags = collectCandidateTags(node);
  if (candidateTags.length === 0) {
    throw new SingleNodeCreationError("NO_TAGS", "节点缺少完整订阅标签，无法创建专属平台");
  }

  let uniqueRule: string | null = null;
  let lastMatchedCount = 0;

  for (const tag of candidateTags) {
    const rule = tagToExactRule(tag);
    const preview = await previewPlatformFilter(
      {
        platform_spec: {
          regex_filters: [rule],
          region_filters: [],
        },
      },
      { limit: 2, signal }
    );
    lastMatchedCount = preview.total;
    if (preview.total === 1 && preview.items[0]?.node_hash === node.node_hash) {
      uniqueRule = rule;
      break;
    }
  }

  if (!uniqueRule) {
    const detail =
      lastMatchedCount > 1
        ? `同名节点冲突（匹配 ${lastMatchedCount} 个节点），无法保证唯一映射`
        : "节点标签未能在节点池中唯一命中，请刷新后重试";
    throw new SingleNodeCreationError("AMBIGUOUS_TAG", detail);
  }

  // Retry once on 409 name collision with the next deterministic short code.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const name = reserveSingleNodePlatformName(node.node_hash, node.region, useRegionPrefix, usedNames);
    try {
      return await createPlatform(
        {
          name,
          regex_filters: [uniqueRule],
          region_filters: [],
          passive_circuit_breaker_disabled: true,
        },
        signal
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && attempt === 0) {
        continue;
      }
      if (error instanceof ApiError && error.status === 409) {
        throw new SingleNodeCreationError("CONFLICT", "短码名称冲突，请刷新平台列表后重试");
      }
      throw error;
    }
  }

  throw new SingleNodeCreationError("CONFLICT", "短码名称冲突，请刷新平台列表后重试");
}

function formatHostWithPort(hostname: string, port: number): string {
  const host = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  return port ? `${host}:${port}` : host;
}

export function resolveCurrentProxyHost(fallbackPort = 2260): string {
  const apiBase = import.meta.env.VITE_API_BASE_URL?.trim();
  if (apiBase && /^https?:\/\//i.test(apiBase)) {
    try {
      return new URL(apiBase).host;
    } catch {
      // Fall through to window.location detection.
    }
  }

  if (typeof window === "undefined") {
    return `127.0.0.1:${fallbackPort || 2260}`;
  }

  const expectedPort = fallbackPort || 2260;
  const currentPort = Number(window.location.port);
  if (import.meta.env.DEV && window.location.hostname && currentPort && currentPort !== expectedPort) {
    return formatHostWithPort(window.location.hostname, expectedPort);
  }
  if (window.location.host) {
    return window.location.host;
  }
  return window.location.hostname
    ? formatHostWithPort(window.location.hostname, expectedPort)
    : `127.0.0.1:${expectedPort}`;
}

export function normalizeProxyHostInput(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) {
    return "";
  }
  if (/^[a-zA-Z][\w+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.host) {
        return parsed.host;
      }
    } catch {
      // Fall back to stripping leading scheme and trailing path.
    }
  }
  const stripped = trimmed
    .replace(/^[a-zA-Z][\w+.-]*:\/\//, "")
    .replace(/\/.*$/, "")
    .trim();
  if (!stripped) {
    return "";
  }
  if (stripped.includes(":") && !stripped.startsWith("[") && stripped.indexOf(":") !== stripped.lastIndexOf(":")) {
    return `[${stripped}]`;
  }
  return stripped;
}

export function resolveEffectiveProxyHost(
  options: {
    envPublicProxyHost?: string | null;
    overrideHost?: string | null;
    fallbackPort?: number;
  } = {}
): string {
  const localOverride = normalizeProxyHostInput(
    options.overrideHost !== undefined ? options.overrideHost : readStoredProxyHost()
  );
  if (localOverride) {
    return localOverride;
  }
  const envHost = normalizeProxyHostInput(options.envPublicProxyHost);
  if (envHost) {
    return envHost;
  }
  return resolveCurrentProxyHost(options.fallbackPort ?? 2260);
}

function encodeSegment(value: string): string {
  return value === TOKEN_PLACEHOLDER ? value : encodeURIComponent(value);
}

export function buildSingleNodeProxyString(params: {
  platformName: string;
  format: ProxyCopyFormat;
  proxyToken?: string | null;
  proxyTokenSet: boolean;
  publicProxyHost?: string | null;
  fallbackPort?: number;
}): string {
  const { platformName, format, proxyToken, proxyTokenSet, publicProxyHost, fallbackPort = 2260 } = params;
  if (format === "name") {
    return platformName;
  }

  const host = resolveEffectiveProxyHost({
    envPublicProxyHost: publicProxyHost,
    fallbackPort,
  });
  const encodedName = encodeSegment(platformName);
  const trimmedPlatformToken = proxyToken?.trim() ?? "";
  let userInfo = encodedName;
  if (trimmedPlatformToken) {
    userInfo = `${encodedName}:${encodeSegment(trimmedPlatformToken)}`;
  } else if (proxyTokenSet) {
    const tokenRaw = readStoredProxyToken().trim() || TOKEN_PLACEHOLDER;
    userInfo = `${encodedName}:${encodeSegment(tokenRaw)}`;
  }
  const scheme = format === "socks5" ? "socks5h" : "http";
  return `${scheme}://${userInfo}@${host}`;
}

function legacyCopyText(text: string): boolean {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.insetBlockStart = "0";
  field.style.opacity = "0";
  document.body.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to legacy execCommand for insecure HTTP origins.
  }
  return legacyCopyText(text);
}

export async function runConcurrentBatch<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  shouldStop?: () => boolean
): Promise<void> {
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      if (shouldStop?.()) {
        return;
      }
      const index = cursor;
      cursor += 1;
      await worker(items[index], index);
    }
  });
  await Promise.all(workers);
}
