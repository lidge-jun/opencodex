import { useEffect, useRef, type RefObject } from "react";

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
