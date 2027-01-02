import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { loadCases } from "../compare/load";
import { assertSafePort, createIsolatedHomes, removeTemporaryFolder, type IsolatedHomes } from "../drive/guards";
import { assertCleanTeardown, errorText, launchIsolated, type IsolatedProcess } from "../drive/launch";
import { allocateLoopbackPort } from "../drive/loopback";
import { assertEgressBlocked } from "../drive/network";
import type { JsonValue, ParityCase } from "../schema";
import { httpRequestJson } from "./client";

const E2E_ROOT = resolve(dirname(import.meta.path), "..");
const REPO_ROOT = resolve(E2E_ROOT, "..", "..");

const ALLOWED_EXTERNAL_TARGETS = [
  "codex-home",
  "codex-project-config",
  "claude-code",
  "claude-desktop",
  "grok-client",
  "managed-client-integrations",
  "aside-profiles",
  "hermes-profiles",
  "cursor-client",
  "orca-client",
  "agy-acp-profiles",
  "vibe-acp-profiles",
  "gateway-clients",
  "os-keyring",
  "os-service-or-shim",
  "remote-ssh-host",
  "codex-cli-install",
] as const;

const ALLOWED_EXTERNAL_TARGET_SET: ReadonlySet<string> = new Set(ALLOWED_EXTERNAL_TARGETS);

export const managementStepSpecSchema = z.strictObject({
  passive: z.boolean(),
  volatilePointers: z.array(z.string().regex(/^\/.*$/)).default([]),
});

export const managementCaseSpecSchema = z.strictObject({
  schemaVersion: z.literal(1),
  allowlistedHeaders: z.array(z.string().min(1)).min(1),
  externalCatalogSentinels: z.record(z.string().min(1), z.string()).default({}),
  expectEmptyTempHomeDiff: z.boolean().default(false),
  expectedTempHomeModifiedPaths: z.array(z.string().min(1)).optional(),
  volatileContentPaths: z.array(z.string().min(1)).default([]),
  expectEmptyExternalCatalogDiff: z.boolean().default(true),
  steps: z.record(z.string().min(1), managementStepSpecSchema),
});

export type ManagementCaseSpec = z.infer<typeof managementCaseSpecSchema>;

export const sideEffectRouteSchema = z.strictObject({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]),
  path: z.string().min(1),
  module: z.string().min(1),
  declaredMutates: z.boolean(),
  mutatesHomeOnRead: z.boolean(),
  homeMutationEffect: z.string().min(1).optional(),
  passiveReadGuarded: z.boolean().optional(),
  touchesExternalCatalog: z.boolean(),
  externalCatalogAccess: z.enum(["read", "write", "read-write"]).optional(),
  externalCatalogTargets: z.array(z.enum(ALLOWED_EXTERNAL_TARGETS)).min(1).optional(),
  outboundBehavior: z.enum([
    "none",
    "conditional-http",
    "conditional-subprocess",
    "conditional-http-and-subprocess",
  ]),
});

export const managementSideEffectsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  contractSource: z.literal("contracts/management-routes.json"),
  summary: z.strictObject({
    totalRoutes: z.number().int().nonnegative(),
    totalNonRegistryPaths: z.number().int().nonnegative(),
    readOnlyGetMutatingHomeCount: z.number().int().nonnegative(),
    externalCatalogTouchCount: z.number().int().nonnegative(),
    passiveSafeGetCount: z.number().int().nonnegative(),
  }),
  routes: z.array(sideEffectRouteSchema),
  nonRegistryPaths: z.array(sideEffectRouteSchema),
});

export type ManagementSideEffectsManifest = z.infer<typeof managementSideEffectsSchema>;

export interface ContractRouteEntry {
  method: string;
  path: string;
  module: string;
  mutates: boolean;
}

export interface ManagementRoutesContract {
  schemaVersion: number;
  routes: readonly ContractRouteEntry[];
  nonRegistryPaths: readonly ContractRouteEntry[];
}

export interface FsFileRecord {
  sha256: string;
  normalizedSha256: string;
  bytes: number;
}

export interface FsDiffEntry {
  path: string;
  beforeSha256?: string;
  afterSha256?: string;
  normalizedBeforeSha256?: string;
  normalizedAfterSha256?: string;
  beforeBytes?: number;
  afterBytes?: number;
  volatileContent?: boolean;
}

export interface FsDiff {
  added: FsDiffEntry[];
  modified: FsDiffEntry[];
  removed: FsDiffEntry[];
}

export interface ManagementStepCapture {
  stepId: string;
  method: string;
  path: string;
  auth: "admin" | "none" | "data-plane";
  passive: boolean;
  status: number;
  allowlistedHeaders: Record<string, string>;
  bodyBytesBase64: string;
  bodySha256: string;
  normalizedBody: JsonValue;
  hasVolatileNormalization: boolean;
  outboundRequestCount: number;
}

