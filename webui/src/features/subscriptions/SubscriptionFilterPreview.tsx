import { useMutation } from "@tanstack/react-query";
import { AlertTriangle, Eye, RefreshCw, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Input } from "../../components/ui/Input";
import { useI18n } from "../../i18n";
import { formatApiErrorMessage } from "../../lib/error-message";
import { parseLinesToList } from "../platforms/formParsers";
import { previewSubscriptionFilter } from "./api";
import type { SubscriptionFilterPreviewResponse } from "./types";

type PreviewTab = "filtered" | "kept";

type SubscriptionFilterPreviewProps = {
  url: string;
  includeRegexesText: string;
  excludeRegexesText: string;
  idPrefix: string;
};

function isHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!(trimmed.startsWith("http://") || trimmed.startsWith("https://"))) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function formatFetchClock(raw: string): string {
  if (!raw) {
    return "";
  }
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    return raw;
  }
  return date.toLocaleTimeString([], { hour12: false });
}

export function SubscriptionFilterPreview({
  url,
  includeRegexesText,
  excludeRegexesText,
  idPrefix,
}: SubscriptionFilterPreviewProps) {
  const { t } = useI18n();
  const [result, setResult] = useState<SubscriptionFilterPreviewResponse | null>(null);
  const [lastRequestKey, setLastRequestKey] = useState("");
  const [activeTab, setActiveTab] = useState<PreviewTab>("filtered");
  const [keyword, setKeyword] = useState("");

  const trimmedUrl = url.trim();
  const includeLines = useMemo(() => parseLinesToList(includeRegexesText), [includeRegexesText]);
  const excludeLines = useMemo(() => parseLinesToList(excludeRegexesText), [excludeRegexesText]);
  const currentRequestKey = useMemo(
    () => JSON.stringify({ url: trimmedUrl, include: includeLines, exclude: excludeLines }),
    [trimmedUrl, includeLines, excludeLines],
  );
  const urlValid = isHttpUrl(trimmedUrl);
  const isStale = result !== null && lastRequestKey !== currentRequestKey;

  const previewMutation = useMutation({
    mutationFn: async (forceRefresh: boolean) => {
      const data = await previewSubscriptionFilter({
        url: trimmedUrl,
        node_include_regexes: includeLines,
        node_exclude_regexes: excludeLines,
        force_refresh: forceRefresh,
      });
      return { data, requestKey: currentRequestKey };
    },
    onSuccess: ({ data, requestKey }) => {
      setResult(data);
      setLastRequestKey(requestKey);
      setActiveTab(data.filtered_count > 0 ? "filtered" : "kept");
    },
  });

  const normalizedKeyword = keyword.trim().toLowerCase();

  const visibleFiltered = useMemo(() => {
    if (!result) {
      return [];
    }
    if (!normalizedKeyword) {
      return result.filtered_nodes;
    }
    return result.filtered_nodes.filter((item) => {
      const tagMatch = item.tag.toLowerCase().includes(normalizedKeyword);
      const typeMatch = item.type.toLowerCase().includes(normalizedKeyword);
      const ruleMatch = (item.matched_rule ?? "").toLowerCase().includes(normalizedKeyword);
      return tagMatch || typeMatch || ruleMatch;
    });
  }, [result, normalizedKeyword]);

  const visibleKept = useMemo(() => {
    if (!result) {
      return [];
    }
    if (!normalizedKeyword) {
      return result.kept_nodes;
    }
    return result.kept_nodes.filter((item) => {
      const tagMatch = item.tag.toLowerCase().includes(normalizedKeyword);
      const typeMatch = item.type.toLowerCase().includes(normalizedKeyword);
      return tagMatch || typeMatch;
    });
  }, [result, normalizedKeyword]);

  const runPreview = (forceRefresh: boolean) => {
    if (!urlValid || previewMutation.isPending) {
      return;
    }
    previewMutation.mutate(forceRefresh);
  };

  return (
    <div className="subscription-preview-wrapper">
      <div className="subscription-preview-toolbar">
        <div className="subscription-preview-actions">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={!urlValid || previewMutation.isPending}
            title={!urlValid ? t("请先填写有效的 http/https 订阅链接") : undefined}
            onClick={() => runPreview(false)}
          >
            <Eye size={14} />
            {previewMutation.isPending && !previewMutation.variables ? t("预览中...") : t("预览过滤结果")}
          </Button>
          {result ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!urlValid || previewMutation.isPending}
              onClick={() => runPreview(true)}
            >
              <RefreshCw
                size={14}
                className={previewMutation.isPending && previewMutation.variables ? "spin" : undefined}
              />
              {t("重新拉取")}
            </Button>
          ) : null}
        </div>
        {isStale ? (
          <Badge variant="warning">{t("规则或链接已变更，请重新预览")}</Badge>
        ) : null}
      </div>

      {previewMutation.isError ? (
        <div className="callout callout-error">
          <AlertTriangle size={14} />
          <span>{formatApiErrorMessage(previewMutation.error, t)}</span>
        </div>
      ) : null}

      {result ? (
        <div className="subscription-preview-card">
          {result.total_count > 0 && result.kept_count === 0 ? (
            <div className="callout callout-warning">
              <AlertTriangle size={14} />
              <span>{t("警告：当前规则过滤掉了全部节点，保存后该订阅将无可用节点。")}</span>
            </div>
          ) : null}

          <div className="subscription-preview-stats">
            <div className="subscription-preview-stat">
              <span>{t("解析总计")}</span>
              <strong>{result.total_count}</strong>
            </div>
            <div className="subscription-preview-stat">
              <span>{t("最终保留")}</span>
              <strong>
                {result.kept_count}
                {result.unique_kept_count !== result.kept_count ? (
                  <small>{t("去重后 {{count}}", { count: result.unique_kept_count })}</small>
                ) : null}
              </strong>
            </div>
            <div className="subscription-preview-stat">
              <span>{t("已过滤")}</span>
              <strong>{result.filtered_count}</strong>
            </div>
            <div className="subscription-preview-meta">
              {result.from_cache
                ? t("来自缓存 · {{time}}", { time: formatFetchClock(result.fetched_at) })
                : t("实时拉取 · {{time}}", { time: formatFetchClock(result.fetched_at) })}
            </div>
          </div>

          <div className="subscription-preview-controls">
            <div className="segmented-control subscription-preview-tabs" role="tablist" aria-label={t("过滤预览分类")}>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "filtered"}
                className="segmented-control-option"
                onClick={() => setActiveTab("filtered")}
              >
                {t("已过滤节点 ({{count}})", { count: result.filtered_count })}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "kept"}
                className="segmented-control-option"
                onClick={() => setActiveTab("kept")}
              >
                {t("最终保留节点 ({{count}})", { count: result.kept_count })}
              </button>
            </div>
            <label className="search-box subscription-preview-search" htmlFor={`${idPrefix}-preview-search`}>
              <Search size={14} />
              <Input
                id={`${idPrefix}-preview-search`}
                placeholder={t("搜索节点名称")}
                value={keyword}
                onChange={(event) => setKeyword(event.target.value)}
              />
            </label>
          </div>

          <div className="subscription-preview-list" role="tabpanel">
            {activeTab === "filtered" ? (
              visibleFiltered.length > 0 ? (
                visibleFiltered.map((item, idx) => (
                  <div key={`${item.node_hash}-${item.tag}-${idx}`} className="subscription-preview-row">
                    <div className="subscription-preview-row-main">
                      <span className="subscription-preview-tag" title={item.tag || t("无名称")}>
                        {item.tag || t("无名称")}
                      </span>
                      {item.type ? <Badge variant="muted">{item.type}</Badge> : null}
                    </div>
                    <span
                      className="subscription-preview-reason"
                      title={
                        item.reason === "excluded"
                          ? t("排除: {{rule}}", { rule: item.matched_rule || "" })
                          : t("未命中保留规则")
                      }
                    >
                      {item.reason === "excluded"
                        ? t("排除: {{rule}}", { rule: item.matched_rule || "" })
                        : t("未命中保留规则")}
                    </span>
                  </div>
                ))
              ) : (
                <p className="subscription-preview-empty">
                  {result.filtered_count === 0 ? t("当前规则未过滤任何节点") : t("没有匹配的节点")}
                </p>
              )
            ) : visibleKept.length > 0 ? (
              visibleKept.map((item, idx) => (
                <div key={`${item.node_hash}-${item.tag}-${idx}`} className="subscription-preview-row">
                  <div className="subscription-preview-row-main">
                    <span className="subscription-preview-tag" title={item.tag || t("无名称")}>
                      {item.tag || t("无名称")}
                    </span>
                    {item.type ? <Badge variant="muted">{item.type}</Badge> : null}
                  </div>
                </div>
              ))
            ) : (
              <p className="subscription-preview-empty">
                {result.kept_count === 0 ? t("当前没有保留的节点") : t("没有匹配的节点")}
              </p>
            )}
          </div>

          {(activeTab === "filtered" && result.filtered_truncated) ||
          (activeTab === "kept" && result.kept_truncated) ? (
            <p className="subscription-preview-truncated">
              {t("明细仅展示前 2000 条，上方统计数字为全量精确值。")}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
