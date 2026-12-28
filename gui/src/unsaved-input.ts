/**
 * Could an automatic reload throw away something the user entered?
 *
 * Drafts live in the state of many components, so this does not ask each of them. Any use of a
 * control on a page, or in a dialog, counts as unsaved until that page or dialog is gone, because
 * its draft is gone with it. A control that saved at once is counted as well. The only cost is that
 * the page waits for the user to refresh it.
 */
const CONTROL = "button,input,textarea,select,[contenteditable],[draggable=\"true\"],"
  + "[role=\"switch\"],[role=\"checkbox\"],[role=\"radio\"],[role=\"option\"],[role=\"slider\"],[role=\"spinbutton\"],"
  + "[role=\"textbox\"],[role=\"combobox\"],[role^=\"menuitem\"]";
/** Text the user types counts wherever it is, except on surfaces that declare they hold no draft. */
const TEXT = "input,textarea,[contenteditable],[role=\"textbox\"]";
const NO_DRAFT = "[data-draft-neutral]";
/** Buttons and links here navigate or act at once; they never add to a draft. */
const NEUTRAL = "#app-sidebar,.mobile-topbar,nav,a[href],[role=\"tab\"]";
const DIALOG = "dialog,[role=\"dialog\"],[role=\"alertdialog\"]";
const PAGE = ".main-inner";
const EDIT_EVENTS = ["input", "change", "click", "pointerdown", "drop", "paste"] as const;

const touched = new Set<Element>();

function noteEdit(event: Event): void {
  const target = event.target as Partial<Element> | null;
  if (typeof target?.closest !== "function") return;
  const control = target.closest(CONTROL);
  if (!control || control.closest(NO_DRAFT)) return;
  if (control.closest(NEUTRAL)) {
    // The menu search lives in the sidebar, which outlasts every page: hold the field itself.
    if (control.matches(TEXT)) touched.add(control);
    return;
  }
  // A dialog or a menu can sit outside the page and still feed the page's draft: hold both.
  const dialog = control.closest(DIALOG);
  if (dialog) touched.add(dialog);
  touched.add(control.closest(PAGE + " > *") ?? document.querySelector(PAGE + " > :last-child") ?? document.body);
}

function noteKey(event: KeyboardEvent): void {
  if (event.key !== "Tab" && event.key !== "Escape") noteEdit(event);
}

export function installUnsavedInputTracking(): void {
  for (const type of EDIT_EVENTS) document.addEventListener(type, noteEdit, true);
  document.addEventListener("keydown", noteKey, true);
}

export function hasUnsavedInput(): boolean {
  for (const element of touched) if (!element.isConnected) touched.delete(element);
  return touched.size > 0;
}

export function resetUnsavedInputForTests(): void {
  touched.clear();
}
