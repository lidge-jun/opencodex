import { useEffect, useRef, type RefObject } from "react";
import { isTopmostOverlayLayer } from "../overlay-layers";

export function useElementKeyDown<T extends EventTarget>(
  targetRef: RefObject<T | null> | null | undefined,
  onKeyDown: (event: KeyboardEvent) => void,
  enabled = true,
): void {
  const handlerRef = useRef(onKeyDown);
  useEffect(() => {
    handlerRef.current = onKeyDown;
  });

  useEffect(() => {
    if (!enabled || targetRef === undefined) return;
    const node = targetRef === null ? document : targetRef.current;
    if (!node) return;
    const listener = (event: Event) => handlerRef.current(event as KeyboardEvent);
    node.addEventListener("keydown", listener);
    return () => node.removeEventListener("keydown", listener);
  }, [enabled, targetRef]);
}

export function useOverlayEscape(
  onEscape: () => void,
  enabled = true,
): RefObject<HTMLDivElement | null> {
  const overlayRef = useRef<HTMLDivElement>(null);
  useElementKeyDown(null, event => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    if (!isTopmostOverlayLayer(overlayRef.current)) return;
    event.preventDefault();
    onEscape();
  }, enabled);
  return overlayRef;
}