export interface ManagementGoldenRecording {
  schemaVersion: 1;
  caseId: string;
  engine: "ts";
  steps: ManagementStepCapture[];
  tempHomeFsDiff: FsDiff;
  externalCatalogFsDiff: FsDiff;
  totalOutboundRequests: number;
}

export interface ManagementMismatch {
  scope: string;
  message: string;
}

export interface ManagementComparisonResult {
  ok: boolean;
  mismatches: ManagementMismatch[];
}

export interface ManagementTamperControlResult {
  id: "MT01" | "MT02" | "MT03" | "MT04" | "MT05";
  description: string;
  rejectedAsExpected: boolean;
  mismatches: ManagementMismatch[];
}

export interface ManagementRunOptions {
  allowOpenEgress?: boolean;
  startupTimeoutMs?: number;
  graceMs?: number;
}

function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function snapshotTree(
  root: string,
  tokens: { enginePort: number; spyPort: number; tempRoot: string },
  ignoredFiles: ReadonlySet<string> = new Set(),
): Map<string, FsFileRecord> {
  const out = new Map<string, FsFileRecord>();
  if (!existsSync(root)) return out;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relative(root, full).replaceAll("\\", "/");
      if (ignoredFiles.has(rel)) continue;
      const buf = readFileSync(full);
      const rawHash = sha256Hex(buf);
      let normalizedHash = rawHash;
      if (rel.endsWith(".json") || rel.endsWith(".toml") || rel.endsWith(".txt") || rel.endsWith(".jsonl")) {
        const replaced = replaceRuntimeTokens(buf.toString("utf8"), tokens);
        const portRe = new RegExp(`("port"\\s*:\\s*)${tokens.enginePort}\\b`, "g");
        const normalizedText = replaced.value.replace(portRe, "$10");
        normalizedHash = sha256Hex(Buffer.from(normalizedText, "utf8"));
      }
      out.set(rel, { sha256: rawHash, normalizedSha256: normalizedHash, bytes: buf.byteLength });
    }
  };
  walk(root);
  return out;
}

export function computeFsDiff(
  before: ReadonlyMap<string, FsFileRecord>,
  after: ReadonlyMap<string, FsFileRecord>,
  volatileContentPaths: ReadonlySet<string> = new Set(),
): FsDiff {
  const added: FsDiffEntry[] = [];
  const modified: FsDiffEntry[] = [];
  const removed: FsDiffEntry[] = [];
  const keys = [...new Set([...before.keys(), ...after.keys()])].sort();
  for (const path of keys) {
    const prev = before.get(path);
    const next = after.get(path);
    const volatileContent = volatileContentPaths.has(path) ? true : undefined;
    if (!prev && next) {
      added.push({
        path,
        afterSha256: next.sha256,
        normalizedAfterSha256: next.normalizedSha256,
        afterBytes: next.bytes,
        ...(volatileContent ? { volatileContent } : {}),
      });
    } else if (prev && !next) {
      removed.push({
        path,
        beforeSha256: prev.sha256,
        normalizedBeforeSha256: prev.normalizedSha256,
        beforeBytes: prev.bytes,
        ...(volatileContent ? { volatileContent } : {}),
      });
    } else if (prev && next && (prev.sha256 !== next.sha256 || prev.bytes !== next.bytes)) {
      modified.push({
        path,
        beforeSha256: prev.sha256,
        afterSha256: next.sha256,
        normalizedBeforeSha256: prev.normalizedSha256,
        normalizedAfterSha256: next.normalizedSha256,
        beforeBytes: prev.bytes,
        afterBytes: next.bytes,
        ...(volatileContent ? { volatileContent } : {}),
      });
    }
  }
  return { added, modified, removed };
}

