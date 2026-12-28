import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { findArtifactFiles, loadCases } from "../compare/load";
import { parseStrictJson, type CaseStep, type ParityCase } from "../schema";

export const root = dirname(import.meta.dir);
const count = z.int().nonnegative();
const text = z.string().min(1);
const turn = z.strictObject({
  tuple: z.strictObject({ type: text, responseStatus: text, errorCode: text.nullable(), incompleteReason: text.nullable() }).optional(),
  responseId: text.optional(), forbidId: text.optional(),
  usage: z.strictObject({ input_tokens: count, output_tokens: count, total_tokens: count }).optional(),
  tool: z.strictObject({ callId: text.optional(), name: text.optional(), arguments: text, deltaArguments: text }).optional(),
  forwardTool: z.boolean().optional(), forwardInput: z.boolean().optional(), validUtf8: z.boolean().optional(),
  abortMs: count.optional(), done: z.boolean().optional(), consistentErrors: z.boolean().optional(),
  forbidden: z.strictObject({
    headerTokens: z.record(text, text),
    eventTypes: z.array(text),
    dataSubstrings: z.array(text),
  }).optional(),
  maxMalformed: count.optional(),
  errorCode: text.optional(), preOutputError: text.optional(), alternateStreamStatus: count.optional(),
  retry: z.strictObject({
    min: count, max: count, prefix: text, errorType: text,
    combo: z.strictObject({ cause: text, targets: count, attempted: count, causes: z.record(text, count) }),
  }).optional(),
  log: z.strictObject({
    status: count.optional(), provider: text.optional(), attemptCount: count.optional(), spendSends: count.nullable().optional(),
    terminalSource: text.optional(), closeReason: text.optional(), inputTokens: count.optional(), outputTokens: count.optional(), totalTokens: count.optional(),
  }).optional(),
});

/** M1 checks beyond the shared case format, evaluated independently on both engines. */
const checksSchema = z.strictObject({
  turns: z.array(turn).min(1), settleUsage: z.boolean().optional(),
  totals: z.strictObject({
    requests: count, sends: count, settledSends: count, unresolvedSends: count,
    inputTokens: count.optional(), outputTokens: count.optional(), totalTokens: count.optional(),
  }).optional(),
  dashboard: z.strictObject({ redactedProvider: text, unauthorized: z.strictObject({ error: text }) }).optional(),
});
export type TurnChecks = z.infer<typeof turn>;
export type Http = Extract<CaseStep, { do: "http" }>;
export type Read = Extract<CaseStep, { do: "http" | "admin" }>;
export type M1Case = {
  value: ParityCase;
  checks: z.infer<typeof checksSchema>;
  requests: Http[];
  reads: Read[];
  config: ReturnType<typeof readConfig>;
};

function json(file: string) {
  const parsed = parseStrictJson(readFileSync(join(root, file)));
  if (parsed.issues.length) throw new Error(file + ": " + parsed.issues[0]!.message);
  return parsed.value;
}

function readConfig(file: string) {
  const config = z.object({
    hostname: z.literal("127.0.0.1"),
    providers: z.record(text, z.object({ baseUrl: text, apiKey: text }).passthrough()),
  }).passthrough().parse(json(file));
  for (const [name, provider] of Object.entries(config.providers)) {
    if (provider.baseUrl !== "http://loopback.invalid/" + name + "/v1") throw new Error("Expected a synthetic provider origin for " + name);
  }
  return config;
}

export const cases = new Map<string, M1Case>();
const files = findArtifactFiles("cases/responses", { root, name: "case.json" });
for (const { value, file } of loadCases(files, { root })) {
  const alias = value.supersedes?.[0];
  if (!alias || value.supersedes!.length !== 1 || cases.has(alias) || alias !== value.covers.scenario ||
    file !== "cases/responses/" + value.id + "/case.json") throw new Error("Invalid or duplicate M1 alias or path: " + file);
  const checks = checksSchema.parse(json(dirname(file) + "/checks.json"));
  const requests: Http[] = [], reads: Read[] = [];
  for (const step of value.steps) {
    if (step.do === "http" && step.request.path === "/v1/responses") {
      if (step.id !== "t" + (requests.length + 1) || step.request.method !== "POST" || step.request.auth !== "none" ||
        !step.request.body || !("json" in step.request.body) || step.request.headers || reads.length) throw new Error(file + ": unsupported Responses request");
      requests.push(step);
    } else if (step.do === "admin" || step.do === "http") {
      if (!checks.dashboard || step.request.body || (step.do === "http" && step.request.auth !== "none")) throw new Error(file + ": unsupported read");
      reads.push(step);
    } else if (reads.length || !["await", "release", "abort"].includes(step.do)) throw new Error(file + ": unsupported M1 step " + step.do);
  }
  const { after, dispatches, client, state } = value.expect;
  if (requests.length !== checks.turns.length || [...requests, ...reads].some(({ id }) => !client[id]) ||
    state.length || after.activeTurns || after.engineChildren || after.openUpstreamSockets || after.stopSignal !== "SIGTERM" ||
    value.time.mode !== "real" || value.time.timeZone !== "UTC" || !("file" in value.home.config) || Object.keys(value.home.files).length ||
    dispatches.some((d) => d.credential || d.bodySameAs) || value.platforms || Object.values(value.targets).some(t => t !== "supported")) {
    throw new Error(file + ": inconsistent or unsupported M1 contract");
  }
  const config = readConfig(value.home.config.file);
  for (const [name, { origin, script }] of Object.entries(value.upstreams)) {
    if (!["p1", "p2"].includes(name) || origin !== new URL(config.providers[name]!.baseUrl).origin ||
      script.some(({ match }) => match.credential || match.method !== "POST" || match.path !== "/" + name + "/v1/responses") ||
      script.reduce((n, entry) => n + entry.times, 0) !== dispatches.filter(d => d.upstream === name).length) {
      throw new Error(file + ": inconsistent upstream script for " + name);
    }
  }
  cases.set(alias, { value, requests, reads, checks, config });
}

export const M1_SCENARIOS = [...cases.keys()].sort();
export function scenario(id: string): M1Case {
  const entry = cases.get(id);
  if (!entry) throw new Error("Unknown scenario " + id);
  return entry;
}

/** The engine may discover models either before readiness or during a turn. */
export function modelProbe(spec: M1Case, request: { method: string; path: string; bodyBase64: string | null; aborted: boolean }) {
  if (request.method !== "GET" || request.aborted !== false || request.bodyBase64 !== "") return undefined;
  return Object.keys(spec.config.providers).find(name => request.path === "/" + name + "/v1/models");
}
