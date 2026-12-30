import type { CustomLayerDto } from "../../pages/codex-set-prompt";

export const MAX_LAYERS = 32;
export const MAX_TITLE_CHARS = 80;
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_COMPOSED_BYTES = 128 * 1024;

export function utf8Length(value: string): number {
  let bytes = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

// Tabs and CRLF are normalized rather than rejected - four spaces and LF.
export function normalizeBody(body: string): string {
  return body.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\t/g, "    ");
}

interface CharacterFinding { position: number }

// Control characters other than newline cannot be encoded safely, and neither can an unpaired surrogate: it is
// not a Unicode scalar value, so it has no UTF-8 encoding at all.
export function findInvalidCharacter(body: string): CharacterFinding | null {
  let position = 0;
  for (const ch of body) {
    const cp = ch.codePointAt(0)!;
    if (ch !== "\n" && (cp < 0x20 || cp === 0x7f)) return { position };
    // `for...of` yields a lone surrogate as its own unit; a valid pair arrives
    // already combined, above 0xffff.
    if (cp >= 0xd800 && cp <= 0xdfff) return { position };
    position += 1;
  }
  return null;
}

type DraftProblem =
  | { kind: "title-empty" }
  | { kind: "title-too-long"; length: number }
  | { kind: "title-multiline" }
  | { kind: "body-too-large"; bytes: number }
  | { kind: "composed-too-large"; bytes: number }
  | { kind: "invalid-character"; position: number };

export interface Draft {
  id: string | null;
  title: string;
  body: string;
  enabled: boolean;
}

export function validateDraft(draft: Draft, others: readonly CustomLayerDto[]): DraftProblem | null {
  const title = draft.title;
  if (title.trim().length === 0) return { kind: "title-empty" };
  if (title.length > MAX_TITLE_CHARS) return { kind: "title-too-long", length: title.length };
  if (/[\r\n]/.test(title)) return { kind: "title-multiline" };

  const body = normalizeBody(draft.body);
  const bodyBytes = utf8Length(body);
  if (bodyBytes > MAX_BODY_BYTES) return { kind: "body-too-large", bytes: bodyBytes };

  const invalid = findInvalidCharacter(body);
  if (invalid) return { kind: "invalid-character", position: invalid.position };

  // Composed size is what the projection will actually be: this draft plus every
  // OTHER enabled layer, which is why an edit can overflow while a new layer of
  // the same size would not.
  const composed = [
    ...others.filter(l => l.enabled && l.id !== draft.id).map(l => l.body),
    ...(draft.enabled ? [body] : []),
  ].join("\n\n");
  const composedBytes = utf8Length(composed);
  if (composedBytes > MAX_COMPOSED_BYTES) return { kind: "composed-too-large", bytes: composedBytes };

  return null;
}

/** Six lowercase alphanumerics, matching the route and the store. */
export function newLayerId(taken: readonly CustomLayerDto[]): string {
  const used = new Set(taken.map(l => l.id));
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  for (;;) {
    let id = "";
    for (let i = 0; i < 6; i += 1) id += alphabet[Math.floor(Math.random() * alphabet.length)];
    if (!used.has(id)) return id;
  }
}

export function composeBodies(layers: readonly CustomLayerDto[]): string {
  return layers.filter(l => l.enabled).map(l => l.body).join("\n\n");
}

const UNDO_WINDOW_MS = 10_000;
let undoWindowMsForTests: number | null = null;

/** A regression should not have to burn ten real seconds. */
export function setUndoWindowMsForTests(ms: number | null): void {
  undoWindowMsForTests = ms;
}

export function undoWindowMs(): number {
  return undoWindowMsForTests ?? UNDO_WINDOW_MS;
}

/** Order is composition order, so a move is a reorder of the whole list. */
export function moveLayer(layers: readonly CustomLayerDto[], id: string, delta: -1 | 1): CustomLayerDto[] {
  const next = [...layers];
  const from = next.findIndex(l => l.id === id);
  if (from === -1) return next;
  const to = from + delta;
  if (to < 0 || to >= next.length) return next;
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}
