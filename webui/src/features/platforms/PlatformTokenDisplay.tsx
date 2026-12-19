import { AlertTriangle, Check, Copy, Eye, EyeOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { cn } from "../../lib/cn";
import { copyTextToClipboard } from "./singleNodePlatform";

const MASKED_TOKEN = "••••••••••••";

type CopyFeedbackState = "idle" | "copied" | "failed";

export type PlatformTokenDisplayProps = {
  token: string;
  variant?: "default" | "compact";
  label?: string;
  platformName?: string;
  showCopy?: boolean;
  visible?: boolean;
  onVisibleChange?: (visible: boolean) => void;
  className?: string;
};

export function PlatformTokenDisplay({
  token,
  variant = "default",
  label,
  platformName,
  showCopy = true,
  visible,
  onVisibleChange,
  className,
}: PlatformTokenDisplayProps) {
  const { t } = useI18n();
  const [internalVisible, setInternalVisible] = useState(false);
  const [copyStatus, setCopyStatus] = useState<CopyFeedbackState>("idle");
  const [announcement, setAnnouncement] = useState("");
  const copyTimerRef = useRef<number | null>(null);
  const lastAnnouncementRef = useRef("");

  const isControlled = visible !== undefined;
  const isVisible = isControlled ? visible : internalVisible;
  const trimmedToken = token.trim();
  const iconSize = variant === "compact" ? 13 : 15;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleToggleVisible = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const next = !isVisible;
    if (!isControlled) {
      setInternalVisible(next);
    }
    onVisibleChange?.(next);
  };

  const handleCopyToken = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!trimmedToken) {
      return;
    }

    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }

    const ok = await copyTextToClipboard(trimmedToken);
    const nextStatus: CopyFeedbackState = ok ? "copied" : "failed";
    setCopyStatus(nextStatus);

    let message = ok ? t("已复制专属 Token") : t("复制失败");
    if (message === lastAnnouncementRef.current) {
      message += "\u00A0";
    }
    lastAnnouncementRef.current = message;
    setAnnouncement(message);

    copyTimerRef.current = window.setTimeout(() => {
      setCopyStatus("idle");
      setAnnouncement("");
    }, 1800);
  };

  const toggleLabel = platformName
    ? isVisible
      ? t("隐藏 {{name}} 的专属 Token", { name: platformName })
      : t("显示 {{name}} 的专属 Token", { name: platformName })
    : isVisible
      ? t("隐藏专属 Token")
      : t("显示专属 Token");

  const copyLabel = platformName
    ? t("复制 {{name}} 的专属 Token", { name: platformName })
    : t("复制专属 Token");

  const copyTitle =
    copyStatus === "copied"
      ? t("已复制")
      : copyStatus === "failed"
        ? t("复制失败")
        : copyLabel;

  return (
    <div
      className={cn(
        "platform-token-display",
        variant === "compact" ? "platform-token-display-compact" : "platform-token-display-default",
        className
      )}
      onClick={(event) => event.stopPropagation()}
    >
      {label ? <span className="platform-token-label">{label}</span> : null}

      {trimmedToken ? (
        <>
          <code
            className={cn(
              "platform-token-value font-mono",
              isVisible ? "platform-token-value-revealed" : "platform-token-value-masked"
            )}
            title={isVisible ? trimmedToken : undefined}
          >
            {isVisible ? (
              trimmedToken
            ) : (
              <>
                <span aria-hidden="true">{MASKED_TOKEN}</span>
                <span className="visually-hidden">{t("已隐藏")}</span>
              </>
            )}
          </code>

          <span className="platform-token-actions">
            <button
              type="button"
              className="platform-token-action-btn"
              aria-pressed={isVisible}
              aria-label={toggleLabel}
              title={toggleLabel}
              onClick={handleToggleVisible}
            >
              {isVisible ? <EyeOff size={iconSize} aria-hidden="true" /> : <Eye size={iconSize} aria-hidden="true" />}
            </button>

            {showCopy ? (
              <button
                type="button"
                className="platform-token-action-btn"
                aria-label={copyLabel}
                title={copyTitle}
                data-copied={copyStatus === "copied" ? "" : undefined}
                data-failed={copyStatus === "failed" ? "" : undefined}
                onClick={(event) => void handleCopyToken(event)}
              >
                {copyStatus === "copied" ? (
                  <Check size={iconSize} aria-hidden="true" />
                ) : copyStatus === "failed" ? (
                  <AlertTriangle size={iconSize} aria-hidden="true" />
                ) : (
                  <Copy size={iconSize} aria-hidden="true" />
                )}
              </button>
            ) : null}
          </span>

          <span className="visually-hidden" role="status" aria-live="polite">
            {announcement}
          </span>
        </>
      ) : (
        <span className="platform-token-empty">{t("未生成")}</span>
      )}
    </div>
  );
}