function escapePointer(segment: string): string {
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function replaceRuntimeTokens(
  text: string,
  tokens: { enginePort: number; spyPort: number; tempRoot: string },
): { value: string; substituted: boolean } {
  let out = text;
  const engineRe = new RegExp(`(?<![\\w.])(127\\.0\\.0\\.1|localhost|\\[::1\\]):${tokens.enginePort}(?!\\d)`, "g");
  const spyRe = new RegExp(`(?<![\\w.])(127\\.0\\.0\\.1|localhost|\\[::1\\]):${tokens.spyPort}(?!\\d)`, "g");
  out = out.replace(engineRe, "$1:<<engine_port>>");
  out = out.replace(spyRe, "$1:<<upstream_port>>");
  if (tokens.tempRoot) {
    const spellings = new Set([
      tokens.tempRoot.replaceAll("\\", "\\\\"),
      tokens.tempRoot,
      tokens.tempRoot.replaceAll("\\", "/"),
    ]);
    for (const spelling of spellings) {
      if (spelling && out.includes(spelling)) out = out.replaceAll(spelling, "<<temp_root>>");
    }
  }
  return { value: out, substituted: out !== text };
}

function normalizeJsonValue(
  value: unknown,
  pointer: string,
  volatileSet: ReadonlySet<string>,
  tokens: { enginePort: number; spyPort: number; tempRoot: string },
  state: { normalized: boolean },
): JsonValue {
  if (volatileSet.has(pointer)) {
    state.normalized = true;
    return "<<volatile>>";
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === tokens.enginePort) {
      state.normalized = true;
      return "<<engine_port>>";
    }
    if (value === tokens.spyPort) {
      state.normalized = true;
      return "<<upstream_port>>";
    }
    return value;
  }
  if (typeof value === "string") {
    const replaced = replaceRuntimeTokens(value, tokens);
    if (replaced.substituted) state.normalized = true;
    return replaced.value;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) =>
      normalizeJsonValue(item, `${pointer}/${idx}`, volatileSet, tokens, state),
    );
  }
  if (typeof value === "object") {
    const sorted: Record<string, JsonValue> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const childPtr = `${pointer}/${escapePointer(key)}`;
      sorted[key] = normalizeJsonValue(
        (value as Record<string, unknown>)[key],
        childPtr,
        volatileSet,
        tokens,
        state,
      );
    }
    return sorted;
  }
  return String(value);
}

function normalizeBodyBytes(
  rawBytes: Buffer,
  volatilePointers: readonly string[],
  tokens: { enginePort: number; spyPort: number; tempRoot: string },
): { normalizedBody: JsonValue; hasVolatileNormalization: boolean } {
  const volatileSet = new Set(volatilePointers);
  const state = { normalized: false };
  const text = rawBytes.toString("utf8");
  try {
    const parsed = JSON.parse(text) as unknown;
    return {
      normalizedBody: normalizeJsonValue(parsed, "", volatileSet, tokens, state),
      hasVolatileNormalization: state.normalized,
    };
  } catch {
    const replaced = replaceRuntimeTokens(text, tokens);
    return {
      normalizedBody: replaced.value,
      hasVolatileNormalization: replaced.substituted || volatileSet.size > 0,
    };
  }
}

function filterAllowlistedHeaders(
  headers: Readonly<Record<string, string>>,
  allowlist: readonly string[],
  tokens: { enginePort: number; spyPort: number; tempRoot: string },
): Record<string, string> {
  const lower = new Map<string, string>();
  for (const [key, value] of Object.entries(headers)) {
    lower.set(key.toLowerCase(), value);
  }
  const result: Record<string, string> = {};
  for (const name of [...allowlist].map(h => h.toLowerCase()).sort()) {
    const raw = lower.get(name);
    if (raw === undefined) continue;
    result[name] = replaceRuntimeTokens(raw, tokens).value;
  }
  return result;
}

function sendRawHttp(
  baseUrl: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  bodyBytes?: Buffer,
): Promise<{ status: number; headers: Record<string, string>; bytes: Buffer }> {
  const url = new URL(baseUrl);
  return new Promise((resolveReq, rejectReq) => {
    const reqHeaders: Record<string, string> = { ...headers };
    if (bodyBytes) reqHeaders["content-length"] = String(bodyBytes.byteLength);
    const req = http.request(
      { host: url.hostname, port: Number(url.port), method, path, headers: reqHeaders, agent: false, timeout: 10_000 },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") out[k.toLowerCase()] = v;
            else if (Array.isArray(v)) out[k.toLowerCase()] = v.join(", ");
          }
          resolveReq({ status: res.statusCode ?? 0, headers: out, bytes: Buffer.concat(chunks) });
        });
        res.on("error", rejectReq);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`${method} ${path} timed out`)));
    req.on("error", rejectReq);
    if (bodyBytes) req.write(bodyBytes);
    req.end();
  });
}

interface OutboundSpyHandle {
  port: number;
  baseUrl: string;
  count: () => number;
  close: () => Promise<void>;
}

async function startOutboundSpy(): Promise<OutboundSpyHandle> {
  const port = assertSafePort(await allocateLoopbackPort());
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", resolveListen);
  });
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    count: () => hits,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

function hydrateConfigUrls(value: unknown, spyBaseUrl: string): unknown {
  if (typeof value === "string") return value.replaceAll("http://loopback.invalid", spyBaseUrl);
  if (Array.isArray(value)) return value.map(item => hydrateConfigUrls(item, spyBaseUrl));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, hydrateConfigUrls(v, spyBaseUrl)]),
    );
  }
  return value;
}

