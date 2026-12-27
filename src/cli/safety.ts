/**
 * `ocx safety`: show the feature kill switches and edit `feature-safety.json`.
 *
 * The edit goes to the file and not through the proxy, because the command is for the moment something
 * is broken. A running proxy reads the file again before each use.
 */
import { setFeaturesDisabled } from "../features/feature-safety-store";
import { DISABLE_FEATURES_ENV, FEATURE_IDS, featureSafetyStatus, isFeatureId, type FeatureId, type FeatureSafetyStatus } from "../features/kill-switches";
import { CliUsageError, printData, rejectArgs, runCliAction, runtimeRequest, takeFlag, type RuntimeApiDeps } from "./runtime-api";

const USAGE = `Usage:
  ocx safety [status] [--json]
  ocx safety disable <feature>... [--json]
  ocx safety enable <feature>... [--json]

Features: ${FEATURE_IDS.join(", ")}`;

/** A proxy that hangs, while it is looked up or after it took the request, must not hold up the command. */
const STATUS_TIMEOUT_MS = 3_000;
const LOCAL_NOTICE = "No running proxy answered. This shows feature-safety.json and this shell's environment.";

type Snapshot = FeatureSafetyStatus & { source: "proxy" | "local" };

/** The running proxy knows its own environment. Without one, this shell and the file are all there is. */
async function readSnapshot(deps: RuntimeApiDeps): Promise<Snapshot> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const live = await Promise.race([
      runtimeRequest("/api/feature-safety", {}, deps, { readTimeoutMs: STATUS_TIMEOUT_MS }) as Promise<FeatureSafetyStatus>,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), STATUS_TIMEOUT_MS); }),
    ]);
    if (Array.isArray(live?.features)) return { source: "proxy", ...live };
  } catch { /* stopped, not answering, or older than this command */ } finally { clearTimeout(timer); }
  return { source: "local", ...featureSafetyStatus() };
}

const EFFECT = { immediate: "at once", "next-turn": "from the next turn", "next-reconnect": "from the next connection", restart: "after a restart" } as const;

function lines(snapshot: Snapshot): string[] {
  const { features, file, env } = snapshot;
  const width = Math.max(...features.map(feature => feature.id.length));
  return [
    ...features.map(feature => {
      const by = feature.disabledBy.map(source => source === "env" ? env.variable : "feature-safety.json").join(" and ");
      return `${feature.id.padEnd(width)}  ${feature.disabled ? `OFF by ${by}. ${feature.whenDisabled}.` : `on   ${feature.summary}.`}`
        + (feature.restartRequired ? " Restart OpenCodex to apply this." : "");
    }),
    ...(file.status === "invalid" ? ["feature-safety.json is damaged. Every feature it names stays off. The next enable or disable repairs it."] : []),
    ...(file.status === "unreadable" ? ["feature-safety.json cannot be read. Check its permissions."] : []),
    ...(file.unknown.length ? [`Unknown in feature-safety.json, ignored: ${file.unknown.join(", ")}`] : []),
    ...(env.unknown.length ? [`Unknown in ${env.variable}, ignored: ${env.unknown.join(", ")}`] : []),
    ...(snapshot.source === "local" ? [LOCAL_NOTICE] : []),
  ];
}

export async function handleSafetyCommand(argv: string[], deps: RuntimeApiDeps = {}): Promise<number> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  return runCliAction(async () => {
    const sub = (args.shift() ?? "status").toLowerCase();
    if (sub === "status") {
      rejectArgs(args, USAGE);
      const snapshot = await readSnapshot(deps);
      printData(snapshot, wantsJson, lines(snapshot));
      return;
    }
    if (sub !== "disable" && sub !== "enable") throw new CliUsageError(`unknown safety command ${sub}`, USAGE);
    if (args.some(arg => arg.startsWith("-"))) rejectArgs(args.filter(arg => arg.startsWith("-")), USAGE);
    const ids = args.map(arg => arg.toLowerCase());
    const unknown = ids.filter(id => !isFeatureId(id));
    if (ids.length === 0 || unknown.length > 0) {
      throw new CliUsageError(ids.length === 0 ? `name at least one feature to ${sub}` : `unknown feature ${unknown.join(", ")}`, USAGE);
    }
    const edit = setFeaturesDisabled(ids as FeatureId[], sub === "disable");
    const snapshot = await readSnapshot(deps);
    const named = snapshot.features.filter(feature => ids.includes(feature.id));
    printData({ ok: true, ...edit, ...snapshot }, wantsJson, [
      ...(edit.repaired ? ["Repaired feature-safety.json."] : []),
      ...(snapshot.source === "local" ? [LOCAL_NOTICE, `A running service may have a different ${DISABLE_FEATURES_ENV} setting.`] : []),
      ...named.map(feature => {
        if (snapshot.source === "local") {
          const state = feature.disabledBy.includes("file") ? "disabled" : "not disabled";
          const env = feature.disabledBy.includes("env") ? ` This shell disables it through ${DISABLE_FEATURES_ENV}.` : "";
          return `${feature.id} is ${state} in feature-safety.json.${env}`;
        }
        if (sub === "enable" && feature.disabled) return `${feature.id} is still off: ${DISABLE_FEATURES_ENV} names it. Remove it there and restart OpenCodex.`;
        return `${feature.id} is ${feature.disabled ? "off" : "on"} ${EFFECT[feature.takesEffect]}.${feature.disabled ? ` ${feature.whenDisabled}.` : ""}`;
      }),
    ]);
  });
}
