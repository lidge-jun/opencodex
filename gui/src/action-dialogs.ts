// In-page replacements for confirm/alert/prompt: wry/WKWebView does not implement those WKUIDelegate panels.
import { getActiveLocale, type Locale } from "./i18n/translation-context";
import { getCatalogOrFallback, getLoadedCatalog, loadLocaleCatalog } from "./i18n/loader";

/** Keeps element ids unique when two dialogs are opened in one document. */
let dialogSequence = 0;

interface ConfirmActionOptions {
  /** The question. Blank lines separate paragraphs, the way `confirm()` rendered them. */
  message: string;
  /** Label of the accepting button. Defaults to the shared OK label. */
  confirmLabel?: string;
  /** `danger` marks an action that destroys, interrupts or disconnects something. */
  tone?: "default" | "danger";
  signal?: AbortSignal;
  /** Replacement focus target if the original trigger was removed while the dialog was open. */
  restoreFocusFallback?: (previouslyFocused: HTMLElement | null) => HTMLElement | null;
  locale?: Locale;
}

interface RequestTextValueOptions {
  /** Field label — the string the platform `prompt()` showed above its input. */
  message: string;
  /** Pre-filled value, matching `prompt()`'s second argument. */
  initialValue?: string;
  /** Label of the accepting button. Defaults to the shared Save label. */
  confirmLabel?: string;
  /** Longest accepted value, when the route states one. */
  maxLength?: number;
  validate?: (value: string) => string | null;
  /** Withdraws the question; see `ConfirmActionOptions.signal`. */
  signal?: AbortSignal;
  /** Overrides the active locale; see `ConfirmActionOptions.locale`. */
  locale?: Locale;
}

/** Renders a multi-paragraph consent message as separate paragraphs. */
function paragraphsOf(message: string): string[] {
  const paragraphs = message.split(/\n{2,}/).map(part => part.trim()).filter(part => part.length > 0);
  return paragraphs.length > 0 ? paragraphs : [message];
}

interface ModalShell<T> {
  form: HTMLFormElement;
  bodyId: string;
  /** Resolves the dialog exactly once, restoring focus to whatever opened it. */
  finish: (value: T) => void;
}

function openModal<T>(
  locale: Locale,
  cancelValue: T,
  resolve: (value: T) => void,
  signal?: AbortSignal,
  restoreFocusFallback?: (previouslyFocused: HTMLElement | null) => HTMLElement | null,
): ModalShell<T> {
  if (!getLoadedCatalog(locale)) void loadLocaleCatalog(locale).catch(() => {});
  const messages = getCatalogOrFallback(locale);
  const id = `opencodex-action-dialog-${++dialogSequence}`;
  const active = document.activeElement as { focus?: unknown; isConnected?: boolean } | null;
  const previouslyFocused = typeof active?.focus === "function" ? (active as HTMLElement) : null;
  let settled = false;

  const dialog = document.createElement("dialog");
  dialog.id = id;
  dialog.className = "modal-overlay";
  dialog.setAttribute("aria-labelledby", `${id}-body`);

  const backdrop = document.createElement("button");
  backdrop.type = "button";
  backdrop.className = "modal-backdrop-dismiss";
  backdrop.tabIndex = -1;
  backdrop.setAttribute("aria-label", messages["common.close"]);

  const form = document.createElement("form");
  form.className = "modal-card";

  const finish = (value: T): void => {
    if (settled) return;
    settled = true;
    window.removeEventListener("hashchange", dismissOnNavigation);
    window.removeEventListener("popstate", dismissOnNavigation);
    document.removeEventListener("keydown", dismissOnEscape);
    signal?.removeEventListener("abort", dismissOnNavigation);
    // The caller is answered whatever the teardown does. A dialog left connected is a
    // cosmetic fault; a promise that never settles hangs the handler that awaited it.
    const focusWasInDialog = dialog.contains(document.activeElement);
    try {
      if (dialog.open && typeof dialog.close === "function") dialog.close();
      dialog.remove();
      // Only when the trigger is still in the document: a dismissal that removed the row
      // the button lived on would otherwise throw on the way out.
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
      else if (focusWasInDialog) {
        const fallback = restoreFocusFallback?.(previouslyFocused);
        if (fallback?.isConnected) fallback.focus();
      }
    } finally {
      resolve(value);
    }
  };

  function dismissOnNavigation(): void {
    finish(cancelValue);
  }

  function dismissOnEscape(event: KeyboardEvent): void {
    if (event.key === "Escape") finish(cancelValue);
  }

  backdrop.addEventListener("click", () => finish(cancelValue));
  // A native <dialog> fires "cancel" on Escape and would close without an answer.
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    finish(cancelValue);
  });
  window.addEventListener("hashchange", dismissOnNavigation);
  window.addEventListener("popstate", dismissOnNavigation);
  signal?.addEventListener("abort", dismissOnNavigation);

  dialog.append(backdrop, form);
  document.body.append(dialog);
  if (typeof dialog.showModal === "function") {
    dialog.showModal();
  } else {
    dialog.setAttribute("open", "");
    document.addEventListener("keydown", dismissOnEscape);
  }

  return { form, bodyId: `${id}-body`, finish };
}

