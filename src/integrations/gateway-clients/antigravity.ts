/**
 * Antigravity 2.30+ reads ~/.gemini/config/config.json; 2.15–2.29 reads ~/.antigravity/settings.json.
 * Field facts and the stash-and-restore idea follow Magpie (MIT, (c) yetone), internal/agent/antigravity.go.
 */
import { dirname, join } from "node:path";
import { editableText } from "../../lib/editable-text";
import {
  GATEWAY_PLACEHOLDER_KEY, adminGatewayOverride, dropStash, envGatewayOverride, mkdirTracked, normalizeUrl,
  assertClientSize, checkedClientDestination, clientRefusal, inspectClientFile, inspectStashPresence, isRestoreFile, mutateClient,
  readClientFile, readStash, removeCreatedClientFile, rmdirsIfEmpty, sha256, writeClientFile, writeStash, type ClientFile,
} from "./io";
import { GATEWAY_NOTE_TEXT, gatewayNote, type GatewayClientConnector, type GatewayClientContext, type GatewayClientResult, type GatewayClientSafetyStatus, type GatewayNoteCode, type GatewayTarget } from "./types";

type Json = Record<string, unknown>;
interface Prior { present: boolean; value?: unknown }
interface Written { written: { gateway: unknown; defaultModelId: string | null }; writtenSha256: string }
/**
 * `written`/`writtenSha256` is the last state known to be on disk; `pending` is a write that may or may not
 * have landed, journaled before it starts so an interrupted or failed write still leaves both recognisable.
 * `pathWiseOnly`: the user edited the file while connected, so disconnect never restores the old bytes.
 */
interface Stash extends Written {
  version: 1;
  path: string;
  resolvedPath?: string;
  originalBytes: string | null;
  createdDirs: string[];
  prior: { gateway: Prior; defaultModelId: Prior; list: Prior; modelsPresent: boolean };
  pending?: Written;
  pathWiseOnly?: true;
  restoredSha256?: string;
}
const statesOf = (stash: Stash): Written[] => [stash, ...(stash.pending ? [stash.pending] : [])];

const ID = "antigravity";
const BOM = String.fromCharCode(0xfeff);
const settingsPaths = (ctx: GatewayClientContext) => [
  join(ctx.home, ".gemini", "config", "config.json"),
  join(ctx.home, ".antigravity", "settings.json"),
];
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const same = (a: unknown, b: unknown) => Bun.deepEquals(a, b, true);
const prior = (o: Json | undefined, k: string): Prior => o && k in o ? { present: true, value: o[k] } : { present: false };

interface Parsed { doc: Json; indent: string | number | undefined; eol: string; trailing: boolean; bom: boolean }
/** A note code instead of a parse when the file cannot be round-tripped. */
function parseSettings(bytes: Buffer | null): Parsed | GatewayNoteCode {
  if (!bytes) return { doc: {}, indent: 2, eol: "\n", trailing: true, bom: false };
  let text: string;
  try { text = editableText(bytes, "settings"); } catch { return "settings-not-utf8"; }
  const bom = text.startsWith(BOM);
  if (bom) text = text.slice(1);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let doc: unknown = {};
  if (text.trim() !== "") {
    try { doc = JSON.parse(text); } catch {
      return "settings-not-json";
    }
  }
  if (!isObj(doc)) return "settings-not-object";
  const m = /\n([ \t]+)\S/.exec(text);
  const indent = m ? m[1] : text.trim().includes("\n") || text.trim().length <= 2 ? 2 : undefined;
  return { doc, indent, eol, trailing: text === "" || /\n\s*$/.test(text), bom };
}

function serialize(p: Parsed): Buffer {
  let text = JSON.stringify(p.doc, null, p.indent);
  if (p.eol === "\r\n") text = text.replace(/\n/g, "\r\n");
  return Buffer.from((p.bom ? BOM : "") + text + (p.trailing ? p.eol : ""));
}

function ours(gw: unknown, target?: GatewayTarget): "match" | "other-url" | "no" {
  if (!isObj(gw) || gw.enabled !== true) return "no";
  if (target && normalizeUrl(gw.url) === normalizeUrl(target.url)) return "match";
  if (!target) return gw.apiKey === GATEWAY_PLACEHOLDER_KEY ? "match" : "no";
  return gw.apiKey === GATEWAY_PLACEHOLDER_KEY ? "other-url" : "no";
}

