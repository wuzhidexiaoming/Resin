import { useLayoutEffect, useRef, type PointerEvent, type ReactNode, type SyntheticEvent } from "react";
import { cn } from "../../lib/cn";

export type OverlayDialogProps = {
  open: boolean;
  onClose: () => void;
  dismissable?: boolean;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  panelClassName?: string;
  children: ReactNode;
};

type InternalOverlayDialogProps = OverlayDialogProps & {
  variant: "drawer" | "modal";
};

function OverlayDialog({
  open,
  onClose,
  dismissable = true,
  ariaLabel,
  ariaLabelledBy,
  panelClassName,
  variant,
  children,
}: InternalOverlayDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const unmountingRef = useRef(false);
  const pressedOutsideRef = useRef(false);

  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) {
      return;
    }

    unmountingRef.current = false;
    if (!dialog.open) {
      dialog.showModal();
    }

    return () => {
      unmountingRef.current = true;
      if (dialog.open) {
        dialog.close();
      }
    };
  }, [open]);

  if (!open) {
    return null;
  }

  const isOutsidePanel = (event: PointerEvent<HTMLDialogElement>): boolean => {
    const dialog = dialogRef.current;
    const panel = panelRef.current;
    if (!dialog || !panel || event.target !== dialog) {
      return false;
    }
    const rect = panel.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  };

  const handleCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    if (!dismissable) {
      event.preventDefault();
    }
  };

  const handleNativeClose = () => {
    if (!unmountingRef.current) {
      onCloseRef.current();
    }
  };

  const handlePointerDown = (event: PointerEvent<HTMLDialogElement>) => {
    pressedOutsideRef.current = dismissable && isOutsidePanel(event);
  };

  const handlePointerUp = (event: PointerEvent<HTMLDialogElement>) => {
    const shouldClose = pressedOutsideRef.current && dismissable && isOutsidePanel(event);
    pressedOutsideRef.current = false;
    if (shouldClose) {
      onCloseRef.current();
    }
  };

  const handlePointerCancel = () => {
    pressedOutsideRef.current = false;
  };

  return (
    <dialog
      ref={dialogRef}
      className={cn("app-dialog", variant === "drawer" ? "app-dialog-drawer" : "app-dialog-modal")}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      onCancel={handleCancel}
      onClose={handleNativeClose}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
    >
      <section
        ref={panelRef}
        className={cn("card", variant === "drawer" ? "drawer-panel" : "modal-card", panelClassName)}
      >
        {children}
      </section>
    </dialog>
  );
}

export function Drawer(props: OverlayDialogProps) {
  return <OverlayDialog variant="drawer" {...props} />;
}

export function Modal(props: OverlayDialogProps) {
  return <OverlayDialog variant="modal" {...props} />;
}
