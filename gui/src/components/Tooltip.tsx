import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { cn } from "../lib/class-names";

/* Hover/focus tooltip — styled replacement for the native `title` attribute. */
export function Tooltip({ content, children, side = "top", maxWidth = 280, as: Trigger = "button", triggerClassName, triggerStyle }: {
  content: ReactNode;
  children: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  maxWidth?: number;
  as?: "button" | "span";
  triggerClassName?: string;
  triggerStyle?: CSSProperties;
}) {
  const [open, setOpen] = useState(false);
  const [fixedStyle, setFixedStyle] = useState<CSSProperties | null>(null);
  const tipId = useId();
  const timer = useRef<number | null>(null);
  const triggerRef = useRef<HTMLElement>(null);
  const bubbleRef = useRef<HTMLSpanElement>(null);

  const show = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(true), 150);
  };
  const hide = () => {
    if (timer.current !== null) { window.clearTimeout(timer.current); timer.current = null; }
    setOpen(false);
    setFixedStyle(null);
  };
  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);

  // Fixed positioning escapes ancestor overflow:hidden/auto clipping while keeping the
  // bubble inside the trigger subtree for existing DOM queries and ARIA wiring.
  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      const trigger = triggerRef.current;
      const bubble = bubbleRef.current;
      if (!trigger || !bubble) return;
      const rect = trigger.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;
      const gap = 8;
      const pad = 8;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const effectiveMaxWidth = Math.min(maxWidth, Math.max(120, vw - pad * 2));
      const bw = Math.min(bubble.offsetWidth || effectiveMaxWidth, effectiveMaxWidth);
      const bh = bubble.offsetHeight || 32;
      let top = rect.top - bh - gap;
      let left = rect.left + rect.width / 2 - bw / 2;
      if (side === "top") {
        if (top < pad && rect.bottom + bh + gap <= vh - pad) top = rect.bottom + gap;
      } else if (side === "bottom") {
        top = rect.bottom + gap;
        if (top + bh > vh - pad && rect.top - bh - gap >= pad) top = rect.top - bh - gap;
      } else if (side === "left") {
        top = rect.top + rect.height / 2 - bh / 2;
        left = rect.left - bw - gap;
        if (left < pad && rect.right + bw + gap <= vw - pad) left = rect.right + gap;
      } else if (side === "right") {
        top = rect.top + rect.height / 2 - bh / 2;
        left = rect.right + gap;
        if (left + bw > vw - pad && rect.left - bw - gap >= pad) left = rect.left - bw - gap;
      }
      left = Math.max(pad, Math.min(left, vw - bw - pad));
      top = Math.max(pad, Math.min(top, vh - bh - pad));
      setFixedStyle(prev => {
        if (prev?.top === top && prev?.left === left && prev?.maxWidth === effectiveMaxWidth) return prev;
        return { position: "fixed", top, left, right: "auto", bottom: "auto", transform: "none", maxWidth: effectiveMaxWidth };
      });
    };
    position();
    window.addEventListener("scroll", position, true);
    window.addEventListener("resize", position);
    return () => {
      window.removeEventListener("scroll", position, true);
      window.removeEventListener("resize", position);
    };
  }, [open, side, maxWidth]);

  return (
    <Trigger
      ref={triggerRef as never}
      {...(Trigger === "button" ? { type: "button" } : { tabIndex: 0 })}
      className={cn("ocx-tooltip", triggerClassName)}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
      onKeyDown={event => {
        if (event.key === "Escape") hide();
      }}
      aria-describedby={open ? tipId : undefined}
      style={{ display: "inline", border: 0, background: "transparent", padding: 0, margin: 0, color: "inherit", font: "inherit", cursor: "inherit", ...triggerStyle }}
    >
      {children}
      {open && (
        <span
          ref={bubbleRef}
          id={tipId}
          className={`ocx-tooltip-bubble ocx-tooltip-bubble--${side}`}
          role="tooltip"
          style={{ maxWidth: `min(${maxWidth}px, calc(100vw - 16px))`, ...fixedStyle }}
        >
          {content}
        </span>
      )}
    </Trigger>
  );
}