function status(ctx: GatewayClientContext, target?: GatewayTarget): GatewayClientSafetyStatus {
  const settings = settingsPaths(ctx).map(path => {
    const file = inspectClientFile(ctx, path);
    const parsed = parseSettings(file?.bytes ?? null);
    const gw = typeof parsed === "string" ? undefined : parsed.doc.gateway;
    return { path, file, parsed, match: ours(gw, target) };
  });
  const hasRecord = inspectStashPresence(ctx, ID);
  let pending = false;
  let unavailableEvidence = false;
  try {
    pending = [...checkedStashes(ctx).values()].some(stash => stash.pending !== undefined);
  } catch {
    unavailableEvidence = true;
    try {
      const saved = readStash<Stash | { version: 1; files: Stash[] }>(ctx, ID);
      const records = saved === null ? [] : "files" in saved ? saved.files : [saved];
      const digest = (value: unknown): boolean => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
      const validPending = (value: unknown): boolean => {
        if (!value || typeof value !== "object") return false;
        const row = value as Written;
        return digest(row.writtenSha256) && !!row.written && typeof row.written === "object";
      };
      pending = Array.isArray(records) && records.some(record =>
        !!record && typeof record === "object" && validPending((record as Stash).pending));
    } catch {
      // The strict reader already marked the record unavailable.
    }
  }
  const match = settings.every(s => s.match === "match");
  const drifted = hasRecord || settings.some(s => s.file === undefined || s.match !== "no");
  const state = match ? "connected" : drifted ? "drifted" : "disconnected";
  const overrides: GatewayClientSafetyStatus["overrides"] = [];
  const admin = adminGatewayOverride(ctx);
  if (admin) overrides.push(admin);
  const env = envGatewayOverride(ctx, target?.url);
  if (env) overrides.push(env);
  const notes = (["restart-app", "no-google-sign-in", "agy-follows-app"] as GatewayNoteCode[]).map(gatewayNote);
  for (const { parsed } of settings) {
    if (typeof parsed === "string" && !notes.some(n => n.code === parsed)) notes.push(gatewayNote(parsed));
  }
  if (match && !hasRecord) notes.push(gatewayNote("no-restore-record"));
  const defaultModel = settings.map(({ parsed }) => {
    const models = typeof parsed === "string" || !isObj(parsed.doc.models) ? undefined : parsed.doc.models;
    return typeof models?.defaultModelId === "string" ? models.defaultModelId : undefined;
  }).find(model => model !== undefined);
  const files = settings.map(({ path, file }) => ({ path, role: "user settings", exists: file !== null }));
  return { id: ID, label: "Antigravity", state, files, overrides, notes,
    ...(pending ? { pending: true } : {}),
    ...((unavailableEvidence || settings.some(({ file, parsed }) => file === undefined || typeof parsed === "string")) ? { unavailableEvidence: true } : {}),
    ...(defaultModel ? { defaultModel } : {}) };
}

function checkedStashes(ctx: GatewayClientContext): Map<string, Stash> {
  const saved = readStash<Stash | { version: 1; files: Stash[] }>(ctx, ID);
  // Releases before dual-file support saved one legacy settings record directly.
  const records = saved === null ? [] : "files" in saved ? saved.files : [saved];
  if (!Array.isArray(records)) throw new Error("Invalid Antigravity restore records");
  const allowed = settingsPaths(ctx);
  const stashes = new Map<string, Stash>();
  const digest = (value: unknown, empty = false): boolean => typeof value === "string" && (empty && value === "" || /^[0-9a-f]{64}$/.test(value));
  const validPayload = (value: unknown): value is Written["written"] => {
    if (!value || typeof value !== "object") return false;
    const row = value as Written["written"];
    return Object.hasOwn(row, "gateway") && Object.hasOwn(row, "defaultModelId")
      && (row.gateway === null || typeof row.gateway === "object")
      && (row.defaultModelId === null || typeof row.defaultModelId === "string");
  };
  const validPrior = (value: unknown): boolean => {
    if (!value || typeof value !== "object") return false;
    const prior = value as Stash["prior"];
    const field = (row: unknown) => !!row && typeof row === "object"
      && typeof (row as { present?: unknown }).present === "boolean"
      && (!(row as { present: boolean }).present || Object.hasOwn(row, "value"));
    return field(prior.gateway) && field(prior.defaultModelId) && field(prior.list) && typeof prior.modelsPresent === "boolean";
  };
  for (const stash of records) {
    if (!stash || !allowed.includes(stash.path) || stashes.has(stash.path) || !isRestoreFile(ctx.home, stash.path, stash)
      || !digest(stash.writtenSha256, true) || !validPayload(stash.written)
      || (stash.pending !== undefined && (!digest(stash.pending.writtenSha256) || !validPayload(stash.pending.written)))
      || !validPrior(stash.prior)) {
      throw new Error("Antigravity restore record does not name an expected settings file");
    }
    stashes.set(stash.path, stash);
  }
  return stashes;
}

