import { useCallback, useEffect, useRef, useState } from "react";
import { hostOs } from "./lib/desktop-shell";
import {
  accumulateWheel,
  applyWebviewZoom,
  readSavedZoom,
  stepZoom,
  writeSavedZoom,
  ZOOM_MAX,
  ZOOM_MIN,
  zoomKeyAction,
  zoomPercent,
  type ZoomAction,
} from "./lib/desktop-zoom";

export function useDesktopZoom(
  { managed }: { managed: boolean },
): { zoom: number; percent: number; canZoomIn: boolean; canZoomOut: boolean; step: (action: ZoomAction) => void } {
  const [zoom, setZoom] = useState(readSavedZoom);
  const step = useCallback((action: ZoomAction) => setZoom((current) => stepZoom(current, action)), []);
  const wheelDistance = useRef(0);

  // Updaters may run without a commit, so the side effects follow the render instead.
  useEffect(() => {
    if (!managed) return;
    void applyWebviewZoom(zoom);
    writeSavedZoom(zoom);
  }, [managed, zoom]);

  useEffect(() => {
    if (!managed) return;
    const os = hostOs();
    const onKey = (event: KeyboardEvent) => {
      const action = zoomKeyAction(event, os);
      if (!action) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      step(action);
    };
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      // Without this the webview would also apply its own pinch zoom under the dashboard's.
      event.preventDefault();
      event.stopImmediatePropagation();
      const next = accumulateWheel(wheelDistance.current, event.deltaY);
      wheelDistance.current = next.accumulated;
      if (next.action) step(next.action);
    };
    // The legacy event the polyfill listens to. It may fire beside `wheel`, so it is silenced here
    // and never counted: one gesture is one step.
    const silenceLegacyWheel = (event: Event) => {
      if (!(event as WheelEvent).ctrlKey) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, { capture: true });
    window.addEventListener("wheel", onWheel, { capture: true, passive: false });
    window.addEventListener("mousewheel", silenceLegacyWheel, { capture: true, passive: false });
    return () => {
      window.removeEventListener("keydown", onKey, { capture: true });
      window.removeEventListener("wheel", onWheel, { capture: true });
      window.removeEventListener("mousewheel", silenceLegacyWheel, { capture: true });
    };
  }, [managed, step]);

  return { zoom, percent: zoomPercent(zoom), canZoomIn: zoom < ZOOM_MAX, canZoomOut: zoom > ZOOM_MIN, step };
}