function resolveContentJson(content: ParityCase["home"]["config"]): Record<string, unknown> {
  if ("json" in content && content.json && typeof content.json === "object" && !Array.isArray(content.json)) {
    return structuredClone(content.json) as Record<string, unknown>;
  }
  if ("file" in content) {
    return JSON.parse(readFileSync(join(E2E_ROOT, content.file), "utf8")) as Record<string, unknown>;
  }
  throw new Error("Management case home.config must be a JSON object or JSON file reference");
}

function resolveStepBody(body: { json?: unknown; text?: string; base64?: string; file?: string } | undefined): Buffer | undefined {
  if (!body) return undefined;
  if ("json" in body && body.json !== undefined) return Buffer.from(JSON.stringify(body.json), "utf8");
  if ("text" in body && typeof body.text === "string") return Buffer.from(body.text, "utf8");
  if ("base64" in body && typeof body.base64 === "string") return Buffer.from(body.base64, "base64");
  if ("file" in body && typeof body.file === "string") return readFileSync(join(E2E_ROOT, body.file));
  return undefined;
}

async function waitForEngineReady(baseUrl: string, proc: IsolatedProcess, timeoutMs: number): Promise<void> {
  let earlyExit: { code: number | null; signal: string | null } | null = null;
  void proc.exited.then(exit => { earlyExit = exit; }, () => undefined);
  const deadline = Date.now() + timeoutMs;
  let healthOk = false;
  while (Date.now() < deadline) {
    if (earlyExit) {
      throw new Error(`TS engine exited early (code=${earlyExit.code}, signal=${earlyExit.signal}) before /readyz`);
    }
    try {
      if (!healthOk) {
        const h = await httpRequestJson(`${baseUrl}/healthz`, { timeoutMs: 1_000 });
        if (h.status === 200) healthOk = true;
      }
      if (healthOk) {
        const r = await httpRequestJson(`${baseUrl}/readyz`, { timeoutMs: 1_000 });
        if (r.status === 200) return;
      }
    } catch {
      // Retry until ready or timeout.
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 60));
  }
  throw new Error(`TS engine did not become ready within ${timeoutMs}ms`);
}

export function loadManagementGoldenCase(caseDirRel: string): { parityCase: ParityCase; spec: ManagementCaseSpec } {
  const caseRel = join(caseDirRel, "case.json").replaceAll("\\", "/");
  const [loaded] = loadCases([caseRel], { root: E2E_ROOT });
  if (!loaded) throw new Error(`Missing management case at ${caseRel}`);
  const specPath = join(E2E_ROOT, caseDirRel, "management.json");
  const spec = managementCaseSpecSchema.parse(JSON.parse(readFileSync(specPath, "utf8")));
  for (const step of loaded.value.steps) {
    if ((step.do === "http" || step.do === "admin") && !Object.hasOwn(spec.steps, step.id)) {
      throw new Error(`management.json for ${loaded.value.id} is missing step metadata for ${step.id}`);
    }
  }
  return { parityCase: loaded.value, spec };
}