function saveStashes(ctx: GatewayClientContext, stashes: Map<string, Stash>): void {
  if (stashes.size === 0) dropStash(ctx, ID);
  else writeStash(ctx, ID, { version: 1, files: [...stashes.values()] });
}

function assertSameTarget(stash: Stash | null, target: string | undefined): void {
  if (target && stash?.resolvedPath && stash.resolvedPath !== target) {
    throw new Error("Antigravity settings now resolve to a different file");
  }
}

function planConnect(ctx: GatewayClientContext, target: GatewayTarget, path: string, file: ClientFile | null, parsed: Parsed, stash: Stash | null) {
  const bytes = file?.bytes ?? null;
  const { doc } = parsed;
  assertSameTarget(stash, file?.target);
  const keep = stash !== null && ours(doc.gateway, undefined) === "match";
  const onDisk = keep && file ? statesOf(stash!).find(st => st.writtenSha256 === file.hash) : undefined;
  const models = isObj(doc.models) ? doc.models : undefined;
  const resolvedPath = checkedClientDestination(ctx, path, file);
  assertSameTarget(stash, resolvedPath);
  if (!keep) {
    stash = {
      version: 1, path, resolvedPath, originalBytes: bytes ? bytes.toString("base64") : null, createdDirs: stash?.createdDirs ?? [],
      prior: { gateway: prior(doc, "gateway"), defaultModelId: prior(models, "defaultModelId"), list: prior(models, "list"), modelsPresent: models !== undefined },
      // Until the new bytes land, the file on disk is the original; exact restoration of it is a no-op.
      written: { gateway: null, defaultModelId: null }, writtenSha256: file?.hash ?? "",
    };
  } else {
    // A file that matches neither the applied nor the pending write was edited by the user.
    const base = onDisk ?? stash!;
    const pending = onDisk ? undefined : stash!.pending?.written;
    const written = {
      gateway: pending && same(doc.gateway, pending.gateway) ? pending.gateway : base.written.gateway,
      defaultModelId: pending && models?.defaultModelId === pending.defaultModelId
        ? pending.defaultModelId : base.written.defaultModelId,
    };
    stash = { ...stash!, resolvedPath, written, writtenSha256: base.writtenSha256, ...(stash!.pathWiseOnly || !onDisk ? { pathWiseOnly: true as const } : {}) };
    if (models && Object.hasOwn(models, "list")) {
      stash.prior = { ...stash.prior, list: prior(models, "list") };
      stash.pathWiseOnly = true;
    }
    delete stash.pending;
  }
  const gateway = { enabled: true, url: target.url, apiKey: target.apiKey, wireProtocol: "openai" };
  doc.gateway = gateway;
  if (target.defaultModel || models?.list !== undefined) {
    const m: Json = models ?? {};
    if (target.defaultModel) m.defaultModelId = target.defaultModel;
    delete m.list;
    doc.models = m;
  }
  const out = serialize(parsed);
  const outSha = sha256(out);
  const next = stash as Stash;
  delete next.restoredSha256;
  const applied: Written = { written: { gateway, defaultModelId: target.defaultModel ?? (keep ? next.written.defaultModelId : null) }, writtenSha256: outSha };
  assertClientSize(out);
  return { path, file, out, next, applied };
}

function connect(ctx: GatewayClientContext, target: GatewayTarget): GatewayClientResult {
  const stashes = checkedStashes(ctx);
  const plans = [];
  for (const path of settingsPaths(ctx)) {
    const file = readClientFile(ctx, path);
    const parsed = parseSettings(file?.bytes ?? null);
    if (typeof parsed === "string") return clientRefusal(GATEWAY_NOTE_TEXT[parsed], "unsupported-file");
    plans.push(planConnect(ctx, target, path, file, parsed, stashes.get(path) ?? null));
  }
  const changedFiles: string[] = [];
  try {
    for (const { path, file, out, next, applied } of plans) {
      next.createdDirs = [...next.createdDirs, ...mkdirTracked(dirname(path))];
      stashes.set(path, { ...next, pending: applied });
      saveStashes(ctx, stashes);
      writeClientFile(ctx, path, file, out);
      if (file?.hash !== applied.writtenSha256) changedFiles.push(path);
      // A failed promotion leaves the pending write available for disconnect or retry.
      stashes.set(path, { ...next, ...applied });
      try { saveStashes(ctx, stashes); } catch { /* pending stays recognisable */ }
    }
  } catch (error) { return clientRefusal((error as Error).message, "io-error", changedFiles); }
  return { ok: true, changed: changedFiles.length > 0, changedFiles, message: "Antigravity now uses the OpenCodex gateway. Restart Antigravity to apply it.", notes: status(ctx, target).notes };
}

