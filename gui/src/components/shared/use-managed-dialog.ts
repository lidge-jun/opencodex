import { useEffect, type RefObject } from "react";

interface FocusableTarget {
  focus?: () => void;
  isConnected?: boolean;
}

function isBodyOrRoot(element: Element | null): boolean {
  return element === null || element === document.body || element === document.documentElement;
}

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
