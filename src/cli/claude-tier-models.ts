/**
 * Claude Code tier defaults, the two dashboard steps as commands:
 *
 * - `ocx claude config set --tier-model <tier>=<model>` saves `claudeCode.tierModels` through
 *   `PUT /api/claude-code`, like the dashboard's Save.
 * - `ocx claude config tier-defaults` previews and applies the saved tiers to Claude's own
 *   settings.json through `/api/claude-code/model-defaults`.
 *
 * Both print what would change and write only with `--yes`.
 */
import type { ClaudeTierModels } from "../claude/context-windows";
import { CliUsageError, printData, rejectArgs, RuntimeApiError, runtimeBaseUrl, runtimeRequest, takeFlag, takeOption, type RuntimeApiDeps } from "./runtime-api";

type ClaudeTier = keyof ClaudeTierModels;
const TIERS = ["opus", "sonnet", "haiku", "fable"] as const satisfies readonly ClaudeTier[];
const ROUTE = "/api/claude-code/model-defaults";
/** null clears the tier. */
type TierEdits = Partial<Record<ClaudeTier, string | null>>;
type TierChange = { tier: ClaudeTier; before: string | null; after: string | null };
type DefaultsPreview = { path: string; fingerprint: string; changes: Array<{ key: string; before: string | null; after: string }> };
type DefaultsApplied = { changed: boolean; path: string; backupPath?: string };

/** Remove every `--tier-model` from `args`; undefined when there is none. */
export function takeTierModels(args: string[], usage: string): TierEdits | undefined {
  const edits: TierEdits = {};
  for (let raw = takeOption(args, "--tier-model"); raw !== undefined; raw = takeOption(args, "--tier-model")) {
    const split = raw.indexOf("=");
    const tier = TIERS.find(name => name === raw.slice(0, split).trim().toLowerCase());
    const model = raw.slice(split + 1).trim();
    if (split < 0 || !tier || !model) {
      throw new CliUsageError("--tier-model takes <opus|sonnet|haiku|fable>=<model>, or - as the model to clear the tier", usage);
    }
    if (Object.hasOwn(edits, tier)) throw new CliUsageError(`--tier-model names ${tier} twice`, usage);
    edits[tier] = model === "-" ? null : model;
  }
  return Object.keys(edits).length > 0 ? edits : undefined;
}

async function savedTiers(deps: RuntimeApiDeps): Promise<Partial<Record<ClaudeTier, string>>> {
  const current = await runtimeRequest<{ tierModels?: unknown } | null>("/api/claude-code", { redirect: "error" }, deps);
  const raw = current?.tierModels;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("The running proxy does not report Claude tier models. Upgrade the proxy and retry. No settings were sent.");
  }
  const saved: Partial<Record<ClaudeTier, string>> = {};
  for (const tier of TIERS) {
    const model = (raw as Record<string, unknown>)[tier];
    if (typeof model === "string" && model.trim()) saved[tier] = model;
  }
  return saved;
}

export async function setTierModels(edits: TierEdits, confirmed: boolean, wantsJson: boolean, deps: RuntimeApiDeps): Promise<void> {
  // One address for the read and the write, so a restart in between cannot move the write elsewhere.
  const live = { ...deps, baseUrl: await runtimeBaseUrl(deps) };
  const saved = await savedTiers(live);
  const changes: TierChange[] = TIERS.flatMap(tier => {
    const after = edits[tier];
    const before = saved[tier] ?? null;
    return after === undefined || after === before ? [] : [{ tier, before, after }];
  });
  const changeLines = changes.map(({ tier, before, after }) => `  ${tier}: ${before ?? "unset"} -> ${after ?? "unset"}`);
  if (changes.length === 0) {
    printData({ saved: false, changes, warnings: [] }, wantsJson, ["The saved Claude tier defaults already have these values. Nothing was sent."]);
    return;
  }
  if (!confirmed) {
    printData({ saved: false, changes, warnings: [] }, wantsJson, [
      "Claude tier defaults would change:", ...changeLines, "Nothing was saved. Run the same command with --yes to save it.",
    ]);
    return;
  }
  // Only the named tiers are sent. The proxy merges them, so a tier another caller saves meanwhile is kept.
  const tierModelEdits = Object.fromEntries(changes.map(({ tier, after }) => [tier, after]));
  const result = await runtimeRequest<{ warnings?: unknown } | null>("/api/claude-code", {
    method: "PUT", body: JSON.stringify({ tierModelEdits }), redirect: "error",
  }, live);
  // A failed read here must not look like a refused write: the change has already been sent.
  const reread = await savedTiers(live).catch(() => undefined);
  if (!reread || changes.some(({ tier, after }) => (reread[tier] ?? null) !== after)) {
    throw new Error("The change was sent, but the running proxy did not confirm it. An older proxy ignores it, so upgrade the proxy if needed. Check the setting with `ocx claude config status --json`.");
  }
  const warnings = Array.isArray(result?.warnings) ? result.warnings.map(String) : [];
  printData({ saved: true, changes, warnings }, wantsJson, [
    "Claude tier defaults saved:", ...changeLines, ...warnings.map(warning => `Warning: ${warning}`),
    "New ocx claude launches use them. To put them in Claude's own settings.json too, preview with: ocx claude config tier-defaults",
  ]);
}

