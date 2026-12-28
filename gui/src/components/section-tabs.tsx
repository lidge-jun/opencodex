/**
 * SectionTabs — a sticky strip of section links over a normally-scrolling page.
 *
 * These pages used to switch sections by swapping the panel, which meant only one section
 * existed at a time and the page could not be read by scrolling. Every section is rendered
 * here; the strip scrolls to one and stays pinned to the top so it is always reachable.
 *
 * The active tab follows the scroll position, so the strip reports where you are rather
 * than only where you last clicked.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { SECTION_TAB_SCROLL_LOCK_MS, sectionAnchorId, sectionAnchorPrefix } from "../section-anchors";

export interface SectionTabItem {
  id: string;
  label: string;
  /** Optional quiet suffix, such as a row count. */
  meta?: string;
}

export function SectionTabs({
  scope,
  items,
  ariaLabel,
  mobileReadingLine,
}: {
  scope: string;
  items: SectionTabItem[];
  ariaLabel: string;
  /** Optional offset for a shell with a mobile top bar above its section strip. */
  mobileReadingLine?: number;
}) {
  const [readingLine, setReadingLine] = useState(() => mobileReadingLine && window.matchMedia("(max-width: 760px)").matches ? mobileReadingLine : 72);
  useEffect(() => {
    if (!mobileReadingLine) return;
    const query = window.matchMedia("(max-width: 760px)");
    const update = () => setReadingLine(query.matches ? mobileReadingLine : 72);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [mobileReadingLine]);
  const [active, setActive] = useState(items[0]?.id ?? "");
  const activeId = items.some(item => item.id === active) ? active : (items[0]?.id ?? "");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  /** While set, scroll-spy ignores intermediate sections during smooth scroll-to-click. */
  const scrollLockRef = useRef<string | null>(null);
  const scrollLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearScrollLock = useCallback(() => {
    scrollLockRef.current = null;
    if (scrollLockTimerRef.current !== null) {
      clearTimeout(scrollLockTimerRef.current);
      scrollLockTimerRef.current = null;
    }
  }, []);

  /** Timeout path: drop the click lock and re-read the visible section. */
  const expireScrollLock = useCallback(() => {
    clearScrollLock();
    // If the user interrupted smooth scroll, the target may never cross the observer threshold —
    // without a resync `active` would stay on the clicked tab while another section is on screen.
    // Prefer the heading nearest the sticky-strip reading line (not only those with top <= 120),
    // so a destination that stopped mid-viewport still wins over an off-screen prior heading.
    let bestId: string | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const item of items) {
      const node = document.getElementById(sectionAnchorId(scope, item.id));
      if (!node) continue;
      const distance = Math.abs(node.getBoundingClientRect().top - readingLine);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestId = item.id;
      }
    }
    if (bestId) setActive(bestId);
  }, [clearScrollLock, items, scope, readingLine]);

  useEffect(() => () => clearScrollLock(), [clearScrollLock]);

  // Follow the scroll position. `rootMargin` biases the observer toward the top of the
  // viewport so the heading you are reading wins, not whatever is technically centred.
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const nodes = items
      .map(item => document.getElementById(sectionAnchorId(scope, item.id)))
      .filter((node): node is HTMLElement => node !== null);
    if (nodes.length === 0) return;

    const observer = new IntersectionObserver(
      entries => {
        const locked = scrollLockRef.current;
        if (locked) {
          const lockedNode = document.getElementById(sectionAnchorId(scope, locked));
          const lockedVisible = entries.some(entry => entry.isIntersecting && entry.target === lockedNode);
          if (lockedVisible) {
            clearScrollLock();
            setActive(locked);
          }
          return;
        }
        const visible = entries
          .filter(entry => entry.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (!visible) return;
        const id = visible.target.id.slice(sectionAnchorPrefix(scope).length);
        setActive(current => (current === id ? current : id));
      },
      { rootMargin: [String(-readingLine) + "px", "0px", "-60%", "0px"].join(" "), threshold: 0 },
    );
    for (const node of nodes) observer.observe(node);
    return () => observer.disconnect();
  }, [clearScrollLock, items, scope, readingLine]);

  const go = (id: string) => {
    setActive(id);
    const target = document.getElementById(sectionAnchorId(scope, id));
    if (!target) {
      clearScrollLock();
      return;
    }
    scrollLockRef.current = id;
    if (scrollLockTimerRef.current !== null) clearTimeout(scrollLockTimerRef.current);
    scrollLockTimerRef.current = setTimeout(expireScrollLock, SECTION_TAB_SCROLL_LOCK_MS);
    // `scroll-margin-top` on the target keeps the heading clear of the pinned strip.
    target.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (items.length === 0 || event.altKey || event.ctrlKey || event.metaKey) return;
    let nextIndex: number;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % items.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + items.length) % items.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = items.length - 1;
    else return;

    event.preventDefault();
    const nextItem = items[nextIndex];
    if (!nextItem) return;
    go(nextItem.id);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <div
      className="page-tabs section-tabs"
      role="tablist"
      aria-label={ariaLabel}
    >
      {items.map((item, index) => (
        <button
          key={item.id}
          ref={node => { tabRefs.current[index] = node; }}
          type="button"
          role="tab"
          aria-selected={activeId === item.id}
          aria-controls={sectionAnchorId(scope, item.id)}
          tabIndex={activeId === item.id ? 0 : -1}
          className={`page-tab${activeId === item.id ? " page-tab--active" : ""}`}
          onClick={() => go(item.id)}
          onKeyDown={event => handleKeyDown(event, index)}
        >
          {item.label}
          {item.meta ? <span className="section-tab-meta">{item.meta}</span> : null}
        </button>
      ))}
    </div>
  );
}