export async function runManagementGoldenCase(
  caseDirRel: string,
  options: ManagementRunOptions = {},
): Promise<ManagementGoldenRecording> {
  const { parityCase, spec } = loadManagementGoldenCase(caseDirRel);
  const allowOpenEgress = options.allowOpenEgress ?? false;
  if (!allowOpenEgress) await assertEgressBlocked();

  let spy: OutboundSpyHandle | null = null;
  let homes: IsolatedHomes | null = null;
  let proc: IsolatedProcess | null = null;

  let primaryError: unknown = null;
  let result: ManagementGoldenRecording | undefined;
  try {
    result = await (async (): Promise<ManagementGoldenRecording> => {
      spy = await startOutboundSpy();
      const port = assertSafePort(await allocateLoopbackPort());
      const adminToken = randomBytes(32).toString("hex");
      homes = createIsolatedHomes("ocx-e2e-mgmt");

      const baseConfig = hydrateConfigUrls(resolveContentJson(parityCase.home.config), spy.baseUrl) as Record<string, unknown>;
      baseConfig.port = port;
      writeFileSync(join(homes.ocxHome, "config.json"), `${JSON.stringify(baseConfig, null, 2)}\n`, { mode: 0o600 });

      for (const [relFile, fileContent] of Object.entries(parityCase.home.files)) {
        const target = resolve(homes.ocxHome, relFile);
        if (!target.startsWith(homes.ocxHome + sep)) {
          throw new Error(`Home file path escapes isolated OPENCODEX_HOME: ${relFile}`);
        }
        mkdirSync(dirname(target), { recursive: true });
        const data = resolveStepBody(fileContent);
        if (data) writeFileSync(target, data, { mode: 0o600 });
      }

      for (const [relPath, content] of Object.entries(spec.externalCatalogSentinels)) {
        const target = resolve(homes.root, relPath);
        const insideExternalTree = target.startsWith(homes.codexHome + sep) || target.startsWith(homes.home + sep);
        if (!insideExternalTree) {
          throw new Error(`External sentinel path must reside under codex-home/ or home/: ${relPath}`);
        }
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content, { mode: 0o600 });
      }

      proc = await launchIsolated({
        argv: [process.execPath, "run", join(REPO_ROOT, "src", "cli", "index.ts"), "start", "--port", String(port)],
        homes,
        env: { OPENCODEX_ADMIN_AUTH_TOKEN: adminToken },
        listenPort: port,
        allowOpenEgress,
        graceMs: options.graceMs,
      });

      const baseUrl = `http://127.0.0.1:${port}`;
      await waitForEngineReady(baseUrl, proc, options.startupTimeoutMs ?? 45_000);

      const tokens = { enginePort: port, spyPort: spy.port, tempRoot: homes.root };
      const volatileContentPaths = new Set(spec.volatileContentPaths);
      const tempHomeBefore = snapshotTree(homes.ocxHome, tokens);
      const externalBefore = new Map<string, FsFileRecord>([
        ...[...snapshotTree(homes.codexHome, tokens)].map(([p, v]) => [`codex-home/${p}`, v] as const),
        ...[...snapshotTree(homes.home, tokens)].map(([p, v]) => [`home/${p}`, v] as const),
      ]);

      const steps: ManagementStepCapture[] = [];
      const spyStart = spy.count();

      for (const step of parityCase.steps) {
        if (step.do !== "http" && step.do !== "admin") continue;
        const stepSpec = spec.steps[step.id]!;
        const reqHeaders: Record<string, string> = Object.fromEntries(step.request.headers ?? []);
        const auth = step.do === "admin" ? "admin" : step.request.auth;
        if (step.do === "admin") reqHeaders.authorization = `Bearer ${adminToken}`;
        const bodyBytes = resolveStepBody(step.request.body);
        if (bodyBytes && !Object.keys(reqHeaders).some(k => k.toLowerCase() === "content-type")) {
          reqHeaders["content-type"] = "application/json";
        }

        const beforeHits = spy.count();
        const response = await sendRawHttp(baseUrl, step.request.method, step.request.path, reqHeaders, bodyBytes);
        const outboundRequestCount = spy.count() - beforeHits;

        const expectedStatus = parityCase.expect.client[step.id]?.status;
        if (expectedStatus !== undefined && expectedStatus !== null && response.status !== expectedStatus) {
          throw new Error(`${parityCase.id} step ${step.id}: expected HTTP ${expectedStatus}, got ${response.status}`);
        }
        if (stepSpec.passive && outboundRequestCount !== 0) {
          throw new Error(`${parityCase.id} passive step ${step.id}: expected 0 outbound requests, saw ${outboundRequestCount}`);
        }

        const allowlistedHeaders = filterAllowlistedHeaders(response.headers, spec.allowlistedHeaders, tokens);
        const { normalizedBody, hasVolatileNormalization } = normalizeBodyBytes(
          response.bytes,
          stepSpec.volatilePointers,
          tokens,
        );

        steps.push({
          stepId: step.id,
          method: step.request.method,
          path: step.request.path,
          auth,
          passive: stepSpec.passive,
          status: response.status,
          allowlistedHeaders,
          bodyBytesBase64: response.bytes.toString("base64"),
          bodySha256: sha256Hex(response.bytes),
          normalizedBody,
          hasVolatileNormalization,
          outboundRequestCount,
        });
      }

      const tempHomeAfter = snapshotTree(homes.ocxHome, tokens);
      const externalAfter = new Map<string, FsFileRecord>([
        ...[...snapshotTree(homes.codexHome, tokens)].map(([p, v]) => [`codex-home/${p}`, v] as const),
        ...[...snapshotTree(homes.home, tokens)].map(([p, v]) => [`home/${p}`, v] as const),
      ]);

      const tempHomeFsDiff = computeFsDiff(tempHomeBefore, tempHomeAfter, volatileContentPaths);
      const externalCatalogFsDiff = computeFsDiff(externalBefore, externalAfter, volatileContentPaths);

      if (spec.expectEmptyTempHomeDiff && (tempHomeFsDiff.added.length || tempHomeFsDiff.modified.length || tempHomeFsDiff.removed.length)) {
        throw new Error(`${parityCase.id}: expected empty tempHomeFsDiff, got ${JSON.stringify(tempHomeFsDiff)}`);
      }
      if (spec.expectedTempHomeModifiedPaths) {
        const actualModified = tempHomeFsDiff.modified.map(e => e.path).sort();
        const expectedModified = [...spec.expectedTempHomeModifiedPaths].sort();
        if (!isDeepStrictEqual(actualModified, expectedModified)) {
          throw new Error(`${parityCase.id}: expected modified temp home paths ${JSON.stringify(expectedModified)}, got ${JSON.stringify(actualModified)}`);
        }
      }
      if (spec.expectEmptyExternalCatalogDiff && (externalCatalogFsDiff.added.length || externalCatalogFsDiff.modified.length || externalCatalogFsDiff.removed.length)) {
        throw new Error(`${parityCase.id}: expected empty externalCatalogFsDiff, got ${JSON.stringify(externalCatalogFsDiff)}`);
      }

      return {
        schemaVersion: 1,
        caseId: parityCase.id,
        engine: "ts",
        steps,
        tempHomeFsDiff,
        externalCatalogFsDiff,
        totalOutboundRequests: spy.count() - spyStart,
      };
    })();
  } catch (err) {
    primaryError = err;
  } finally {
    const cleanupErrors: string[] = [];
    if (proc) {
      try {
        const report = await proc.stop();
        assertCleanTeardown("The TS management engine", report, primaryError !== null);
      } catch (err) {
        cleanupErrors.push(errorText(err));
      }
    }
    if (homes) {
      try {
        removeTemporaryFolder(homes.root);
      } catch (err) {
        cleanupErrors.push(errorText(err));
      }
    }
    if (spy) {
      try {
        await spy.close();
      } catch (err) {
        cleanupErrors.push(errorText(err));
      }
    }
    if (primaryError !== null) {
      if (cleanupErrors.length > 0) {
        throw new Error(`${errorText(primaryError)}\nTeardown errors: ${cleanupErrors.join("; ")}`, { cause: primaryError });
      }
      throw primaryError;
    }
    if (cleanupErrors.length > 0) {
      throw new Error(`Management golden teardown failed: ${cleanupErrors.join("; ")}`);
    }
  }
  return result!;
}

