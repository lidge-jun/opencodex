import { useEffect, type RefObject } from "react";

interface FocusableTarget {
  focus?: () => void;
  isConnected?: boolean;
}

function isBodyOrRoot(element: Element | null): boolean {
  return element === null || element === document.body || element === document.documentElement;
}

/**
 * Manages native `<dialog>` modal opening, initial focus placement (moving past any
 * `.modal-backdrop-dismiss` control), unmount closing, and safe focus restoration.
 *
 * Focus is restored on unmount ONLY if focus is still inside the closing dialog or fell
 * back to `document.body`/`document.documentElement`, so intentional post-confirm focus
 * transitions (such as moving focus to a newly opened detail heading) are never stolen.
 */
export function useManagedDialog(
  dialogRef: RefObject<HTMLDialogElement | null>,
  initialFocusRef: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    const active = document.activeElement;
    const candidate = active && !isBodyOrRoot(active) ? (active as unknown as FocusableTarget) : null;
    const previousFocus = candidate && typeof candidate.focus === "function" ? candidate : null;
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    initialFocusRef.current?.focus();
    return () => {
      const currentActive = document.activeElement;
      const shouldRestore = isBodyOrRoot(currentActive) || (dialog !== null && currentActive !== null && dialog.contains(currentActive));
      if (dialog?.open) dialog.close();
      if (shouldRestore && previousFocus?.isConnected) previousFocus.focus?.();
    };
  }, [dialogRef, initialFocusRef]);
}
