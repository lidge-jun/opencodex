import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";
import { performCodexRestart, resetCodexRestartInFlightForTests } from "../../src/codex/app-server-restart-service";
import type { CodexRestartServiceIo } from "../../src/codex/app-server-restart-service";
import type { SshAppServerIo, SshAppServerOwner } from "../../src/codex/app-server-macos-ssh";
import { handleCodexAppRestart } from "../../src/workers/codex-operations";

const WORKER_SCRIPT = repoPath("src", "workers", "file-editor-worker.ts");

interface WorkerResponse {
  id: string | null;
  version: number;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: {
    code: string;
    message: string;
    retryable: boolean;
    details?: Record<string, unknown>;
  };
}

interface TempWorkspace {
  root: string;
  home: string;
  ocxHome: string;
  codexHome: string;
  xdgConfig: string;
  env: Record<string, string>;
}

const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    removeTreeWithRetry(dir);
  }
});

function createTempWorkspace(): TempWorkspace {
  const root = mkdtempSync(join(tmpdir(), "ocx-file-editor-worker-"));
  tempRoots.push(root);
  const home = join(root, "home");
  const ocxHome = join(root, "ocx-home");
  const codexHome = join(root, "codex-home");
  const xdgConfig = join(home, ".config");
  mkdirSync(home, { recursive: true });
  mkdirSync(ocxHome, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(xdgConfig, { recursive: true });
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdgConfig,
    OPENCODEX_HOME: ocxHome,
    CODEX_HOME: codexHome,
    OCX_TEST_HOME_GUARD: "1",
    OCX_REAL_HOME: homedir(),
  };
  return { root, home, ocxHome, codexHome, xdgConfig, env };
}

async function runWorkerBatch(
  lines: readonly string[],
  env: Record<string, string>,
): Promise<{ responses: WorkerResponse[]; stderr: string; exitCode: number }> {
  const proc = Bun.spawn([process.execPath, WORKER_SCRIPT], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  for (const line of lines) {
    proc.stdin.write(`${line}\n`);
  }
  await proc.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const responses = stdout
    .split("\n")
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line) as WorkerResponse);
  return { responses, stderr, exitCode };
}