function compareFsDiffs(
  label: string,
  baseline: FsDiff,
  candidate: FsDiff,
  mismatches: ManagementMismatch[],
): void {
  const summarize = (entries: readonly FsDiffEntry[]) =>
    entries.map(e =>
      e.volatileContent
        ? { path: e.path, volatileContent: true }
        : {
            path: e.path,
            beforeSha256: e.normalizedBeforeSha256 ?? e.beforeSha256,
            afterSha256: e.normalizedAfterSha256 ?? e.afterSha256,
          },
    );
  for (const kind of ["added", "modified", "removed"] as const) {
    const left = summarize(baseline[kind]);
    const right = summarize(candidate[kind]);
    if (!isDeepStrictEqual(left, right)) {
      mismatches.push({
        scope: `${label}.${kind}`,
        message: `FS diff mismatch: baseline=${JSON.stringify(left)} candidate=${JSON.stringify(right)}`,
      });
    }
  }
}

export function compareManagementGoldens(
  baseline: ManagementGoldenRecording,
  candidate: ManagementGoldenRecording,
): ManagementComparisonResult {
  const mismatches: ManagementMismatch[] = [];
  if (baseline.caseId !== candidate.caseId) {
    mismatches.push({ scope: "caseId", message: `expected ${baseline.caseId}, got ${candidate.caseId}` });
  }
  if (baseline.steps.length !== candidate.steps.length) {
    mismatches.push({
      scope: "steps.length",
      message: `expected ${baseline.steps.length} steps, got ${candidate.steps.length}`,
    });
  }
  const len = Math.min(baseline.steps.length, candidate.steps.length);
  for (let i = 0; i < len; i += 1) {
    const left = baseline.steps[i]!;
    const right = candidate.steps[i]!;
    const prefix = `step[${left.stepId}]`;
    if (left.stepId !== right.stepId || left.method !== right.method || left.path !== right.path || left.auth !== right.auth) {
      mismatches.push({ scope: prefix, message: `request identity mismatch (${left.method} ${left.path} vs ${right.method} ${right.path})` });
      continue;
    }
    if (left.status !== right.status) {
      mismatches.push({ scope: `${prefix}.status`, message: `expected HTTP ${left.status}, got ${right.status}` });
    }
    if (!isDeepStrictEqual(left.allowlistedHeaders, right.allowlistedHeaders)) {
      mismatches.push({
        scope: `${prefix}.headers`,
        message: `allowlisted headers differ: baseline=${JSON.stringify(left.allowlistedHeaders)} candidate=${JSON.stringify(right.allowlistedHeaders)}`,
      });
    }
    if (!isDeepStrictEqual(left.normalizedBody, right.normalizedBody)) {
      mismatches.push({
        scope: `${prefix}.body`,
        message: `normalized body differs for ${left.method} ${left.path}`,
      });
    } else if (!left.hasVolatileNormalization && !right.hasVolatileNormalization) {
      if (left.bodySha256 !== right.bodySha256 || left.bodyBytesBase64 !== right.bodyBytesBase64) {
        mismatches.push({
          scope: `${prefix}.bodyBytes`,
          message: `raw body bytes differ despite matching normalized body (sha256 ${left.bodySha256} vs ${right.bodySha256})`,
        });
      }
    }
    if (left.outboundRequestCount !== right.outboundRequestCount) {
      mismatches.push({
        scope: `${prefix}.outboundRequestCount`,
        message: `expected ${left.outboundRequestCount} outbound requests, got ${right.outboundRequestCount}`,
      });
    }
    if (left.passive && right.outboundRequestCount !== 0) {
      mismatches.push({
        scope: `${prefix}.passiveOutbound`,
        message: `passive route must have 0 outbound requests, got ${right.outboundRequestCount}`,
      });
    }
  }
  if (baseline.totalOutboundRequests !== candidate.totalOutboundRequests) {
    mismatches.push({
      scope: "totalOutboundRequests",
      message: `expected ${baseline.totalOutboundRequests}, got ${candidate.totalOutboundRequests}`,
    });
  }
  compareFsDiffs("tempHomeFsDiff", baseline.tempHomeFsDiff, candidate.tempHomeFsDiff, mismatches);
  compareFsDiffs("externalCatalogFsDiff", baseline.externalCatalogFsDiff, candidate.externalCatalogFsDiff, mismatches);
  return { ok: mismatches.length === 0, mismatches };
}

