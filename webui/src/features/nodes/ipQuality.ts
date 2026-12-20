import type { useI18n } from "../../i18n";
import type {
  IPQualityIPType,
  IPQualityNativeType,
  IPQualityReport,
  IPQualityRiskFlags,
  IPQualityRiskLevel,
} from "./types";

export type QualityBadgeVariant = "neutral" | "success" | "warning" | "danger" | "info" | "accent" | "muted";
type TranslateFn = ReturnType<typeof useI18n>["t"];

export const IP_QUALITY_BATCH_CONCURRENCY = 4;

export function riskBadgeVariant(level: IPQualityRiskLevel | undefined): QualityBadgeVariant {
  switch (level) {
    case "very_low":
    case "low":
      return "success";
    case "medium":
      return "warning";
    case "high":
    case "very_high":
      return "danger";
    default:
      return "muted";
  }
}

export function riskLevelLabel(level: IPQualityRiskLevel | undefined, t: TranslateFn): string {
  switch (level) {
    case "very_low":
      return t("极低风险");
    case "low":
      return t("低风险");
    case "medium":
      return t("中风险");
    case "high":
      return t("高风险");
    case "very_high":
      return t("极高风险");
    default:
      return t("未知风险");
  }
}

export function ipTypeLabel(ipType: IPQualityIPType | undefined, t: TranslateFn): string {
  switch (ipType) {
    case "residential":
      return t("住宅");
    case "datacenter":
      return t("机房");
    case "mobile":
      return t("移动");
    case "business":
      return t("商业");
    default:
      return t("未知");
  }
}

export function ipTypeBadgeVariant(ipType: IPQualityIPType | undefined): QualityBadgeVariant {
  switch (ipType) {
    case "residential":
      return "success";
    case "mobile":
      return "info";
    case "business":
      return "accent";
    case "datacenter":
      return "neutral";
    default:
      return "muted";
  }
}

export function nativeTypeLabel(nativeType: IPQualityNativeType | undefined, t: TranslateFn): string {
  switch (nativeType) {
    case "native":
      return t("原生");
    case "broadcast":
      return t("广播");
    default:
      return t("未知");
  }
}

export function nativeTypeBadgeVariant(nativeType: IPQualityNativeType | undefined): QualityBadgeVariant {
  switch (nativeType) {
    case "native":
      return "success";
    case "broadcast":
      return "warning";
    default:
      return "muted";
  }
}

export function formatRiskScore(report: Pick<IPQualityReport, "risk_score" | "risk_score_estimated">): string {
  if (typeof report.risk_score !== "number") {
    return "-";
  }
  return report.risk_score_estimated ? `~${report.risk_score}` : `${report.risk_score}`;
}

export type RiskFlagDisplay = {
  key: keyof IPQualityRiskFlags;
  label: string;
  value: boolean;
  variant: QualityBadgeVariant;
};

const RISK_FLAG_DEFS: Array<{
  key: keyof IPQualityRiskFlags;
  labelKey: string;
  hitVariant: QualityBadgeVariant;
}> = [
  { key: "tor", labelKey: "Tor 出口", hitVariant: "danger" },
  { key: "abuser", labelKey: "滥用记录", hitVariant: "danger" },
  { key: "proxy", labelKey: "代理", hitVariant: "warning" },
  { key: "vpn", labelKey: "VPN", hitVariant: "warning" },
  { key: "datacenter", labelKey: "机房 IP", hitVariant: "neutral" },
  { key: "crawler", labelKey: "爬虫", hitVariant: "warning" },
  { key: "mobile", labelKey: "移动网络", hitVariant: "info" },
];

export function collectRiskFlagDisplays(flags: IPQualityRiskFlags | undefined, t: TranslateFn): RiskFlagDisplay[] {
  if (!flags) {
    return [];
  }
  const items: RiskFlagDisplay[] = [];
  for (const def of RISK_FLAG_DEFS) {
    const val = flags[def.key];
    if (typeof val !== "boolean") {
      continue;
    }
    items.push({
      key: def.key,
      label: t(def.labelKey),
      value: val,
      variant: val ? def.hitVariant : "muted",
    });
  }
  return items;
}