function req(id: string, op: string, params: Record<string, unknown> = {}, version = 1): string {
  return JSON.stringify({ id, version, op, params });
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

describe("file-editor-worker NDJSON subprocess", () => {
  test("worker.ping reports protocol version, supported ops, and exits cleanly on stdin EOF", async () => {
    const ws = createTempWorkspace();
    const { responses, exitCode } = await runWorkerBatch([req("ping-1", "worker.ping")], ws.env);

    expect(exitCode).toBe(0);
    expect(responses).toHaveLength(1);
    const res = responses[0]!;
    expect(res.ok).toBe(true);
    expect(res.id).toBe("ping-1");
    expect(res.version).toBe(1);
    expect(res.result?.protocolVersion).toBe(1);
    expect(res.result?.engine).toBe("ts");
    expect(res.result?.operations).toEqual([
      "worker.ping",
      "client.prepare",
      "client.apply",
      "routing.restore",
      "codex-app.restart",
      "codex-settings.apply",
    ]);
    expect(existsSync(join(ws.ocxHome, "ocx.db"))).toBe(false);
    expect(existsSync(join(ws.ocxHome, "home-lease.sqlite"))).toBe(false);
  });

  test("rejects unknown op, malformed JSON, unsupported version, and redacts secrets in errors", async () => {
    const ws = createTempWorkspace();
    const syntheticToken = ["ocx", "admin", "a".repeat(43)].join("_");
    const { responses, exitCode } = await runWorkerBatch([
      "{not-valid-json",
      req("bad-ver", "worker.ping", {}, 99),
      req("bad-op", `unknown.${syntheticToken}`),
      req("bad-payload", "client.apply", { mode: "integration", clientId: "opencode" }),
    ], ws.env);

    expect(exitCode).toBe(0);
    expect(responses).toHaveLength(4);
    expect(responses[0]!.ok).toBe(false);
    expect(responses[0]!.error?.code).toBe("INVALID_JSON");
    expect(responses[1]!.error?.code).toBe("UNSUPPORTED_VERSION");
    expect(responses[2]!.error?.code).toBe("UNKNOWN_OPERATION");
    expect(responses[2]!.error?.message).not.toContain(syntheticToken);
    expect(responses[3]!.error?.code).toBe("INVALID_REQUEST");
  });

  test("client.prepare -> client.apply writes integration config and rejects concurrent edits via CAS", async () => {
    const ws = createTempWorkspace();
    const opencodeDir = join(ws.xdgConfig, "opencode");
    const opencodePath = join(opencodeDir, "opencode.json");
    mkdirSync(opencodeDir, { recursive: true });
    const initialText = `${JSON.stringify({ theme: "dark" }, null, 2)}\n`;
    writeFileSync(opencodePath, initialText, "utf8");

    const baseParams = {
      mode: "integration",
      clientId: "opencode",
      operation: "apply",
      port: 14555,
      home: ws.home,
      env: { HOME: ws.home, XDG_CONFIG_HOME: ws.xdgConfig },
      storeRoot: join(ws.ocxHome, "integrations"),
      models: [{ namespaced: "openai/gpt-5", provider: "openai", id: "gpt-5" }],
    };

    const prep = await runWorkerBatch([req("prep-1", "client.prepare", baseParams)], ws.env);
    expect(prep.exitCode).toBe(0);
    expect(prep.responses[0]!.ok).toBe(true);
    const prepResult = prep.responses[0]!.result!;
    const plan = prepResult.plan as { fingerprint: string; canApply: boolean; willChange: boolean };
    const preImage = prepResult.preImage as { existed: boolean; sha256: string | null };
    expect(plan.canApply).toBe(true);
    expect(plan.willChange).toBe(true);
    expect(preImage.existed).toBe(true);
    expect(preImage.sha256).toBe(sha256(initialText));
    expect(readFileSync(opencodePath, "utf8")).toBe(initialText);

    const concurrentText = `${JSON.stringify({ theme: "light", concurrentUserKey: true }, null, 2)}\n`;
    writeFileSync(opencodePath, concurrentText, "utf8");

    const conflict = await runWorkerBatch([
      req("apply-conflict", "client.apply", {
        ...baseParams,
        expectedPlanFingerprint: plan.fingerprint,
        expectedExisted: preImage.existed,
        expectedPreImageSha256: preImage.sha256,
      }),
    ], ws.env);
    expect(conflict.exitCode).toBe(0);
    expect(conflict.responses[0]!.ok).toBe(false);
    expect(conflict.responses[0]!.error?.code).toBe("CONCURRENT_EDIT_CONFLICT");
    expect(conflict.responses[0]!.error?.retryable).toBe(true);
    expect(readFileSync(opencodePath, "utf8")).toBe(concurrentText);

    const prep2 = await runWorkerBatch([req("prep-2", "client.prepare", baseParams)], ws.env);
    const plan2 = prep2.responses[0]!.result!.plan as { fingerprint: string };
    const preImage2 = prep2.responses[0]!.result!.preImage as { existed: boolean; sha256: string };
    const applied = await runWorkerBatch([
      req("apply-ok", "client.apply", {
        ...baseParams,
        expectedPlanFingerprint: plan2.fingerprint,
        expectedExisted: preImage2.existed,
        expectedPreImageSha256: preImage2.sha256,
      }),
    ], ws.env);
    expect(applied.exitCode).toBe(0);
    expect(applied.responses[0]!.ok).toBe(true);
    expect(applied.responses[0]!.result?.outcome).toBe("applied");
    const updated = JSON.parse(readFileSync(opencodePath, "utf8")) as Record<string, unknown>;
    expect(updated.concurrentUserKey).toBe(true);
    expect(updated.provider).toBeDefined();
    expect(existsSync(join(ws.ocxHome, "ocx.db"))).toBe(false);

    const appliedOpId = applied.responses[0]!.result!.opId as string;
    expect(typeof appliedOpId).toBe("string");

    const restoreParams = { ...baseParams, operation: "restore", opId: appliedOpId };
    const prepRestore = await runWorkerBatch([req("prep-restore", "client.prepare", restoreParams)], ws.env);
    expect(prepRestore.responses[0]!.ok).toBe(true);
    const restorePlan = prepRestore.responses[0]!.result!.plan as { fingerprint: string; canApply: boolean };
    const restorePre = prepRestore.responses[0]!.result!.preImage as { existed: boolean; sha256: string };
    expect(restorePlan.canApply).toBe(true);
    expect(restorePre.existed).toBe(true);
    expect(restorePre.sha256).toBe(sha256(readFileSync(opencodePath, "utf8")));

    const restored = await runWorkerBatch([
      req("apply-restore", "client.apply", {
        ...restoreParams,
        expectedPlanFingerprint: restorePlan.fingerprint,
        expectedExisted: restorePre.existed,
        expectedPreImageSha256: restorePre.sha256,
      }),
    ], ws.env);
    expect(restored.responses[0]!.ok).toBe(true);
    expect(restored.responses[0]!.result?.outcome).toBe("applied");
    expect(readFileSync(opencodePath, "utf8")).toBe(concurrentText);
  });

  test("client.prepare -> client.apply file-cas protects .claude.json from concurrent clobbering", async () => {
    const ws = createTempWorkspace();
    const claudeJsonPath = join(ws.home, ".claude.json");
    const initial = `${JSON.stringify({ numStartups: 1, projects: { a: true } }, null, 2)}\n`;
    writeFileSync(claudeJsonPath, initial, "utf8");

    const prep = await runWorkerBatch([
      req("cas-prep", "client.prepare", {
        mode: "file-cas",
        targetPath: claudeJsonPath,
        format: "json",
        jsonPatch: { ocxMarker: "v1" },
      }),
    ], ws.env);
    expect(prep.exitCode).toBe(0);
    expect(prep.responses[0]!.ok).toBe(true);
    const preImage = prep.responses[0]!.result!.preImage as { existed: boolean; sha256: string };
    expect(preImage.sha256).toBe(sha256(initial));

    const concurrent = `${JSON.stringify({ numStartups: 2, projects: { a: true, b: true } }, null, 2)}\n`;
    writeFileSync(claudeJsonPath, concurrent, "utf8");

    const rejected = await runWorkerBatch([
      req("cas-conflict", "client.apply", {
        mode: "file-cas",
        targetPath: claudeJsonPath,
        format: "json",
        jsonPatch: { ocxMarker: "v1" },
        expectedExisted: true,
        expectedPreImageSha256: preImage.sha256,
      }),
    ], ws.env);
    expect(rejected.responses[0]!.ok).toBe(false);
    expect(rejected.responses[0]!.error?.code).toBe("CONCURRENT_EDIT_CONFLICT");
    expect(readFileSync(claudeJsonPath, "utf8")).toBe(concurrent);

    const applied = await runWorkerBatch([
      req("cas-apply", "client.apply", {
        mode: "file-cas",
        targetPath: claudeJsonPath,
        format: "json",
        jsonPatch: { ocxMarker: "v1" },
        expectedExisted: true,
        expectedPreImageSha256: sha256(concurrent),
      }),
    ], ws.env);
    expect(applied.responses[0]!.ok).toBe(true);
    const finalDoc = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    expect(finalDoc.numStartups).toBe(2);
    expect(finalDoc.ocxMarker).toBe("v1");

    const missingParentDir = join(ws.home, "nonexistent-parent-dir");
    const missingParentConflict = await runWorkerBatch([
      req("cas-missing-dir", "client.apply", {
        mode: "file-cas",
        targetPath: join(missingParentDir, "file.json"),
        format: "json",
        jsonPatch: { a: 1 },
        expectedExisted: true,
        expectedPreImageSha256: sha256("{}"),
      }),
    ], ws.env);
    expect(missingParentConflict.responses[0]!.ok).toBe(false);
    expect(missingParentConflict.responses[0]!.error?.code).toBe("CONCURRENT_EDIT_CONFLICT");
    expect(existsSync(missingParentDir)).toBe(false);

    const symlinkTarget = join(ws.home, "symlinked-claude.json");
    symlinkSync(claudeJsonPath, symlinkTarget);
    const symlinkRefused = await runWorkerBatch([
      req("cas-symlink", "client.prepare", {
        mode: "file-cas",
        targetPath: symlinkTarget,
        format: "json",
        jsonPatch: { a: 1 },
      }),
    ], ws.env);
    expect(symlinkRefused.responses[0]!.ok).toBe(false);
    expect(symlinkRefused.responses[0]!.error?.code).toBe("REFUSED");

    const protoPatch = '{"id":"cas-proto","version":1,"op":"client.prepare","params":{"mode":"file-cas","targetPath":'
      + JSON.stringify(claudeJsonPath) + ',"format":"json","jsonPatch":{"__proto__":{"polluted":true}}}}';
    const protoRefused = await runWorkerBatch([protoPatch], ws.env);
    expect(protoRefused.responses[0]!.ok).toBe(false);
    expect(protoRefused.responses[0]!.error?.code).toBe("REFUSED");
  });

  test("codex-settings.apply enforces role-model CAS and prompt-layers stale revision conflict", async () => {
    const ws = createTempWorkspace();
    const agentsDir = join(ws.codexHome, "agents");
    mkdirSync(agentsDir, { recursive: true });
    const rolePath = join(agentsDir, "reviewer.toml");
    const roleBefore = 'model = "gpt-4.1"\n';
    writeFileSync(rolePath, roleBefore, "utf8");

    const staleRole = await runWorkerBatch([
      req("role-stale", "codex-settings.apply", {
        target: "role-model",
        codexHome: ws.codexHome,
        role: "reviewer",
        model: "gpt-5",
        expectedPreImageSha256: sha256("different-content"),
      }),
    ], ws.env);
    expect(staleRole.responses[0]!.ok).toBe(false);
    expect(staleRole.responses[0]!.error?.code).toBe("CONCURRENT_EDIT_CONFLICT");
    expect(readFileSync(rolePath, "utf8")).toBe(roleBefore);

    const okRole = await runWorkerBatch([
      req("role-ok", "codex-settings.apply", {
        target: "role-model",
        codexHome: ws.codexHome,
        role: "reviewer",
        model: "gpt-5",
        expectedPreImageSha256: sha256(roleBefore),
      }),
    ], ws.env);
    expect(okRole.responses[0]!.ok).toBe(true);
    expect(okRole.responses[0]!.result?.outcome).toBe("applied");
    expect(readFileSync(rolePath, "utf8")).toContain('model = "gpt-5"');

    const stalePrompt = await runWorkerBatch([
      req("prompt-stale", "codex-settings.apply", {
        target: "prompt-layers",
        action: "set-toggle",
        codexHome: ws.codexHome,
        toggleId: "fast_mode",
        enabled: true,
        revision: "stale-rev-0000",
      }),
      req("role-traversal", "codex-settings.apply", {
        target: "role-model",
        codexHome: ws.codexHome,
        role: "../../config",
        model: "gpt-5",
        expectedPreImageSha256: sha256("probe"),
      }),
      req("role-unknown", "codex-settings.apply", {
        target: "role-model",
        codexHome: ws.codexHome,
        role: "nonexistent-role",
        model: "gpt-5",
        expectedPreImageSha256: sha256("probe"),
      }),
      req("prompt-bad-layers", "codex-settings.apply", {
        target: "prompt-layers",
        action: "write-custom-layers",
        codexHome: ws.codexHome,
        revision: "rev-1",
        layers: [null],
      }),
      req("prompt-bad-selection", "codex-settings.apply", {
        target: "prompt-layers",
        action: "select-base",
        codexHome: ws.codexHome,
        revision: "rev-1",
        selection: { kind: "variant" },
      }),
    ], ws.env);
    expect(stalePrompt.responses[0]!.ok).toBe(false);
    expect(["CONCURRENT_EDIT_CONFLICT", "REFUSED"]).toContain(stalePrompt.responses[0]!.error?.code ?? "");
    expect(stalePrompt.responses[1]!.ok).toBe(false);
    expect(stalePrompt.responses[1]!.error?.code).toBe("INVALID_REQUEST");
    expect(existsSync(join(ws.root, "config.toml.lock"))).toBe(false);
    expect(stalePrompt.responses[2]!.ok).toBe(false);
    expect(stalePrompt.responses[2]!.error?.code).toBe("REFUSED");
    expect(existsSync(join(agentsDir, "nonexistent-role.toml.lock"))).toBe(false);
    expect(stalePrompt.responses[3]!.ok).toBe(false);
    expect(stalePrompt.responses[3]!.error?.code).toBe("INVALID_REQUEST");
    expect(stalePrompt.responses[4]!.ok).toBe(false);
    expect(stalePrompt.responses[4]!.error?.code).toBe("INVALID_REQUEST");

    const codexConfigPath = join(ws.codexHome, "config.toml");
    writeFileSync(codexConfigPath, 'model = "gpt-5"\n', "utf8");
    const staleConfigInject = await runWorkerBatch([
      req("cfg-stale", "codex-settings.apply", {
        target: "config-inject",
        port: 14555,
        explicitConnect: true,
        expectedPreImageSha256: sha256("outdated-config"),
      }),
    ], ws.env);
    expect(staleConfigInject.responses[0]!.ok).toBe(false);
    expect(staleConfigInject.responses[0]!.error?.code).toBe("CONCURRENT_EDIT_CONFLICT");
    expect(staleConfigInject.responses[0]!.error?.retryable).toBe(true);
    expect(readFileSync(codexConfigPath, "utf8")).toBe('model = "gpt-5"\n');
  });

  test("routing.restore and codex-app.restart delegate cleanly without touching ocx.db", async () => {
    const ws = createTempWorkspace();
    const { responses, exitCode } = await runWorkerBatch([
      req("restore-1", "routing.restore", { targets: ["codex"] }),
      req("restart-1", "codex-app.restart", { mode: "desktop-app" }),
    ], ws.env);

    expect(exitCode).toBe(0);
    expect(responses).toHaveLength(2);
    expect(responses[0]!.ok).toBe(true);
    expect(responses[0]!.result?.outcome).toBe("restored");
    expect(responses[1]!.ok).toBe(true);
    expect(responses[1]!.result?.mode).toBe("desktop-app");
    expect(responses[1]!.result?.reason).toBe("test_environment");
    expect(existsSync(join(ws.ocxHome, "ocx.db"))).toBe(false);
    expect(existsSync(join(ws.ocxHome, "home-lease.sqlite"))).toBe(false);
  });

  test("exits cleanly on SIGTERM without hanging", async () => {
    const ws = createTempWorkspace();
    const proc = Bun.spawn([process.execPath, WORKER_SCRIPT], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: ws.env,
    });
    proc.stdin.write(`${req("sig-ping", "worker.ping")}\n`);

    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let line = "";
    while (!line.includes("\n")) {
      const next = await reader.read();
      if (next.done) break;
      line += decoder.decode(next.value, { stream: true });
    }
    reader.releaseLock();

    const parsed = JSON.parse(line.trim()) as WorkerResponse;
    expect(parsed.ok).toBe(true);
    expect(parsed.id).toBe("sig-ping");

    proc.kill("SIGTERM");
    const exitCode = await proc.exited;
    expect(exitCode).toBe(143);
  });

  test("preserves ExportModel metadata across integration prepare and apply", async () => {
    const ws = createTempWorkspace();
    const factoryDir = join(ws.home, ".factory");
    const droidPath = join(factoryDir, "settings.json");
    const opencodeDir = join(ws.xdgConfig, "opencode");
    const opencodePath = join(opencodeDir, "opencode.json");
    mkdirSync(factoryDir, { recursive: true });
    mkdirSync(opencodeDir, { recursive: true });
    writeFileSync(droidPath, "{}\n", "utf8");
    writeFileSync(opencodePath, "{}\n", "utf8");

    const richModel = {
      namespaced: "openai/gpt-5",
      provider: "openai",
      id: "gpt-5",
      displayName: "GPT-5",
      contextWindow: 400000,
      maxInputTokens: 272000,
      maxTokens: 128000,
      defaultMaxTokens: 32000,
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "high",
      fastRowAvailable: true,
      supportsThinkingToggle: false,
      supportsReasoningEffort: true,
      defaultThinkingEnabled: false,
      supportsTools: true,
      supportsReasoning: true,
      supportsReasoningSummaries: true,
    };

    const droidParams = {
      mode: "integration",
      clientId: "droid",
      operation: "apply",
      port: 14555,
      home: ws.home,
      env: { HOME: ws.home, XDG_CONFIG_HOME: ws.xdgConfig },
      storeRoot: join(ws.ocxHome, "integrations"),
      models: [richModel],
      droidReasoningDefaults: { "openai/gpt-5": "high" },
    };
    const droidPrep = await runWorkerBatch([req("droid-prep", "client.prepare", droidParams)], ws.env);
    expect(droidPrep.responses[0]!.ok).toBe(true);
    const droidPlan = droidPrep.responses[0]!.result!.plan as { fingerprint: string; canApply: boolean };
    const droidPre = droidPrep.responses[0]!.result!.preImage as { existed: boolean; sha256: string };
    expect(droidPlan.canApply).toBe(true);

    const droidApply = await runWorkerBatch([
      req("droid-apply", "client.apply", {
        ...droidParams,
        expectedPlanFingerprint: droidPlan.fingerprint,
        expectedExisted: droidPre.existed,
        expectedPreImageSha256: droidPre.sha256,
      }),
    ], ws.env);
    expect(droidApply.responses[0]!.ok).toBe(true);
    const droidConfig = JSON.parse(readFileSync(droidPath, "utf8")) as {
      customModels: Array<{ model: string; noImageSupport: boolean; extraHeaders?: Record<string, string> }>;
    };
    const primaryRow = droidConfig.customModels.find(row => row.model === "openai/gpt-5");
    const fastRow = droidConfig.customModels.find(row => row.model === "openai/gpt-5--fast");
    expect(primaryRow?.noImageSupport).toBe(false);
    expect(primaryRow?.extraHeaders?.["x-opencodex-droid-default-effort"]).toBe("high");
    expect(fastRow?.noImageSupport).toBe(false);

    const opencodeParams = {
      mode: "integration",
      clientId: "opencode",
      operation: "apply",
      port: 14555,
      home: ws.home,
      env: { HOME: ws.home, XDG_CONFIG_HOME: ws.xdgConfig },
      storeRoot: join(ws.ocxHome, "integrations"),
      models: [richModel],
    };
    const ocPrep = await runWorkerBatch([req("oc-prep", "client.prepare", opencodeParams)], ws.env);
    const ocPlan = ocPrep.responses[0]!.result!.plan as { fingerprint: string };
    const ocPre = ocPrep.responses[0]!.result!.preImage as { existed: boolean; sha256: string };
    const ocApply = await runWorkerBatch([
      req("oc-apply", "client.apply", {
        ...opencodeParams,
        expectedPlanFingerprint: ocPlan.fingerprint,
        expectedExisted: ocPre.existed,
        expectedPreImageSha256: ocPre.sha256,
      }),
    ], ws.env);
    expect(ocApply.responses[0]!.ok).toBe(true);
    const ocConfig = JSON.parse(readFileSync(opencodePath, "utf8")) as {
      provider: {
        opencodex: {
          models: Record<string, {
            limit?: { context?: number; input?: number; output?: number };
            modalities?: { input?: string[] };
            variants?: Record<string, unknown>;
          }>;
        };
      };
    };
    const exportedModels = ocConfig.provider.opencodex.models;
    expect(exportedModels["openai/gpt-5"]?.limit?.input).toBe(272000);
    expect(exportedModels["openai/gpt-5"]?.modalities?.input).toContain("image");
    expect(exportedModels["openai/gpt-5"]?.variants).toHaveProperty("high");
    expect(exportedModels["openai/gpt-5--fast"]).toBeDefined();

    const invalidMeta = await runWorkerBatch([
      req("bad-meta", "client.prepare", {
        ...opencodeParams,
        models: [{ namespaced: "openai/gpt-5", provider: "openai", id: "gpt-5", inputModalities: [42] }],
      }),
    ], ws.env);
    expect(invalidMeta.responses[0]!.ok).toBe(false);
    expect(invalidMeta.responses[0]!.error?.code).toBe("INVALID_REQUEST");
  });

  test("refuses file-cas prepare and apply on invalid UTF-8 bytes without modifying the file", async () => {
    const ws = createTempWorkspace();
    const targetPath = join(ws.home, "non-utf8.json");
    const rawBytes = Buffer.from([0x7b, 0x22, 0x6b, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d, 0x0a]);
    writeFileSync(targetPath, rawBytes);
    const rawSha = createHash("sha256").update(rawBytes).digest("hex");

    const { responses, exitCode } = await runWorkerBatch([
      req("utf8-prep", "client.prepare", {
        mode: "file-cas",
        targetPath,
        format: "json",
        jsonPatch: { ocxMarker: "v1" },
      }),
      req("utf8-apply", "client.apply", {
        mode: "file-cas",
        targetPath,
        format: "json",
        jsonPatch: { ocxMarker: "v1" },
        expectedExisted: true,
        expectedPreImageSha256: rawSha,
      }),
    ], ws.env);

    expect(exitCode).toBe(0);
    expect(responses[0]!.ok).toBe(false);
    expect(responses[0]!.error?.code).toBe("REFUSED");
    expect(responses[0]!.error?.message).toContain("UTF-8");
    expect(responses[1]!.ok).toBe(false);
    expect(responses[1]!.error?.code).toBe("REFUSED");
    expect(readFileSync(targetPath).equals(rawBytes)).toBe(true);
  });

  test("codex-app.restart full mode with port preserves macOS lifecycle and forwards port", async () => {
    resetCodexRestartInFlightForTests();
    let capturedIo: CodexRestartServiceIo | undefined;
    let capturedOptions: { port?: number } | undefined;
    let syncedPort: number | undefined;
    const signalled: number[] = [];
    const sshEvents: string[] = [];

    const initialOwner: SshAppServerOwner = { pid: 41, startedAtMs: 100, socket: "/tmp/ocx-test.sock" };
    const replacementOwner: SshAppServerOwner = { pid: 42, startedAtMs: 200, socket: "/tmp/ocx-test.sock" };
    let currentOwner: SshAppServerOwner | null = initialOwner;
    const macSsh: SshAppServerIo = {
      owner: async () => currentOwner ? { kind: "owned", owner: currentOwner } : { kind: "absent" },
      ready: async () => true,
      idle: async () => true,
      sameProcess: owner => currentOwner?.pid === owner.pid,
      stop: ({ pid }, signal) => {
        sshEvents.push(`stop:${pid}:${signal}`);
        currentOwner = null;
      },
      start: async () => {
        sshEvents.push("start");
        currentOwner = replacementOwner;
      },
      now: () => 1_000,
      sleep: async () => {},
    };

    const res = await handleCodexAppRestart("restart-full-port", { mode: "full", port: 14555 }, {
      performRestart: async (io, options) => {
        capturedIo = io;
        capturedOptions = options;
        return performCodexRestart({
          ...io,
          macSsh,
          syncCatalog: async port => {
            syncedPort = port;
            return true;
          },
          resetStateCache: () => {},
          desktopPickerState: async () => "current",
          catalogBinding: async () => "same",
          collectState: () => ({
            state: "stale",
            catalogMtimeMs: 10,
            processes: [{ pid: 60, startedAtMs: 1 }, { pid: 70, startedAtMs: 2 }],
          }),
          listProcesses: () => [
            { pid: 60, commandLine: "/Applications/Codex.app/Contents/Resources/codex app-server --listen stdio://" },
            { pid: 70, commandLine: "/usr/local/bin/codex app-server --listen stdio://" },
          ],
          readStartMs: () => new Map([[60, 1], [70, 2]]),
          restart: targets => {
            for (const target of targets) signalled.push(target.pid);
            return { requested: targets.map(t => t.pid), stopped: targets.map(t => t.pid), surviving: [], failed: [] };
          },
        }, options);
      },
    });

    expect(res.ok).toBe(true);
    expect(capturedIo).toEqual({});
    expect(capturedOptions).toEqual({ port: 14555 });
    expect(syncedPort).toBe(14555);
    expect(sshEvents).toEqual(["stop:41:SIGTERM", "start"]);
    expect(signalled).toEqual([60]);
    if (res.ok) {
      expect(res.result.mode).toBe("full");
      expect(res.result.sshAppServer).toBe("restarted");
      expect(res.result.stopped).toEqual([41, 60]);
    }
  });
});