export function runManagementTamperControls(baseline: ManagementGoldenRecording): ManagementTamperControlResult[] {
  const firstStepIndex = baseline.steps.findIndex(s => s.passive) >= 0 ? baseline.steps.findIndex(s => s.passive) : 0;
  const headerStepIndex = baseline.steps.findIndex(s => Object.keys(s.allowlistedHeaders).length > 0);
  if (baseline.steps.length === 0 || headerStepIndex < 0) {
    throw new Error("Tamper controls require at least one step with an allowlisted header");
  }

  const controls: Array<{
    id: ManagementTamperControlResult["id"];
    description: string;
    mutate: (copy: ManagementGoldenRecording) => void;
  }> = [
    {
      id: "MT01",
      description: "Mutate HTTP status code on recorded step",
      mutate: (copy) => { copy.steps[firstStepIndex]!.status += 1; },
    },
    {
      id: "MT02",
      description: "Mutate allowlisted response header value",
      mutate: (copy) => {
        const step = copy.steps[headerStepIndex]!;
        const key = Object.keys(step.allowlistedHeaders)[0]!;
        step.allowlistedHeaders[key] = `${step.allowlistedHeaders[key]}; tampered=1`;
      },
    },
    {
      id: "MT03",
      description: "Mutate response body bytes and normalized payload",
      mutate: (copy) => {
        const step = copy.steps[firstStepIndex]!;
        const mutatedBytes = Buffer.concat([Buffer.from(step.bodyBytesBase64, "base64"), Buffer.from(" ")]);
        step.bodyBytesBase64 = mutatedBytes.toString("base64");
        step.bodySha256 = sha256Hex(mutatedBytes);
        if (typeof step.normalizedBody === "object" && step.normalizedBody !== null && !Array.isArray(step.normalizedBody)) {
          step.normalizedBody = { ...step.normalizedBody, __tampered: true };
        } else {
          step.normalizedBody = `${String(step.normalizedBody)}-tampered`;
        }
      },
    },
    {
      id: "MT04",
      description: "Inject an outbound request on a passive management route",
      mutate: (copy) => {
        copy.steps[firstStepIndex]!.outboundRequestCount += 1;
        copy.totalOutboundRequests += 1;
      },
    },
    {
      id: "MT05",
      description: "Inject an unexpected temp home or external catalog filesystem mutation",
      mutate: (copy) => {
        copy.externalCatalogFsDiff.modified.push({
          path: "codex-home/config.toml",
          beforeSha256: "0".repeat(64),
          afterSha256: "f".repeat(64),
          beforeBytes: 24,
          afterBytes: 32,
        });
      },
    },
  ];

  return controls.map(({ id, description, mutate }) => {
    const mutated = structuredClone(baseline);
    mutate(mutated);
    const result = compareManagementGoldens(baseline, mutated);
    return { id, description, rejectedAsExpected: !result.ok, mismatches: result.mismatches };
  });
}