/** Appends the message paragraphs and returns the element that names the dialog. */
function appendMessage(form: HTMLFormElement, bodyId: string, message: string, tag = "div"): HTMLElement {
  const body = document.createElement(tag);
  body.id = bodyId;
  for (const paragraph of paragraphsOf(message)) {
    const element = document.createElement("p");
    element.className = "modal-desc";
    element.textContent = paragraph;
    body.append(element);
  }
  form.append(body);
  return body;
}

export function confirmAction(options: ConfirmActionOptions): Promise<boolean> {
  const locale = options.locale ?? getActiveLocale();
  const messages = getCatalogOrFallback(locale);
  const danger = options.tone === "danger";

  return new Promise<boolean>((resolve) => {
    // Already withdrawn: answer without ever drawing the question.
    if (options.signal?.aborted) { resolve(false); return; }
    const { form, bodyId, finish } = openModal<boolean>(locale, false, resolve, options.signal, options.restoreFocusFallback);
    appendMessage(form, bodyId, options.message);

    const actions = document.createElement("div");
    actions.className = "modal-actions";

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn btn-ghost";
    cancel.textContent = messages["common.cancel"];
    cancel.addEventListener("click", () => finish(false));

    const accept = document.createElement("button");
    accept.type = "submit";
    accept.className = danger ? "btn btn-danger" : "btn btn-primary";
    accept.textContent = options.confirmLabel ?? messages["common.ok"];

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      finish(true);
    });

    actions.append(cancel, accept);
    form.append(actions);
    // A destructive action does not get to be the thing Enter reaches first.
    queueMicrotask(() => (danger ? cancel : accept).focus());
  });
}

export function requestTextValue(options: RequestTextValueOptions): Promise<string | null> {
  const locale = options.locale ?? getActiveLocale();
  const messages = getCatalogOrFallback(locale);

  return new Promise<string | null>((resolve) => {
    if (options.signal?.aborted) { resolve(null); return; }
    const { form, bodyId, finish } = openModal<string | null>(locale, null, resolve, options.signal);
    const input = document.createElement("input");
    const inputId = `${bodyId}-input`;
    // A real <label for> rather than aria-describedby: the message IS the field's name, and
    // the platform prompt() showed it the same way.
    const label = appendMessage(form, bodyId, options.message, "label");
    label.className = "field-label";
    label.setAttribute("for", inputId);

    input.id = inputId;
    input.className = "input";
    input.type = "text";
    input.value = options.initialValue ?? "";
    input.spellcheck = false;
    input.autocapitalize = "none";
    if (options.maxLength !== undefined) input.maxLength = options.maxLength;

    // Mounted up front so role="alert" has a stable target, and kept empty while hidden so
    // the two halves of "there is no error" cannot drift apart — same rule as the
    // admin-token dialog's notice.
    const validationError = document.createElement("div");
    const errorId = `${bodyId}-error`;
    validationError.id = errorId;
    validationError.className = "notice notice-err";
    validationError.setAttribute("role", "alert");
    validationError.hidden = true;

    const setValidationError = (text: string | null): void => {
      validationError.textContent = text ?? "";
      validationError.hidden = text === null;
      if (text === null) {
        input.removeAttribute("aria-invalid");
        input.removeAttribute("aria-describedby");
      } else {
        input.setAttribute("aria-invalid", "true");
        input.setAttribute("aria-describedby", errorId);
      }
    };

    const actions = document.createElement("div");
    actions.className = "modal-actions";

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn btn-ghost";
    cancel.textContent = messages["common.cancel"];
    cancel.addEventListener("click", () => finish(null));

    const accept = document.createElement("button");
    accept.type = "submit";
    accept.className = "btn btn-primary";
    accept.textContent = options.confirmLabel ?? messages["common.save"];

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const entered = input.value;
      const rejection = options.validate?.(entered) ?? null;
      setValidationError(rejection);
      if (rejection !== null) {
        // The dialog stays open and nothing is sent: a rejected value is not an answer.
        accept.disabled = true;
        input.focus();
        return;
      }
      finish(entered);
    });

    // Re-enable on the next edit rather than on a timer, so the button state always
    // describes the value currently in the field.
    input.addEventListener("input", () => {
      if (accept.disabled) accept.disabled = false;
      if (!validationError.hidden) setValidationError(null);
    });

    actions.append(cancel, accept);
    form.append(input, validationError, actions);
    queueMicrotask(() => input.focus());
  });
}
