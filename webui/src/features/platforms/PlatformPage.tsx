import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  Copy,
  Info,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Card } from "../../components/ui/Card";
import { Input } from "../../components/ui/Input";
import { OffsetPagination } from "../../components/ui/OffsetPagination";
import { Modal } from "../../components/ui/OverlayDialog";
import { Select } from "../../components/ui/Select";
import { Switch } from "../../components/ui/Switch";
import { Textarea } from "../../components/ui/Textarea";
import { ToastContainer } from "../../components/ui/Toast";
import { useToast } from "../../hooks/useToast";
import { useI18n } from "../../i18n";
import { ApiError } from "../../lib/api-client";
import { formatApiErrorMessage } from "../../lib/error-message";
import { readPageSize, savePageSize } from "../../lib/page-size";
import { formatGoDuration, formatRelativeTime } from "../../lib/time";
import { listNodes } from "../nodes/api";
import { getEnvConfig } from "../systemConfig/api";
import { createPlatform, deletePlatform, listPlatforms } from "./api";
import {
  allocationPolicies,
  allocationPolicyLabel,
  emptyAccountBehaviorLabel,
  emptyAccountBehaviors,
  missActionLabel,
  missActions,
} from "./constants";
import {
  defaultPlatformFormValues,
  platformFormSchema,
  platformNameRuleHint,
  toPlatformCreateInput,
  type PlatformFormValues,
} from "./formModel";
import { PlatformTokenDisplay } from "./PlatformTokenDisplay";
import {
  ALL_NODES_INDEX_QUERY_KEY,
  ALL_PLATFORMS_QUERY_KEY,
  DEFAULT_PLATFORM_ID,
  SINGLE_NODE_BATCH_CONCURRENCY,
  buildSingleNodeIndex,
  buildSingleNodeProxyString,
  copyTextToClipboard,
  readStoredCopyFormat,
  runConcurrentBatch,
  saveStoredCopyFormat,
  type ProxyCopyFormat,
} from "./singleNodePlatform";
import type { Platform } from "./types";

type PlatformCategoryFilter = "all" | "regular" | "single_node" | "orphaned" | "unavailable";

const EMPTY_PLATFORMS: Platform[] = [];
const PAGE_SIZE_OPTIONS = [12, 24, 48, 96] as const;

function parseFilterParam(raw: string | null): PlatformCategoryFilter {
  if (
    raw === "all" ||
    raw === "regular" ||
    raw === "single_node" ||
    raw === "orphaned" ||
    raw === "unavailable"
  ) {
    return raw;
  }
  return "all";
}