export function validateSideEffectsManifest(
  rawManifest: unknown,
  contract: ManagementRoutesContract,
): string[] {
  const errors: string[] = [];
  const parsed = managementSideEffectsSchema.safeParse(rawManifest);
  if (!parsed.success) {
    return parsed.error.issues.map(issue => `schema:${issue.path.join(".")}: ${issue.message}`);
  }
  const manifest = parsed.data;

  const checkSection = (
    label: string,
    contractRows: readonly ContractRouteEntry[],
    auditRows: readonly z.infer<typeof sideEffectRouteSchema>[],
  ): void => {
    const contractByKey = new Map<string, ContractRouteEntry>();
    for (const row of contractRows) contractByKey.set(`${row.method} ${row.path}`, row);
    const seen = new Set<string>();
    for (const row of auditRows) {
      const key = `${row.method} ${row.path}`;
      if (seen.has(key)) {
        errors.push(`${label}: duplicate route entry ${key}`);
        continue;
      }
      seen.add(key);
      const expected = contractByKey.get(key);
      if (!expected) {
        errors.push(`${label}: stale route not in contracts/management-routes.json: ${key}`);
        continue;
      }
      if (row.module !== expected.module) {
        errors.push(`${label}: ${key} module mismatch (expected ${expected.module}, got ${row.module})`);
      }
      if (row.declaredMutates !== expected.mutates) {
        errors.push(`${label}: ${key} declaredMutates mismatch (expected ${expected.mutates}, got ${row.declaredMutates})`);
      }
      if (row.mutatesHomeOnRead) {
        if (row.declaredMutates) {
          errors.push(`${label}: ${key} sets mutatesHomeOnRead=true on a declared mutating route`);
        }
        if (!row.homeMutationEffect) {
          errors.push(`${label}: ${key} sets mutatesHomeOnRead=true without homeMutationEffect`);
        }
      } else if (row.homeMutationEffect !== undefined) {
        errors.push(`${label}: ${key} sets homeMutationEffect when mutatesHomeOnRead=false`);
      }
      if (row.touchesExternalCatalog) {
        if (!row.externalCatalogAccess) {
          errors.push(`${label}: ${key} sets touchesExternalCatalog=true without externalCatalogAccess`);
        }
        if (!row.externalCatalogTargets || row.externalCatalogTargets.length === 0) {
          errors.push(`${label}: ${key} sets touchesExternalCatalog=true without externalCatalogTargets`);
        } else {
          for (const target of row.externalCatalogTargets) {
            if (!ALLOWED_EXTERNAL_TARGET_SET.has(target)) {
              errors.push(`${label}: ${key} has unknown externalCatalogTarget ${target}`);
            }
          }
        }
      } else if (row.externalCatalogAccess !== undefined || row.externalCatalogTargets !== undefined) {
        errors.push(`${label}: ${key} sets external catalog metadata while touchesExternalCatalog=false`);
      }
    }
    for (const key of contractByKey.keys()) {
      if (!seen.has(key)) errors.push(`${label}: missing route from contracts/management-routes.json: ${key}`);
    }
  };

  checkSection("routes", contract.routes, manifest.routes);
  checkSection("nonRegistryPaths", contract.nonRegistryPaths, manifest.nonRegistryPaths);

  const all = [...manifest.routes, ...manifest.nonRegistryPaths];
  const expectedSummary = {
    totalRoutes: manifest.routes.length,
    totalNonRegistryPaths: manifest.nonRegistryPaths.length,
    readOnlyGetMutatingHomeCount: all.filter(e => e.method === "GET" && e.mutatesHomeOnRead).length,
    externalCatalogTouchCount: all.filter(e => e.touchesExternalCatalog).length,
    passiveSafeGetCount: all.filter(e => e.method === "GET" && !e.mutatesHomeOnRead && e.outboundBehavior === "none").length,
  };
  if (!isDeepStrictEqual(manifest.summary, expectedSummary)) {
    errors.push(`summary mismatch: expected ${JSON.stringify(expectedSummary)}, got ${JSON.stringify(manifest.summary)}`);
  }

  return errors;
}

export const DEFAULT_MANAGEMENT_CASE_DIRS = [
  "cases/management/management.passive_reads",
  "cases/management/management.auth_and_mutation",
] as const;

if (import.meta.main) {
  const allowOpenEgress = process.argv.includes("--allow-open-egress");
  const casesToRun = DEFAULT_MANAGEMENT_CASE_DIRS;
  for (const dir of casesToRun) {
    const run1 = await runManagementGoldenCase(dir, { allowOpenEgress });
    const run2 = await runManagementGoldenCase(dir, { allowOpenEgress });
    const diff = compareManagementGoldens(run1, run2);
    if (!diff.ok) {
      console.error(`TS-vs-TS determinism failed for ${dir}:`, diff.mismatches);
      process.exit(1);
    }
    const controls = runManagementTamperControls(run1);
    const failedControls = controls.filter(c => !c.rejectedAsExpected);
    if (failedControls.length > 0) {
      console.error(`Tamper controls failed for ${dir}:`, failedControls);
      process.exit(1);
    }
    console.log(`PASS ${run1.caseId}: ${run1.steps.length} steps, 0 TS-vs-TS diff, ${controls.length}/${controls.length} tamper controls rejected`);
  }
}