interface RestorePlan { stash: Stash; file: ClientFile | null; restore: "exact" | "path-wise" | "none"; out?: Buffer }

function planRestore(ctx: GatewayClientContext, stash: Stash): RestorePlan | GatewayClientResult {
  const { path } = stash;
  const file = readClientFile(ctx, path);
  assertSameTarget(stash, file?.target);
  if (file && file.hash === stash.restoredSha256) return { stash, file: null, restore: "none" };
  const states = statesOf(stash);
  if (file && !stash.pathWiseOnly && states.some(st => st.writtenSha256 === file.hash)) {
    return { stash, file, restore: "exact", ...(stash.originalBytes === null ? {} : { out: Buffer.from(stash.originalBytes, "base64") }) };
  }
  if (!file) return { stash, file, restore: "none" };
  const parsed = parseSettings(file.bytes);
  if (typeof parsed === "string") return clientRefusal(`${GATEWAY_NOTE_TEXT[parsed]} The restore record was kept.`, "unsupported-file");
  const { doc } = parsed;
  const models = isObj(doc.models) ? doc.models : undefined;
  const saved = stash.prior;
  const writtenModels = states.map(st => st.written.defaultModelId).filter((id): id is string => id !== null);
  const gatewayMatches = states.some(st => st.written.gateway !== null && same(doc.gateway, st.written.gateway));
  const defaultMatches = writtenModels.some(id => models?.defaultModelId === id);
  const listWasRemoved = saved.list.present && (models !== undefined || doc.models === undefined) && models?.list === undefined;

  // A prior value may already be in place if a previous restore could not remove the record.
  const conflicts: string[] = [];
  if (!gatewayMatches && !same(doc.gateway, saved.gateway.value)) conflicts.push("gateway");
  if (writtenModels.length > 0 && !defaultMatches && !same(models?.defaultModelId, saved.defaultModelId.value)) {
    conflicts.push("models.defaultModelId");
  }
  if (saved.list.present && !listWasRemoved && !same(models?.list, saved.list.value)) conflicts.push("models.list");
  if (conflicts.length) {
    return clientRefusal(`Antigravity settings changed at ${conflicts.join(", ")}. The restore record was kept.`, "unsupported-file");
  }

  if (gatewayMatches) {
    if (saved.gateway.present) doc.gateway = saved.gateway.value; else delete doc.gateway;
  }
  if (models && defaultMatches) {
    if (saved.defaultModelId.present) models.defaultModelId = saved.defaultModelId.value; else delete models.defaultModelId;
  }
  if (listWasRemoved) {
    const m: Json = models ?? {};
    m.list = saved.list.value;
    doc.models = m;
  }
  const finalModels = isObj(doc.models) ? doc.models : undefined;
  if (finalModels && Object.keys(finalModels).length === 0 && !stash.prior.modelsPresent) delete doc.models;
  return { stash, file, restore: "path-wise", out: serialize(parsed) };
}

function disconnect(ctx: GatewayClientContext): GatewayClientResult {
  const stashes = checkedStashes(ctx);
  const plans: RestorePlan[] = [];
  for (const stash of stashes.values()) {
    const plan = planRestore(ctx, stash);
    if ("ok" in plan) return plan;
    plans.push(plan);
  }
  const changedFiles: string[] = [];
  try {
    for (const { stash, file, out } of plans) {
      if (file) {
        if (out) {
          stashes.set(stash.path, { ...stash, restoredSha256: sha256(out) });
          saveStashes(ctx, stashes);
          writeClientFile(ctx, stash.path, file, out);
        }
        else removeCreatedClientFile(ctx, stash.path, file);
        changedFiles.push(stash.path);
      }
      if (stash.originalBytes === null) rmdirsIfEmpty(ctx, stash.createdDirs);
      stashes.delete(stash.path);
      saveStashes(ctx, stashes);
    }
  } catch (error) { return clientRefusal((error as Error).message, "io-error", changedFiles); }
  const restore = plans.some(p => p.restore === "path-wise") ? "path-wise" : plans.some(p => p.restore === "exact") ? "exact" : "none";
  const message = restore === "path-wise"
    ? "The settings changed after OpenCodex wrote them. Only the managed gateway and model entries were restored, keeping your other edits."
    : restore === "exact" ? "Antigravity settings restored byte for byte." : "No recorded settings remain to restore.";
  return { ok: true, changed: changedFiles.length > 0, changedFiles, restore, message, notes: [gatewayNote("restart-app")] };
}

export const ANTIGRAVITY_CONNECTOR: GatewayClientConnector = {
  id: ID, label: "Antigravity", status,
  connect: (ctx, target) => mutateClient(ctx, () => connect(ctx, target)),
  disconnect: ctx => mutateClient(ctx, () => disconnect(ctx)),
};