export function PlatformPage() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const categoryFilter = parseFilterParam(searchParams.get("filter"));
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState<number>(() => readPageSize("platforms", PAGE_SIZE_OPTIONS, 24));
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [copyFormat, setCopyFormat] = useState<ProxyCopyFormat>(() => readStoredCopyFormat());
  const [copiedPlatformId, setCopiedPlatformId] = useState<string | null>(null);
  const [deleteProgress, setDeleteProgress] = useState<{ done: number; total: number; stopping: boolean } | null>(null);
  const { toasts, showToast, dismissToast } = useToast();

  const deleteStopRef = useRef(false);
  const deleteAbortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const queryClient = useQueryClient();

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      deleteAbortRef.current?.abort();
    };
  }, []);

  const formatPlatformMutationError = (error: unknown) => {
    const base = formatApiErrorMessage(error, t);
    if (base.includes("name:")) {
      return `${base}；${t(platformNameRuleHint)}`;
    }
    return base;
  };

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
    refetchInterval: 30_000,
    placeholderData: (prev) => prev,
  });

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

  const allPlatforms = platformsQuery.data ?? EMPTY_PLATFORMS;
  const allNodesComplete = Boolean(
    allNodesQuery.isSuccess && allNodesQuery.data && allNodesQuery.data.items.length >= allNodesQuery.data.total
  );
  const allNodes = useMemo(
    () => (allNodesComplete && allNodesQuery.data ? allNodesQuery.data.items : []),
    [allNodesComplete, allNodesQuery.data]
  );

  const singleNodeIndex = useMemo(
    () => buildSingleNodeIndex(allPlatforms, allNodes),
    [allPlatforms, allNodes]
  );

  const categoryCounts = useMemo(() => {
    const total = allPlatforms.length;
    const singleNode = singleNodeIndex.singleNodePlatforms.length;
    const regular = total - singleNode;
    const orphaned = allNodesComplete ? singleNodeIndex.orphanedPlatforms.length : 0;
    const unavailable = allNodesComplete ? singleNodeIndex.unavailablePlatforms.length : 0;
    return { all: total, regular, single_node: singleNode, orphaned, unavailable };
  }, [allPlatforms.length, singleNodeIndex, allNodesComplete]);

  const filteredPlatforms = useMemo(() => {
    const keyword = search.trim().toLowerCase();

    return allPlatforms.filter((platform) => {
      const meta = singleNodeIndex.byPlatformId.get(platform.id);

      if (categoryFilter === "regular" && meta) {
        return false;
      }
      if (categoryFilter === "single_node" && !meta) {
        return false;
      }
      if (categoryFilter === "orphaned") {
        if (!allNodesComplete || !meta || meta.status !== "orphaned") {
          return false;
        }
      }
      if (categoryFilter === "unavailable") {
        if (!allNodesComplete || !meta || meta.status !== "unavailable") {
          return false;
        }
      }

      if (!keyword) {
        return true;
      }

      if (platform.name.toLowerCase().includes(keyword) || platform.id.toLowerCase().includes(keyword)) {
        return true;
      }
      if (platform.region_filters.some((item) => item.toLowerCase().includes(keyword))) {
        return true;
      }
      if (meta) {
        if (meta.targetTag.toLowerCase().includes(keyword)) {
          return true;
        }
        if (meta.primaryNode?.region?.toLowerCase().includes(keyword)) {
          return true;
        }
        if (meta.primaryNode?.egress_ip?.toLowerCase().includes(keyword)) {
          return true;
        }
      }
      return false;
    });
  }, [allPlatforms, singleNodeIndex, categoryFilter, allNodesComplete, search]);

  const totalFilteredPlatforms = filteredPlatforms.length;
  const totalPages = Math.max(1, Math.ceil(totalFilteredPlatforms / pageSize));
  const currentPage = Math.min(page, totalPages - 1);
  const visiblePlatforms = useMemo(() => {
    const start = currentPage * pageSize;
    return filteredPlatforms.slice(start, start + pageSize);
  }, [filteredPlatforms, currentPage, pageSize]);

  const deletableFilteredPlatforms = useMemo(
    () => filteredPlatforms.filter((platform) => platform.id !== DEFAULT_PLATFORM_ID),
    [filteredPlatforms]
  );

  const selectedDeletablePlatforms = useMemo(
    () =>
      allPlatforms.filter(
        (platform) => platform.id !== DEFAULT_PLATFORM_ID && selectedIds.has(platform.id)
      ),
    [allPlatforms, selectedIds]
  );

  const createForm = useForm<PlatformFormValues>({
    resolver: zodResolver(platformFormSchema),
    defaultValues: defaultPlatformFormValues,
  });
  const createEmptyAccountBehavior = useWatch({
    control: createForm.control,
    name: "reverse_proxy_empty_account_behavior",
  });

  const createMutation = useMutation({
    mutationFn: (input: ReturnType<typeof toPlatformCreateInput>) => createPlatform(input),
    onSuccess: async (created) => {
      await queryClient.invalidateQueries({ queryKey: ["platforms"] });
      setCreateModalOpen(false);
      createForm.reset();
      showToast("success", t("平台 {{name}} 创建成功", { name: created.name }));
      navigate(`/platforms/${created.id}`);
    },
    onError: (error) => {
      showToast("error", formatPlatformMutationError(error));
    },
  });

  const onCreateSubmit = createForm.handleSubmit(async (values) => {
    await createMutation.mutateAsync(toPlatformCreateInput(values));
  });

  const setCategoryFilter = (next: PlatformCategoryFilter, preserveSelection = false) => {
    setSearchParams((prev) => {
      const updated = new URLSearchParams(prev);
      if (next === "all") {
        updated.delete("filter");
      } else {
        updated.set("filter", next);
      }
      return updated;
    });
    if (!preserveSelection) {
      setSelectedIds(new Set());
    }
    setPage(0);
  };

  const changePageSize = (next: number) => {
    savePageSize("platforms", next);
    setPageSize(next);
    setPage(0);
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

  const toggleSelectPlatform = (id: string, checked: boolean) => {
    if (id === DEFAULT_PLATFORM_ID) {
      return;
    }
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  };

  const handleSelectAllFiltered = () => {
    setSelectedIds(new Set(deletableFilteredPlatforms.map((platform) => platform.id)));
  };

  const handleSelectAllOrphans = () => {
    if (!allNodesComplete) {
      return;
    }
    const orphanIds = singleNodeIndex.orphanedPlatforms.map((item) => item.platform.id);
    if (categoryFilter !== "orphaned") {
      setCategoryFilter("orphaned", true);
    }
    setSelectedIds(new Set(orphanIds));
  };

  const handleClearSelection = () => {
    setSelectedIds(new Set());
  };

  const handleRefresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["platforms"] }),
      queryClient.invalidateQueries({ queryKey: ALL_NODES_INDEX_QUERY_KEY }),
    ]);
  };

  const handleBatchDelete = async () => {
    if (deleteProgress || selectedDeletablePlatforms.length === 0) {
      return;
    }

    const targets = [...selectedDeletablePlatforms];
    const nonOrphanCount = targets.filter((platform) => {
      const meta = singleNodeIndex.byPlatformId.get(platform.id);
      return !(allNodesComplete && meta?.status === "orphaned");
    }).length;

    const confirmMessage =
      nonOrphanCount > 0
        ? t("确认删除选中的 {{count}} 个平台？（其中 {{active}} 个并非失效专属平台）此操作不可撤销。", {
            count: targets.length,
            active: nonOrphanCount,
          })
        : t("确认删除选中的 {{count}} 个失效专属平台？此操作不可撤销。", {
            count: targets.length,
          });

    if (!window.confirm(confirmMessage)) {
      return;
    }

    const abortController = new AbortController();
    deleteAbortRef.current = abortController;
    deleteStopRef.current = false;
    setDeleteProgress({ done: 0, total: targets.length, stopping: false });

    const deletedIds = new Set<string>();
    let completed = 0;
    let deletedCount = 0;
    let failedCount = 0;

    await runConcurrentBatch(
      targets,
      SINGLE_NODE_BATCH_CONCURRENCY,
      async (platform) => {
        if (deleteStopRef.current) {
          return;
        }
        try {
          await deletePlatform(platform.id, abortController.signal);
          deletedIds.add(platform.id);
          deletedCount += 1;
          completed += 1;
          setDeleteProgress((prev) => (prev ? { ...prev, done: completed } : null));
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") {
            return;
          }
          if (error instanceof ApiError && error.status === 404) {
            deletedIds.add(platform.id);
            deletedCount += 1;
          } else {
            failedCount += 1;
          }
          completed += 1;
          setDeleteProgress((prev) => (prev ? { ...prev, done: completed } : null));
        }
      },
      () => deleteStopRef.current
    );

    if (deletedIds.size > 0) {
      queryClient.setQueryData<Platform[]>(ALL_PLATFORMS_QUERY_KEY, (prev) =>
        prev ? prev.filter((item) => !deletedIds.has(item.id)) : prev
      );
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of deletedIds) {
          next.delete(id);
        }
        return next;
      });
    }

    const stopped = deleteStopRef.current;
    deleteAbortRef.current = null;
    deleteStopRef.current = false;
    setDeleteProgress(null);

    await queryClient.invalidateQueries({ queryKey: ["platforms"] });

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
      showToast("success", t("已批量删除 {{deleted}} 个平台", { deleted: deletedCount }));
    }
  };

  const handleStopBatchDelete = () => {
    if (!deleteProgress || deleteStopRef.current) {
      return;
    }
    deleteStopRef.current = true;
    deleteAbortRef.current?.abort();
    setDeleteProgress((prev) => (prev ? { ...prev, stopping: true } : null));
  };

  const filterChips: Array<{
    key: PlatformCategoryFilter;
    label: string;
    count: number;
    danger?: boolean;
    hint?: string;
  }> = [
    { key: "all", label: t("全部"), count: categoryCounts.all },
    { key: "regular", label: t("普通平台"), count: categoryCounts.regular },
    { key: "single_node", label: t("单节点专属"), count: categoryCounts.single_node },
    {
      key: "orphaned",
      label: t("已失效"),
      count: categoryCounts.orphaned,
      danger: categoryCounts.orphaned > 0,
      hint: t("原节点已从订阅下线或改名，不再匹配节点池中的任何节点"),
    },
    {
      key: "unavailable",
      label: t("暂不可用"),
      count: categoryCounts.unavailable,
      hint: t("目标节点仍在节点池中且标签未变，但当前可用路由数为 0"),
    },
  ];

  const isRefreshing = platformsQuery.isFetching || allNodesQuery.isFetching;

  return (
    <section className="platform-page">
      <header className="module-header">
        <div>
          <h2>{t("平台管理")}</h2>
          <p className="module-description">{t("集中维护平台策略与节点分配规则。")}</p>
        </div>
      </header>

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />

      <Card className="platform-list-card platform-directory-card">
        <div className="list-card-header list-card-header-responsive">
          <div>
            <h3>{t("平台列表")}</h3>
            <p>
              {t("共 {{count}} 个平台", { count: allPlatforms.length })}
              {categoryFilter !== "all" || search.trim()
                ? ` · ${t("当前筛选 {{filtered}} 个", { filtered: totalFilteredPlatforms })}`
                : ""}
            </p>
          </div>
          <div className="list-card-actions platform-list-controls">
            <label className="search-box list-card-search" htmlFor="platform-search">
              <Search size={16} aria-hidden="true" />
              <Input
                id="platform-search"
                placeholder={t("搜索平台名、原节点标签或 IP")}
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(0);
                }}
              />
            </label>
            <div className="list-card-action-buttons">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setCreateModalOpen(true)}
              >
                <Plus size={16} aria-hidden="true" />
                {t("新建")}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void handleRefresh()}
                disabled={isRefreshing}
              >
                <RefreshCw size={16} className={isRefreshing ? "spin" : undefined} aria-hidden="true" />
                {t("刷新")}
              </Button>
            </div>
          </div>
        </div>

        <div className="platform-filter-row" role="group" aria-label={t("平台分类筛选")}>
          {filterChips.map((chip) => {
            const active = categoryFilter === chip.key;
            return (
              <button
                key={chip.key}
                type="button"
                aria-pressed={active}
                title={chip.hint}
                className={`platform-filter-chip${chip.danger ? " platform-filter-chip-danger" : ""}`}
                onClick={() => setCategoryFilter(chip.key)}
              >
                <span>{chip.label}</span>
                <span className="platform-filter-chip-count">
                  {(chip.key === "orphaned" || chip.key === "unavailable") && !allNodesComplete
                    ? "…"
                    : chip.count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="single-node-toolbar platform-batch-toolbar" role="toolbar" aria-label={t("平台批量操作栏")}>
          <div className="single-node-toolbar-group">
            <span className="single-node-selection-meta" role="status">
              {deleteProgress
                ? deleteProgress.stopping
                  ? t("正在停止… 已处理 {{done}} / {{total}}", {
                      done: deleteProgress.done,
                      total: deleteProgress.total,
                    })
                  : t("正在删除 {{done}} / {{total}}…", {
                      done: deleteProgress.done,
                      total: deleteProgress.total,
                    })
                : t("已选 {{selected}} 个平台", { selected: selectedDeletablePlatforms.length })}
            </span>
            <Button
              size="sm"
              variant="secondary"
              disabled={Boolean(deleteProgress) || deletableFilteredPlatforms.length === 0}
              onClick={handleSelectAllFiltered}
            >
              {t("全选当前筛选")} ({deletableFilteredPlatforms.length})
            </Button>
            <Button
              size="sm"
              variant={categoryCounts.orphaned > 0 ? "secondary" : "ghost"}
              className={categoryCounts.orphaned > 0 ? "platform-select-orphans-btn" : undefined}
              disabled={Boolean(deleteProgress) || !allNodesComplete || categoryCounts.orphaned === 0}
              onClick={handleSelectAllOrphans}
              title={t("跨页选中所有原节点已下线或改名的失效专属平台")}
            >
              <AlertTriangle size={13} aria-hidden="true" />
              {t("一键全选全部失效")} ({allNodesComplete ? categoryCounts.orphaned : "…"})
            </Button>
            {selectedDeletablePlatforms.length > 0 && !deleteProgress ? (
              <Button size="sm" variant="ghost" onClick={handleClearSelection}>
                {t("清空选择")}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="danger"
              disabled={Boolean(deleteProgress) || selectedDeletablePlatforms.length === 0}
              onClick={() => void handleBatchDelete()}
            >
              <Trash2 size={14} aria-hidden="true" />
              {t("批量删除")}
              {selectedDeletablePlatforms.length > 0 ? ` (${selectedDeletablePlatforms.length})` : ""}
            </Button>
            {deleteProgress ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={deleteProgress.stopping}
                onClick={handleStopBatchDelete}
              >
                <Square size={12} aria-hidden="true" />
                {t("停止")}
              </Button>
            ) : null}
          </div>

          <div className="single-node-toolbar-group single-node-toolbar-prefs">
            <div className="single-node-pref-select">
              <label htmlFor="platform-copy-format">{t("复制格式")}</label>
              <Select
                id="platform-copy-format"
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
      </Card>

      <Card className="platform-cards-container">
        {platformsQuery.isLoading ? <p className="muted">{t("正在加载平台数据...")}</p> : null}

        {platformsQuery.isError ? (
          <div className="callout callout-error">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{formatApiErrorMessage(platformsQuery.error, t)}</span>
          </div>
        ) : null}

        {allNodesQuery.isError && (categoryFilter === "orphaned" || categoryFilter === "unavailable") ? (
          <div className="callout callout-error">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{t("节点池全量数据加载失败，暂无法判定失效状态，请刷新重试。")}</span>
          </div>
        ) : null}

        {!allNodesComplete &&
        allNodesQuery.isFetching &&
        (categoryFilter === "orphaned" || categoryFilter === "unavailable") ? (
          <p className="muted">{t("正在比对全量节点池以精准识别失效平台...")}</p>
        ) : null}

        {!platformsQuery.isLoading &&
        !(
          !allNodesComplete &&
          allNodesQuery.isFetching &&
          (categoryFilter === "orphaned" || categoryFilter === "unavailable")
        ) &&
        !visiblePlatforms.length ? (
          <div className="empty-box">
            <Sparkles size={16} aria-hidden="true" />
            <p>
              {categoryFilter === "orphaned"
                ? t("当前没有失效的单节点专属平台")
                : t("没有匹配的平台")}
            </p>
          </div>
        ) : null}

        <div className="platform-card-grid">
          {visiblePlatforms.map((platform) => {
            const isDefault = platform.id === DEFAULT_PLATFORM_ID;
            const meta = singleNodeIndex.byPlatformId.get(platform.id);
            const isOrphaned = Boolean(allNodesComplete && meta?.status === "orphaned");
            const isUnavailable = Boolean(allNodesComplete && meta?.status === "unavailable");
            const isChecked = !isDefault && selectedIds.has(platform.id);
            const regionCount = platform.region_filters.length;
            const regexCount = platform.regex_filters.length;
            const stickyTTL = formatGoDuration(platform.sticky_ttl, t("默认"));

            let badgeVariant: "warning" | "success" | "danger" | "info" = "success";
            let badgeText = t("自定义平台");
            if (isDefault) {
              badgeVariant = "warning";
              badgeText = t("内置平台");
            } else if (meta) {
              if (isOrphaned) {
                badgeVariant = "danger";
                badgeText = t("专属 · 已失效");
              } else if (isUnavailable) {
                badgeVariant = "warning";
                badgeText = t("专属 · 暂不可用");
              } else {
                badgeVariant = "info";
                badgeText = t("单节点专属");
              }
            }

            return (
              <article
                key={platform.id}
                className={`platform-tile${isChecked ? " platform-tile-selected" : ""}${isOrphaned ? " platform-tile-orphaned" : ""}`}
                onClick={() => navigate(`/platforms/${platform.id}`)}
              >
                <div className="platform-tile-head">
                  <div className="platform-tile-title-group">
                    {!isDefault ? (
                      <input
                        type="checkbox"
                        className="single-node-checkbox"
                        checked={isChecked}
                        disabled={Boolean(deleteProgress)}
                        aria-label={t("选择平台 {{name}}", { name: platform.name })}
                        onClick={(event) => event.stopPropagation()}
                        onChange={(event) => toggleSelectPlatform(platform.id, event.target.checked)}
                      />
                    ) : null}
                    <Link
                      to={`/platforms/${platform.id}`}
                      className="platform-tile-title-link"
                      onClick={(event) => event.stopPropagation()}
                    >
                      {platform.name}
                    </Link>
                  </div>
                  <Badge variant={badgeVariant}>{badgeText}</Badge>
                </div>

                {meta ? (
                  <p className="platform-tile-target-tag" title={meta.targetTag}>
                    {meta.targetTag}
                  </p>
                ) : null}

                <div className="platform-tile-facts">
                  {meta ? (
                    <>
                      {isOrphaned ? (
                        <span className="platform-fact platform-fact-danger">
                          <span>{t("原因")}</span>
                          <strong>{t("原节点已下线或改名")}</strong>
                        </span>
                      ) : (
                        <>
                          {meta.primaryNode?.region ? (
                            <span className="platform-fact">
                              <span>{t("地区")}</span>
                              <strong>{meta.primaryNode.region.toUpperCase()}</strong>
                            </span>
                          ) : null}
                          {meta.primaryNode?.egress_ip ? (
                            <span className="platform-fact">
                              <span>{t("出口 IP")}</span>
                              <strong>{meta.primaryNode.egress_ip}</strong>
                            </span>
                          ) : null}
                        </>
                      )}
                      {platform.passive_circuit_breaker_disabled ? (
                        <span className="platform-fact">
                          <span>{t("被动熔断")}</span>
                          <strong>{t("已禁用")}</strong>
                        </span>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <span className="platform-fact">
                        <span>{t("区域")}</span>
                        <strong>{regionCount}</strong>
                      </span>
                      <span className="platform-fact">
                        <span>{t("正则")}</span>
                        <strong>{regexCount}</strong>
                      </span>
                      <span className="platform-fact">
                        <span>{t("租约时长")}</span>
                        <strong>{stickyTTL}</strong>
                      </span>
                    </>
                  )}
                </div>

                <PlatformTokenDisplay
                  token={platform.proxy_token}
                  variant="compact"
                  label={t("专属 Token")}
                  platformName={platform.name}
                  className="platform-tile-token"
                />

                <div className="platform-tile-foot">
                  <span className="platform-tile-meta">
                    {t("{{count}} 个可用节点", { count: platform.routable_node_count })}
                  </span>
                  <div className="platform-tile-foot-right" onClick={(event) => event.stopPropagation()}>
                    <span className="platform-tile-meta platform-tile-updated">
                      {t("更新于 {{time}}", { time: formatRelativeTime(platform.updated_at) })}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="single-node-copy-btn"
                      aria-label={t("复制 {{name}} 代理", { name: platform.name })}
                      title={t("复制 {{name}} 代理", { name: platform.name })}
                      onClick={() => void handleCopyPlatformProxy(platform)}
                    >
                      {copiedPlatformId === platform.id ? (
                        <Check size={13} aria-hidden="true" />
                      ) : (
                        <Copy size={13} aria-hidden="true" />
                      )}
                    </Button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>

        <OffsetPagination
          page={currentPage}
          totalPages={totalPages}
          totalItems={totalFilteredPlatforms}
          pageSize={pageSize}
          pageSizeOptions={PAGE_SIZE_OPTIONS}
          onPageChange={setPage}
          onPageSizeChange={changePageSize}
        />
      </Card>

      <Modal
        open={createModalOpen}
        onClose={() => setCreateModalOpen(false)}
        ariaLabel={t("新建平台")}
      >
        <div className="modal-header">
          <h3>{t("新建平台")}</h3>
          <Button variant="ghost" size="sm" aria-label={t("关闭")} onClick={() => setCreateModalOpen(false)}>
            <X size={16} aria-hidden="true" />
          </Button>
        </div>

        <form className="form-grid modal-body" onSubmit={onCreateSubmit}>
              <div className="field-group">
                <label className="field-label" htmlFor="create-name">
                  {t("名称")}
                </label>
                <Input id="create-name" invalid={Boolean(createForm.formState.errors.name)} {...createForm.register("name")} />
                {createForm.formState.errors.name?.message ? (
                  <p className="field-error">{t(createForm.formState.errors.name.message)}</p>
                ) : null}
                <p className="muted" style={{ marginTop: 4, fontSize: 12 }}>
                  {t(platformNameRuleHint)}
                </p>
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="create-sticky">
                  {t("租约保持时长（可选）")}
                </label>
                <Input id="create-sticky" placeholder={t("例如 168h")} {...createForm.register("sticky_ttl")} />
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="create-miss-action">
                  {t("反向代理账号解析出错策略")}
                </label>
                <Select id="create-miss-action" {...createForm.register("reverse_proxy_miss_action")}>
                  {missActions.map((item) => (
                    <option key={item} value={item}>
                      {t(missActionLabel[item])}
                    </option>
                  ))}
                </Select>
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="create-policy">
                  {t("节点分配策略")}
                </label>
                <Select id="create-policy" {...createForm.register("allocation_policy")}>
                  {allocationPolicies.map((item) => (
                    <option key={item} value={item}>
                      {t(allocationPolicyLabel[item])}
                    </option>
                  ))}
                </Select>
              </div>

              <div className="field-group">
                <label className="field-label field-label-spacer" htmlFor="create-passive-circuit-breaker">
                  {t("禁用请求失败熔断")}
                </label>
                <div className="subscription-switch-item">
                  <label className="subscription-switch-label" htmlFor="create-passive-circuit-breaker">
                    <span>{t("禁用请求失败熔断")}</span>
                    <span
                      className="subscription-info-icon"
                      title={t("开启后，此平台的代理请求失败不会增加节点熔断计数；主动探测不受影响。")}
                      aria-label={t("开启后，此平台的代理请求失败不会增加节点熔断计数；主动探测不受影响。")}
                      tabIndex={0}
                    >
                      <Info size={13} aria-hidden="true" />
                    </span>
                  </label>
                  <Switch id="create-passive-circuit-breaker" {...createForm.register("passive_circuit_breaker_disabled")} />
                </div>
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="create-empty-account-behavior">
                  {t("反向代理账号为空行为")}
                </label>
                <Select id="create-empty-account-behavior" {...createForm.register("reverse_proxy_empty_account_behavior")}>
                  {emptyAccountBehaviors.map((item) => (
                    <option key={item} value={item}>
                      {t(emptyAccountBehaviorLabel[item])}
                    </option>
                  ))}
                </Select>
              </div>

              <div
                className={`account-headers-collapse ${createEmptyAccountBehavior === "FIXED_HEADER" ? "account-headers-collapse-open" : ""}`}
                aria-hidden={createEmptyAccountBehavior !== "FIXED_HEADER"}
              >
                <div className="field-group">
                  <label className="field-label" htmlFor="create-fixed-account-header">
                    {t("用于提取 Account 的 Headers（每行一个）")}
                  </label>
                  <Textarea
                    id="create-fixed-account-header"
                    rows={3}
                    placeholder={t("每行一个，例如 Authorization 或 X-Account-Id")}
                    {...createForm.register("reverse_proxy_fixed_account_header")}
                  />
                  {createForm.formState.errors.reverse_proxy_fixed_account_header?.message ? (
                    <p className="field-error">{t(createForm.formState.errors.reverse_proxy_fixed_account_header.message)}</p>
                  ) : null}
                </div>
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="create-regex">
                  {t("节点名正则过滤规则（可选）")}
                </label>
                <Textarea
                  id="create-regex"
                  rows={4}
                  placeholder={t("每行一条正则表达式，例如：\n\n香港\n日本\n*专线\n!过期\n!失效\n\n表示：选择【香港】或【日本】的【专线】节点，并排除包含【过期】或【失效】的节点。")}
                  {...createForm.register("regex_filters_text")}
                />
                <div className="muted" style={{ marginTop: 4, fontSize: 12 }}>
                  <div>{t("普通正则表达式表示满足其一，* 开头表示必须包含，! 开头表示排除。")}</div>
                  <div>{t("技巧：^<订阅名>/ 可筛选来自该订阅的节点。")}</div>
                </div>
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor="create-region">
                  {t("地区过滤规则（可选）")}
                </label>
                <Textarea
                  id="create-region"
                  rows={4}
                  placeholder={t("每行一条，如 hk / us / !hk")}
                  {...createForm.register("region_filters_text")}
                />
                <p className="muted" style={{ marginTop: 4, fontSize: 12 }}>
                  {t("支持反选：以 ! 开头可排除地区（如 !hk）。可与正选混用，最终结果为“先正选再排除”。")}
                </p>
              </div>

              <p className="platform-token-auto-note field-span-2">
                <Info size={13} aria-hidden="true" />
                <span>{t("创建后将自动生成仅对当前平台生效的专属 Token")}</span>
              </p>

              <div className="detail-actions">
                <Button type="submit" disabled={createMutation.isPending}>
                  {createMutation.isPending ? t("创建中...") : t("确认创建")}
                </Button>
                <Button variant="secondary" onClick={() => setCreateModalOpen(false)}>
                  {t("取消")}
                </Button>
              </div>
            </form>
      </Modal>
    </section>
  );
}
