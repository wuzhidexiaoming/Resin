import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import type { ToastItem } from "../../hooks/useToast";
import { useI18n } from "../../i18n";

interface ToastContainerProps {
    toasts: ToastItem[];
    onDismiss: (id: number) => void;
}

const supportsPopover =
    typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;

export function ToastContainer({ toasts, onDismiss }: ToastContainerProps) {
    const { t } = useI18n();
    const containerRef = useRef<HTMLDivElement | null>(null);
    const latestToastId = toasts.length > 0 ? toasts[toasts.length - 1].id : null;

    useLayoutEffect(() => {
        const el = containerRef.current;
        if (!supportsPopover || !el || toasts.length === 0) {
            return;
        }
        try {
            if (el.matches(":popover-open")) {
                el.hidePopover();
            }
            el.showPopover();
        } catch {
            // Fall back to fixed z-index stacking when popover invocation fails.
        }
        return () => {
            try {
                if (el.matches(":popover-open")) {
                    el.hidePopover();
                }
            } catch {
                // Ignore teardown errors when the node is already hidden or detached.
            }
        };
    }, [latestToastId, toasts.length]);

    if (toasts.length === 0) {
        return null;
    }

    return createPortal(
        <div
            ref={containerRef}
            popover={supportsPopover ? "manual" : undefined}
            className="toast-container"
            aria-live="polite"
        >
            {toasts.map((toast) => (
                <div
                    key={toast.id}
                    className={`toast-item toast-${toast.tone}${toast.exiting ? " toast-exit" : ""}`}
                >
                    <span className="toast-text">{t(toast.text)}</span>
                    <button
                        type="button"
                        className="toast-close"
                        aria-label={t("关闭")}
                        onClick={() => onDismiss(toast.id)}
                    >
                        <X size={14} />
                    </button>
                </div>
            ))}
        </div>,
        document.body,
    );
}
