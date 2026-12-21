const MOBILE_TOUCH_MEDIA = "(hover: none) and (pointer: coarse)";
const GESTURE_EVENTS = ["gesturestart", "gesturechange", "gestureend"] as const;
const LISTENER_OPTIONS: AddEventListenerOptions = { passive: false };

type WebKitTouchEvent = TouchEvent & {
  scale?: number;
};

function preventGesture(event: Event): void {
  event.preventDefault();
}

function preventMultiTouch(event: TouchEvent): void {
  const touchEvent = event as WebKitTouchEvent;
  if (event.touches.length > 1 || (typeof touchEvent.scale === "number" && touchEvent.scale !== 1)) {
    event.preventDefault();
  }
}

/**
 * Disables pinch-to-zoom gestures on primary-touch mobile/tablet devices only,
 * leaving desktop browsers (mouse wheel, keyboard zoom, trackpad pinch) unrestricted.
 */
export function installMobileZoomLock(): () => void {
  if (
    typeof window === "undefined" ||
    typeof document === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return () => {};
  }

  const mobileTouchQuery = window.matchMedia(MOBILE_TOUCH_MEDIA);
  let attached = false;

  const attach = () => {
    if (attached) {
      return;
    }
    for (const type of GESTURE_EVENTS) {
      document.addEventListener(type, preventGesture, LISTENER_OPTIONS);
    }
    document.addEventListener("touchstart", preventMultiTouch, LISTENER_OPTIONS);
    document.addEventListener("touchmove", preventMultiTouch, LISTENER_OPTIONS);
    attached = true;
  };

  const detach = () => {
    if (!attached) {
      return;
    }
    for (const type of GESTURE_EVENTS) {
      document.removeEventListener(type, preventGesture, LISTENER_OPTIONS);
    }
    document.removeEventListener("touchstart", preventMultiTouch, LISTENER_OPTIONS);
    document.removeEventListener("touchmove", preventMultiTouch, LISTENER_OPTIONS);
    attached = false;
  };

  const sync = () => {
    if (mobileTouchQuery.matches) {
      attach();
    } else {
      detach();
    }
  };

  sync();

  if (typeof mobileTouchQuery.addEventListener === "function") {
    mobileTouchQuery.addEventListener("change", sync);
    return () => {
      mobileTouchQuery.removeEventListener("change", sync);
      detach();
    };
  }

  mobileTouchQuery.addListener(sync);
  return () => {
    mobileTouchQuery.removeListener(sync);
    detach();
  };
}