const STALE_PREVIEW = "Claude settings or the saved tier defaults changed since the preview, so nothing was applied. Preview again with: ocx claude config tier-defaults";

/** The route answers fixed codes. Turn each into what happened and what to do next. */
function defaultsError(error: unknown): unknown {
  if (!(error instanceof RuntimeApiError) || !error.body || typeof error.body !== "object") return error;
  const { code, backupPath } = error.body as { code?: unknown; backupPath?: unknown };
  const message = code === "settings_changed" ? STALE_PREVIEW
    : code === "settings_unavailable" ? "Claude's settings.json could not be read or updated safely. Check that it is a regular file with valid JSON, then preview again."
    : code === "settings_recovery_required" ? `Apply stopped and automatic restore failed. Check the backup before retrying: ${String(backupPath ?? "path not reported")}`
    : undefined;
  return message ? new RuntimeApiError(message, error.status, error.body) : error;
}

export async function claudeTierDefaults(args: string[], wantsJson: boolean, deps: RuntimeApiDeps, usage: string): Promise<void> {
  const confirmed = takeFlag(args, "--yes");
  const reviewed = takeOption(args, "--plan-fingerprint");
  rejectArgs(args, usage);
  if (reviewed !== undefined && !confirmed) throw new CliUsageError("--plan-fingerprint needs --yes", usage);
  if (reviewed !== undefined && !/^[a-f0-9]{64}$/.test(reviewed)) {
    throw new CliUsageError("--plan-fingerprint must be the fingerprint a preview printed", usage);
  }
  const live = { ...deps, baseUrl: await runtimeBaseUrl(deps) };
  try {
    const preview = await runtimeRequest<DefaultsPreview | null>(ROUTE, { redirect: "error" }, live);
    if (!preview || !Array.isArray(preview.changes) || typeof preview.fingerprint !== "string" || typeof preview.path !== "string") {
      throw new Error("The running proxy did not return a tier default preview. Upgrade the proxy and retry. Nothing was applied.");
    }
    if (reviewed !== undefined && reviewed !== preview.fingerprint) throw new RuntimeApiError(STALE_PREVIEW, 409, null);
    // An empty replacement is how the route says that a generated label is removed.
    const changeLines = preview.changes.map(({ key, before, after }) => `  ${key}: ${before ?? "unset"} -> ${after || "removed"}`);
    if (preview.changes.length === 0) {
      const unchanged: DefaultsApplied = { changed: false, path: preview.path };
      printData(confirmed ? unchanged : preview, wantsJson, [`Claude settings match the saved tier defaults: ${preview.path}`]);
      return;
    }
    if (!confirmed) {
      printData(preview, wantsJson, [
        `Claude settings would change: ${preview.path}`, ...changeLines,
        `Nothing was written. Apply this preview with: ocx claude config tier-defaults --yes --plan-fingerprint ${preview.fingerprint}`,
      ]);
      return;
    }
    const applied = await runtimeRequest<DefaultsApplied | null>(ROUTE, {
      method: "POST", body: JSON.stringify({ fingerprint: preview.fingerprint }), redirect: "error",
    }, live);
    if (typeof applied?.changed !== "boolean" || typeof applied.path !== "string"
      || (applied.backupPath !== undefined && typeof applied.backupPath !== "string")) {
      throw new Error("The change was sent, but the running proxy did not return a result this CLI knows. Preview again to see whether it was applied: ocx claude config tier-defaults");
    }
    printData(applied, wantsJson, [
      `Claude settings updated: ${applied.path}`, ...changeLines, ...(applied.backupPath ? [`Backup: ${applied.backupPath}`] : []),
      "Start a new Claude process to use the new values.",
    ]);
  } catch (error) {
    throw defaultsError(error);
  }
}
