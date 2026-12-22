import { afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createBatchClient } from "../../src/cli/openai-batch-wire";
import { prepareBatch } from "../../src/cli/openai-batch-input";
import { creationParentRefusal } from "../../src/lib/config-ownership-removal";
import { setWindowsOwnerAclRunnerForTests, windowsOwnerAclDefaultRunnerForTests } from "../../src/lib/windows-owner-acl";
import { hardenSecretDir } from "../../src/lib/windows-secret-acl";
import { batchCredential, handleOpenAiBatchCommand } from "../../src/cli/openai-batch";
import { usageLogPath } from "../../src/usage/log";
import * as z from "zod/v4";
import { loadConfig } from "../../src/config";
import { configDiagnosticsFromRaw, validateConfigCandidate } from "../../src/config/diagnostics";
import { getDefaultConfig } from "../../src/config/proxy-env";
import type { OcxConfig } from "../../src/types";

const job = { id: "batch_abc", input_file_id: "file-input", endpoint: "/v1/responses", metadata: { source: "ocx-responses-v1" }, status: "validating" };
const ok = (value: unknown) => Response.json(value);
const cfg = () => ({ openaiBatch: { enabled: true }, providers: { "openai-apikey": { adapter: "openai-responses", authMode: "key", baseUrl: "https://api.openai.com/v1", apiKey: "example" } } }) as unknown as OcxConfig;
// A person at a terminal with no proxy variables. CI runners set CI, which marks a run agent-driven.
const human: NodeJS.ProcessEnv = {};
const consent = { isatty: () => true, write: () => {}, confirm: async () => true };
const originalHome = process.env.OPENCODEX_HOME;
let home = "";
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "ocx-batch-home-")); process.env.OPENCODEX_HOME = home; });
afterEach(() => {
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});
const ledger = (): Array<Record<string, unknown>> => existsSync(usageLogPath())
  ? readFileSync(usageLogPath(), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>) : [];
const fake = (handler: (url: string, init: RequestInit) => Response | Promise<Response>) => ((u, i) => handler(String(u), i!)) as typeof fetch;
const never = () => { throw new Error("unexpected access"); };
function readOnlyConfig(): OcxConfig {
  const config = cfg();
  delete config.openaiBatch;
  config.openaiBatchAccess = "read-only";
  return config;
}

describe("deferred OpenAI Responses work", () => {
  test("a preview reads only named UTF-8 files, not credentials, and distinguishes duplicate basenames", async () => {
    const a = mkdtempSync(join(tmpdir(), "ocx-batch-a-")), b = mkdtempSync(join(tmpdir(), "ocx-batch-b-"));
    try {
      const paths = [join(a,"한글.txt"), join(b,"한글.txt")];
      writeFileSync(paths[0], "first"); writeFileSync(paths[1], "second"); writeFileSync(join(a,"private.txt"), "not requested");
      const p = prepareBatch("gpt-4.1-mini", "Summarize", paths);
      const rows = p.jsonl.trim().split("\n").map(v => JSON.parse(v));
      expect(rows.map(r => r.body.input)).toEqual(["first", "second"]);
      expect(rows.map(r => r.custom_id)).toEqual(["item-0001-한글.txt", "item-0002-한글.txt"]);
      expect(rows[0].body).toEqual({ model: "gpt-4.1-mini", instructions: "Summarize", input: "first", store: false });
      expect(p.jsonl).not.toContain(a); expect(p.jsonl).not.toContain("not requested");
      expect(await handleOpenAiBatchCommand(["submit","--model","gpt-4.1-mini","--prompt","Summarize","--file",paths[0],"--dry-run"], never, fake(never), human)).toBe(0);
      expect(() => prepareBatch("model", "summarize", [a])).toThrow(); expect(() => prepareBatch("model", "summarize", [paths[0], paths[0]])).toThrow();
      writeFileSync(paths[0], new Uint8Array([255,254,0])); expect(() => prepareBatch("model", "summarize", [paths[0]])).toThrow();
    } finally { rmSync(a, { recursive: true }); rmSync(b, { recursive: true }); }
  });
  test("one paid submit uploads once, then creates a persistent Responses job", async () => {
    const calls: string[] = [];
    const api = createBatchClient("unit", fake(async (u, i) => {
      calls.push(u); expect(i.redirect).toBe("error"); expect(new Headers(i.headers).get("authorization")).toBe("Bearer unit");
      if (calls.length === 1) {
        const form = i.body as FormData; expect(form.get("purpose")).toBe("batch");
        const row = JSON.parse(await (form.get("file") as Blob).text());
        expect(row.url).toBe("/v1/responses"); expect(row.body.input).toBe("Explain"); expect(row.body.service_tier).toBeUndefined();
        return ok({ id: "file-input" });
      }
      expect(JSON.parse(String(i.body))).toEqual({ input_file_id: "file-input", endpoint: "/v1/responses", completion_window: "24h", metadata: { source: "ocx-responses-v1" } });
      return ok(job);
    }));
    expect((await api.submit(prepareBatch("model", "Explain", []).jsonl)).id).toBe("batch_abc");
    expect(calls).toEqual(["https://api.openai.com/v1/files", "https://api.openai.com/v1/batches"]);
  });
  test("literal prompt operands preserve leading dashes without consuming dry-run", async () => {
    for (const prompt of ["-- Section heading", "- bullet"]) {
      let calls = 0;
      const api = fake(async (_url, init) => {
        if (++calls === 1) {
          const row = JSON.parse(await ((init.body as FormData).get("file") as Blob).text());
          expect(row.body.input).toBe(prompt);
          return ok({ id: "file-input" });
        }
        return ok(job);
      });
      expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt=" + prompt], cfg, api, human, undefined, consent)).toBe(0);
      expect(calls).toBe(2);
    }
    for (const args of [["--prompt", "--dry-run"], ["--prompt"], ["--prompt="], ["--prompt=first", "--prompt", "second"]]) {
      expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", ...args], never, fake(never), human)).toBe(2);
    }
    expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt=-- Section heading", "--dry-run"], never, fake(never), human)).toBe(0);
  });
  test("interrupted creation points to its input file, never repeats the paid attempt", async () => {
    let n=0; const api=createBatchClient("unit",fake(() => ++n===1 ? ok({ id:"file-input" }) : never()));
    await expect(api.submit("line")).rejects.toThrow("match input_file_id file-input"); expect(n).toBe(2);
  });
  test("separate reader merges shuffled successes, refusals and expired items; omissions stay missing", async () => {
    const response = (n: number, part: object) => ({ custom_id:"item-000"+n, response:{status_code:200,body:{status:"completed",output:[{type:"message",content:[part]}]}} });
    const api=createBatchClient("unit", fake(u => u.endsWith("/batches/batch_abc") ? ok({...job,status:"expired",output_file_id:"file-ok",error_file_id:"file-err",request_counts:{total:4,completed:2,failed:1}}) : new Response(u.endsWith("/file-ok/content") ? [response(3,{type:"refusal",refusal:"cannot"}),response(1,{type:"output_text",text:"answer"})].map(r=>JSON.stringify(r)).join("\n") : JSON.stringify({custom_id:"item-0002",error:{code:"batch_expired"}}))));
    const r=await api.results(job.id); expect(r.items.map(x=>[x.custom_id,x.outcome])).toEqual([["item-0001","ok"],["item-0002","error"],["item-0003","refusal"]]);
    expect(r.items[0].text).toBe("answer"); expect(r.items[1].code).toBe("batch_expired"); expect(r.missing).toBe(1); expect(r.complete).toBe(false);
  });
  test("rejects mismatched projects, response IDs and hostile file identifiers before download", async () => {
    for(const extra of [{id:"batch_other"},{metadata:{}},{output_file_id:"//elsewhere/key"}]) {
      let n=0; const api=createBatchClient("unit",fake(()=>{ n++;return ok({...job,...extra}); }));
      await expect(api.results(job.id)).rejects.toThrow(); expect(n).toBe(1);
    }
    await expect(createBatchClient("x",fake(never)).status("../files/input")).rejects.toThrow("batch_ID");
  });
  test("pending job has no fabricated result; Project search can continue past an unrelated page", async () => {
    const api=createBatchClient("k",fake(u => u.includes("limit=100") ? ok({data:[{...job,metadata:{}}],has_more:true,last_id:"batch_page"}): ok(job)));
    expect(await api.list()).toEqual({ jobs:[],next_after:"batch_page" });
    const r=await api.results(job.id); expect(r.items).toEqual([]); expect(r.complete).toBe(false);
  });
  test("key custody: refuse ineligible providers, project/transport overrides and hard denials before resolving any secret", () => {
    const config=cfg(); expect(batchCredential(config,"model",() => "unit",human)).toBe("unit");
    for(const patch of [{disabled:true},{authMode:"forward"},{baseUrl:"https://api.openai.com.example/v1"},{headers:{"OpenAI-Project":"another"}},{proxy:"http://example.invalid"},{apiKey:"keychain:other/key"},{apiKeyPool:[{id:"a",key:"example",disabled:true}]}]) {
      const c=cfg(); Object.assign(c.providers["openai-apikey"],patch); let calls=0;
      expect(()=>batchCredential(c,"model",()=>{ calls++; return "unit"; },human)).toThrow(); expect(calls).toBe(0);
    }
    config.deniedModels=["openai-apikey/model"]; expect(()=>batchCredential(config,"model",never,human)).toThrow("blocked");
  });
  test("qualified redirects refuse only destinations ordinary routing would follow", () => {
    for (const scenario of [
      { target: "other/model", patch: {}, refused: true },
      { target: "other/model", patch: { disabled: true }, refused: false },
      { target: "other/model", patch: { authMode: "forward" }, refused: false },
      { target: "other/model", patch: { apiKey: "" }, refused: false },
      { target: "other/model", patch: { apiKey: "", authMode: "local" }, refused: true },
      { target: "openai-apikey/another", patch: {}, refused: false },
      { target: "missing/model", patch: {}, refused: false },
    ]) {
      const config = cfg();
      config.providers.other = { adapter: "openai-chat", baseUrl: "https://other.invalid/v1", apiKey: "example", ...scenario.patch } as typeof config.providers.other;
      config.blockedModelRedirects = { "openai-apikey/gpt-4.1-mini": scenario.target };
      let resolutions = 0;
      const run = () => batchCredential(config, "gpt-4.1-mini", () => { resolutions++; return "unit"; }, human);
      if (scenario.refused) expect(run).toThrow("blocked or redirected");
      else expect(run()).toBe("unit");
      expect(resolutions).toBe(scenario.refused ? 0 : 1);
    }
    const config = cfg(); config.blockedModelRedirects = { "gpt-4.1-mini": "other-model" };
    expect(() => batchCredential(config, "gpt-4.1-mini", never, human)).toThrow("blocked or redirected");
  });
});

describe("offline Batch JSONL export", () => {
  // Other software can widen the permissions on a Windows user's TEMP, and export then refuses it on
  // purpose (#10020). On such a machine each test directory is made private and still gets the real
  // check, while the directories above it, which the tests cannot choose, are reported as trusted.
  // Never on CI: there a refused TEMP must fail, or a broken ancestor check would hide itself here.
  let openTemp = false;
  beforeAll(() => { openTemp = process.platform === "win32" && !process.env.CI && creationParentRefusal(realpathSync.native(tmpdir())) !== null; });
  beforeEach(() => {
    if (!openTemp) return;
    hardenSecretDir(home, { required: true });
    setWindowsOwnerAclRunnerForTests(checkOnlyInsideHome);
  });
  afterEach(() => { if (openTemp) setWindowsOwnerAclRunnerForTests(null); });

  const checkOnlyInsideHome: typeof windowsOwnerAclDefaultRunnerForTests = (entries, timeout) => {
    const root = realpathSync.native(home).toLowerCase();
    const outside = entries.findIndex(entry => !realpathSync.native(entry.path).toLowerCase().startsWith(root));
    if (outside === -1) return windowsOwnerAclDefaultRunnerForTests(entries, timeout);
    const checked = windowsOwnerAclDefaultRunnerForTests(entries.slice(0, outside), timeout);
    const lines = (typeof checked.stdout === "string" ? checked.stdout : Buffer.from(checked.stdout).toString("utf8")).trimEnd().split(/\r?\n/);
    if (lines.pop() !== "END") return { ...checked, success: false };
    const above = entries.slice(outside).map((_, index) => "E|" + (outside + index) + "|S-1-5-18|4|0");
    return { ...checked, stdout: [...lines, ...above, "END", ""].join("\n") };
  };

  const model = "gpt-4.1-mini";
  const prompt = "한 줄로 요약";
  const submit = ["submit", "--model", model, "--prompt", prompt];

  test("writes the prepared UTF-8 JSONL bytes and reports their SHA-256 without config or network", async () => {
    const input = join(home, "한글 input.txt");
    const output = join(home, "batch input.jsonl");
    const source = "첫 줄\n둘째 줄\n";
    writeFileSync(input, source);
    const expected = Buffer.from(prepareBatch(model, prompt, [input]).jsonl, "utf8");
    const load = mock(never);
    const fetcher = mock(never);
    const out = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleOpenAiBatchCommand([...submit, "--file", input, "--dry-run", "--output", output, "--json"], load, fake(fetcher), human)).toBe(0);
      expect(out).toHaveBeenCalledTimes(1);
      const exported = readFileSync(output);
      expect(exported).toEqual(expected);
      expect(exported.at(-1)).toBe(0x0a);
      if (process.platform === "win32") {
        const { verifyWindowsPrivateEntries, WINDOWS_OWNER_ACL_TIMEOUT_MS } = await import("../../src/lib/windows-owner-acl");
        expect(verifyWindowsPrivateEntries([{ path: output, directory: false }], WINDOWS_OWNER_ACL_TIMEOUT_MS)).toBe(true);
      } else {
        expect(statSync(output).mode & 0o077).toBe(0);
      }
      expect(JSON.parse(String(out.mock.calls[0]?.[0]))).toMatchObject({
        submitted: false,
        model,
        count: 1,
        bytes: exported.length,
        sha256: createHash("sha256").update(exported).digest("hex"),
        creation: { endpoint: "/v1/responses", completion_window: "24h", metadata: { source: "ocx-responses-v1" } },
        output: realpathSync.native(output),
      });
      expect(await handleOpenAiBatchCommand(["review", "--input", output, "--project", "proj_A", "--json"], load, fake(fetcher), human)).toBe(0);
      expect(JSON.parse(String(out.mock.calls[1]?.[0]))).toMatchObject({
        reviewed_project: "proj_A", sha256: createHash("sha256").update(exported).digest("hex"), bytes: exported.length,
      });
      expect(readFileSync(input, "utf8")).toBe(source);
      expect(readdirSync(home).sort()).toEqual(["batch input.jsonl", "한글 input.txt"]);
      expect(load).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
      expect(ledger()).toEqual([]);
    } finally { out.mockRestore(); }
  });

  test("refuses an existing output or the input itself without replacing files or leaving partial artifacts", async () => {
    const input = join(home, "input.txt");
    const output = join(home, "existing.jsonl");
    writeFileSync(input, "source input\n");
    writeFileSync(output, "previous batch\n");
    const load = mock(never);
    const fetcher = mock(never);
    const out = spyOn(console, "log").mockImplementation(() => {});
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const destination of [output, input]) {
        expect(await handleOpenAiBatchCommand([...submit, "--file", input, "--dry-run", "--output", destination, "--json"], load, fake(fetcher), human)).not.toBe(0);
        expect(readFileSync(input, "utf8")).toBe("source input\n");
        expect(readFileSync(output, "utf8")).toBe("previous batch\n");
        expect(readdirSync(home).sort()).toEqual(["existing.jsonl", "input.txt"]);
      }
      expect(out).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
    } finally { out.mockRestore(); err.mockRestore(); }
  });

  for (const action of ["keep", "replace", "remove"] as const) {
    test(`unconfirmed Batch publication cleans up only its own link (${action})`, async () => {
      const ownership = await import("../../src/lib/config-ownership-removal");
      const { exportBatchFile } = await import("../../src/cli/openai-batch-export");
      const target = join(home, "review.jsonl");
      const original = ownership.canonicalRootUnchanged;
      let injected = false;
      const check = spyOn(ownership, "canonicalRootUnchanged").mockImplementation((...args) => {
        if (!injected && existsSync(target)) {
          injected = true;
          if (action !== "keep") unlinkSync(target);
          if (action === "replace") writeFileSync(target, "other output", { flag: "wx" });
          return false;
        }
        return original(...args);
      });
      try {
        await expect(exportBatchFile(target, "{}\n")).rejects.toThrow("could not be confirmed");
      } finally { check.mockRestore(); }
      expect(injected).toBe(true);
      expect(readdirSync(home)).toEqual(action === "replace" ? ["review.jsonl"] : []);
      if (action === "replace") expect(readFileSync(target, "utf8")).toBe("other output");
      if (action === "keep") {
        await exportBatchFile(target, "{}\n");
        expect(readFileSync(target, "utf8")).toBe("{}\n");
      }
    });
  }

  test("requires the same selected output directory and filesystem identity at publication", async () => {
    const { checkBatchParent } = await import("../../src/cli/openai-batch-export");
    const selected = checkBatchParent(home);
    const { dev, ino } = selected.identity;
    expect(() => checkBatchParent(home, { ...selected, identity: { dev, ino: ino + 1n } })).toThrow("output directory");
    expect(() => checkBatchParent(home, { ...selected, identity: { dev: dev + 1n, ino } })).toThrow("output directory");
    expect(() => checkBatchParent(home, { ...selected, path: dirname(selected.path) })).toThrow("output directory");
    expect(readdirSync(home)).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("trusted staging cannot authorize a shared POSIX output parent or ancestor", async () => {
    const root = mkdtempSync(join(realpathSync("/tmp"), "ocx-batch-policy-"));
    const shared = mkdtempSync(join(root, "shared-"));
    const trusted = mkdtempSync(join(root, "private-"));
    const { createBatchStage } = await import("../../src/cli/openai-batch-stage");
    const { exportBatchFile } = await import("../../src/cli/openai-batch-export");
    try {
      const nested = mkdtempSync(join(shared, "private-"));
      chmodSync(shared, 0o777);
      await expect(createBatchStage(shared, [shared])).rejects.toThrow("trusted staging directory");
      expect(dirname(await createBatchStage(shared, [trusted]))).toBe(trusted);
      for (const directory of [shared, nested]) {
        const before = readdirSync(directory);
        await expect(exportBatchFile(join(directory, "batch.jsonl"), "{}\n")).rejects.toThrow("output directory");
        expect(readdirSync(directory)).toEqual(before);
      }
      if (process.geteuid?.() !== 0) {
        const readOnly = mkdtempSync(join(root, "read-only-"));
        chmodSync(readOnly, 0o500);
        expect(dirname(await createBatchStage(shared, [readOnly, trusted]))).toBe(trusted);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "win32")("refuses an unverified output parent before attempting fallback staging", async () => {
    const load = mock(never);
    const fetcher = mock(never);
    const out = spyOn(console, "log").mockImplementation(() => {});
    const err = spyOn(console, "error").mockImplementation(() => {});
    const output = join(home, "private-filename.jsonl");
    const before = readdirSync(home).sort();
    const checked: string[][] = [];
    setWindowsOwnerAclRunnerForTests(entries => {
      checked.push(entries.map(entry => entry.path));
      return { success: false, timedOut: true, stdout: "" };
    });
    try {
      const preview = [...submit, "--dry-run", "--json"];
      expect(await handleOpenAiBatchCommand([...preview, "--output", output], load, fake(fetcher), human)).not.toBe(0);
      expect(checked).toHaveLength(1);
      expect(checked[0][0]).toBe(home);
      expect(out).not.toHaveBeenCalled();
      const message = err.mock.calls.flat().join(" ");
      expect(message).toContain("output directory");
      expect(message).toContain("volume root");
      expect(message).toContain("keep --dry-run");
      expect(message).toContain("omit --output");
      expect(message).not.toContain(prompt);
      expect(message).not.toContain(home);
      expect(message).not.toContain("private-filename");
      expect(readdirSync(home).sort()).toEqual(before);
      expect(await handleOpenAiBatchCommand(preview, load, fake(fetcher), human)).toBe(0);
      expect(JSON.parse(String(out.mock.calls[0][0])).submitted).toBe(false);
      expect(load).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      setWindowsOwnerAclRunnerForTests(null);
      err.mockRestore();
      out.mockRestore();
    }
  });

  test.skipIf(process.platform !== "win32").each([
    [0, "can change the output directory itself."],
    [1, "can change its parent directory."],
    [2, "can change the directory 2 levels above it."],
  ])("names the refused directory by its position, %i levels up", async (refused, phrase) => {
    const { checkBatchParent } = await import("../../src/cli/openai-batch-export");
    const user = "S-1-5-21-1-2-3-1001";
    setWindowsOwnerAclRunnerForTests(entries => ({ success: true, timedOut: false, stdout: [
      "U|" + user + "|" + user + "|False",
      ...entries.flatMap((_, index) => ["E|" + index + "|" + user + "|4|1",
        "A|" + index + "|0|0|2032127|" + (index >= refused ? "S-1-5-21-9-9-9-1002" : user) + "|False"]),
      "END", "",
    ].join("\n") }));
    try {
      let message = "";
      try { checkBatchParent(home); } catch (error) { message = (error as Error).message; }
      expect(message).toContain(phrase);
      expect(message).toContain("volume root");
      expect(message).not.toContain(home);
      expect(message).not.toContain("S-1-5");
    } finally { setWindowsOwnerAclRunnerForTests(null); }
  });

  test.skipIf(process.platform !== "win32")("checks inherited permissions on the direct Windows staging parent", async () => {
    const { createBatchStage } = await import("../../src/cli/openai-batch-stage");
    const policies: string[][] = [];
    setWindowsOwnerAclRunnerForTests((entries, timeout) => {
      policies.push(entries.map(entry => "policy" in entry ? String(entry.policy) : "private"));
      return windowsOwnerAclDefaultRunnerForTests(entries, timeout);
    });
    let stage: string | undefined;
    try {
      stage = await createBatchStage(home);
      expect(policies.length).toBeGreaterThan(0);
      for (const [parent, ...ancestors] of policies) {
        expect(parent).toBe("write-private");
        expect(ancestors.every(policy => policy === "trusted-ancestry")).toBe(true);
      }
    } finally {
      setWindowsOwnerAclRunnerForTests(null);
      if (stage) rmSync(stage, { recursive: true });
    }
  });

  test("rejects --output without --dry-run before preparing input or reading config", async () => {
    const input = join(home, "missing.txt");
    const output = join(home, "batch.jsonl");
    const load = mock(never);
    const fetcher = mock(never);
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await handleOpenAiBatchCommand([...submit, "--file", input, "--output", output, "--json"], load, fake(fetcher), human)).toBe(2);
      expect(err.mock.calls.flat().join(" ")).toMatch(/--output requires --dry-run/);
      expect(readdirSync(home)).toEqual([]);
      expect(load).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
    } finally { err.mockRestore(); }
  });
});

describe("Batch safety boundaries", () => {
  const recordingFetch = (inits: RequestInit[]) => fake(async (url, init) => {
    inits.push(init);
    return url.endsWith("/files") ? ok({ id: "file-input" }) : ok(job);
  });
  const quiet = () => { const out = spyOn(console, "log").mockImplementation(() => {}); const err = spyOn(console, "error").mockImplementation(() => {}); return () => { out.mockRestore(); err.mockRestore(); }; };

  test("an inherited proxy from any proxy variable refuses before any key is resolved", () => {
    for (const env of [{ HTTPS_PROXY: "http://proxy.invalid:8080" }, { https_proxy: "http://proxy.invalid:8080" },
      { ALL_PROXY: "socks5://proxy.invalid:1080" }, { all_proxy: "socks5h://proxy.invalid:1080" }]) {
      let calls = 0;
      expect(() => batchCredential(cfg(), "model", () => { calls++; return "unit"; }, env)).toThrow("direct connection");
      expect(calls).toBe(0);
    }
    const viaProvider = cfg(); viaProvider.providers["openai-apikey"]!.proxy = "http://proxy.invalid:8080";
    const viaGlobal = cfg(); viaGlobal.proxy = "http://proxy.invalid:8080";
    const auto = cfg(); auto.proxy = "auto";
    for (const config of [viaProvider, viaGlobal, auto]) expect(() => batchCredential(config, "model", never, human)).toThrow("direct connection");
    // A provider proxy wins over a NO_PROXY exemption in the environment, so it still refuses.
    expect(() => batchCredential(viaProvider, "model", never, { NO_PROXY: "api.openai.com" })).toThrow("direct connection");
  });

  test("a direct route keeps the key off every proxy variable on every request", async () => {
    const proxied = { HTTPS_PROXY: "http://proxy.invalid:8080", ALL_PROXY: "socks5://proxy.invalid:1080" };
    const direct = cfg(); direct.providers["openai-apikey"]!.proxy = null as unknown as string;
    const exempt = cfg(); exempt.providers["openai-apikey"]!.noProxy = "api.openai.com";
    const globalExempt = cfg(); globalExempt.proxy = "http://proxy.invalid:8080"; globalExempt.noProxy = "api.openai.com";
    const restore = quiet();
    try {
      for (const config of [direct, exempt, globalExempt]) {
        expect(batchCredential(config, "model", () => "unit", proxied)).toBe("unit");
        const inits: RequestInit[] = [];
        expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt", "Explain"], () => config, recordingFetch(inits), proxied, undefined, consent)).toBe(0);
        expect(await handleOpenAiBatchCommand(["status", "batch_abc"], () => config, recordingFetch(inits), proxied)).toBe(0);
        expect(inits).toHaveLength(3);
        for (const init of inits) { expect((init as RequestInit & { proxy?: unknown }).proxy).toBe(false); expect(init.redirect).toBe("error"); }
      }
    } finally { restore(); }
  });

  test("an agent-driven paid submission is refused before config, key or network access", async () => {
    const restore = quiet();
    try {
      for (const env of [{ CODEX_THREAD_ID: "thread" }, { CI: "true" }, { CLAUDECODE: "1" }]) {
        let loads = 0; const inits: RequestInit[] = [];
        expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt", "Explain"], () => { loads++; return cfg(); }, recordingFetch(inits), env)).toBe(1);
        expect([loads, inits.length]).toEqual([0, 0]);
        // Previews and reads of existing jobs stay available.
        expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt", "Explain", "--dry-run"], never, fake(never), env)).toBe(0);
        expect(await handleOpenAiBatchCommand(["status", "batch_abc"], cfg, fake(() => ok(job)), env)).toBe(0);
      }
      expect(ledger()).toEqual([]);
    } finally { restore(); }
  });

  test("Batch stays off until the operator enables it", async () => {
    const off = cfg(); delete (off as { openaiBatch?: unknown }).openaiBatch;
    const flagged = cfg(); (flagged as { openaiBatch?: unknown }).openaiBatch = { enabled: "yes" };
    const restore = quiet();
    try {
      for (const config of [off, flagged]) {
        expect(() => batchCredential(config, "model", never, human)).toThrow("openaiBatch");
        for (const argv of [["submit", "--model", "gpt-4.1-mini", "--prompt", "Explain"], ["list"], ["status", "batch_abc"], ["results", "batch_abc"]]) {
          expect(await handleOpenAiBatchCommand(argv, () => config, fake(never), human)).toBe(1);
        }
      }
      expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt", "Explain", "--dry-run"], never, fake(never), human)).toBe(0);
    } finally { restore(); }
  });

  test("direct submission needs terminal input and stderr, defaults to No and keeps prompts out of JSON", async () => {
    const restore = quiet();
    const args = ["submit", "--model", "gpt-4.1-mini", "--prompt", "private contents", "--json"];
    try {
      for (const absent of [0, 2, undefined]) {
        const inits: RequestInit[] = [];
        let message = "", loads = 0;
        const prompts: { stderr: boolean; defaultYes: boolean; question: string }[] = [];
        const result = await handleOpenAiBatchCommand(args, () => { loads++; return cfg(); }, recordingFetch(inits), human, never, {
          isatty: fd => fd !== absent,
          write: text => { message += text; },
          confirm: async options => {
            prompts.push({ stderr: options.output === process.stderr, defaultYes: options.defaultYes, question: options.question });
            return false;
          },
        });
        expect([result, loads, inits.length, prompts.length]).toEqual([1, 1, 0, absent === undefined ? 1 : 0]);
        if (absent === undefined) {
          expect(prompts[0]).toEqual({ stderr: true, defaultYes: false, question: expect.stringContaining("credit") });
          expect(message).toContain("gpt-4.1-mini");
          expect(message).toContain("Requests: 1");
          expect(message).not.toContain("private contents");
        } else expect(message).toBe("");
        expect(ledger()).toEqual([]);
      }
    } finally { restore(); }
  });

  test("a changed key selection or revoked paid mode cancels a direct submit without uploading", async () => {
    const restore = quiet();
    try {
      for (const change of ["key", "disabled"]) {
        const inits: RequestInit[] = [];
        const config = cfg();
        let prompts = 0;
        const args = ["submit", "--model", "gpt-4.1-mini", "--prompt", "Explain"];
        const result = await handleOpenAiBatchCommand(args, () => config, recordingFetch(inits), human, never, {
          ...consent, confirm: async () => {
            prompts++;
            if (change === "key") config.providers["openai-apikey"]!.apiKey = "replacement";
            else delete config.openaiBatch;
            return true;
          },
        });
        expect([result, prompts, inits.length]).toEqual([1, 1, 0]);
        expect(ledger()).toEqual([]);
      }
    } finally { restore(); }
  });

  test("direct confirmation covers the exact prepared bytes even when a source file changes", async () => {
    const file = join(home, "source.txt");
    writeFileSync(file, "first");
    const expected = prepareBatch("gpt-4.1-mini", "Explain", [file]).jsonl;
    const output = spyOn(console, "log").mockImplementation(() => {});
    try {
      const inits: RequestInit[] = [];
      let message = "", prompts = 0;
      const args = ["submit", "--model", "gpt-4.1-mini", "--prompt", "Explain", "--file", file, "--json"];
      expect(await handleOpenAiBatchCommand(args, cfg, recordingFetch(inits), human, never, {
        ...consent, write: text => { message += text; },
        confirm: async () => { prompts++; writeFileSync(file, "second"); return true; },
      })).toBe(0);
      expect([prompts, inits.length]).toEqual([1, 2]);
      expect(message).toContain(createHash("sha256").update(expected).digest("hex"));
      expect(await ((inits[0]!.body as FormData).get("file") as Blob).text()).toBe(expected);
      expect(output).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(output.mock.calls[0]![0])).job.id).toBe(job.id);
    } finally { output.mockRestore(); }
  });

  test("a confirmed submit records one unreported ledger row per item and prints the input file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-batch-items-"));
    const lines: string[] = [];
    const out = spyOn(console, "log").mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const paths = [join(dir, "a.txt"), join(dir, "b.txt")];
      writeFileSync(paths[0]!, "first"); writeFileSync(paths[1]!, "second");
      const before = Date.now();
      expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt", "Summarize", "--file", paths[0]!, "--file", paths[1]!, "--dry-run"], never, fake(never), human)).toBe(0);
      expect(ledger()).toEqual([]);
      expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt", "Summarize", "--file", paths[0]!, "--file", paths[1]!], cfg, recordingFetch([]), human, undefined, consent)).toBe(0);
      const rows = ledger();
      expect(rows.map(row => row.requestId)).toEqual(["batch_abc:item-0001-a.txt", "batch_abc:item-0002-b.txt"]);
      for (const row of rows) {
        expect(row).toMatchObject({ provider: "openai-apikey", model: "gpt-4.1-mini", client: "unknown", clientName: "ocx-batch", status: 200, durationMs: 0, usageStatus: "unreported" });
        expect(row.usage).toBeUndefined();
        expect(row.timestamp as number).toBeGreaterThanOrEqual(before);
      }
      expect(lines.some(line => line.includes("file-input"))).toBe(true);
    } finally { out.mockRestore(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("possible spend after an unanswered create is recorded; a refused create records nothing", async () => {
    const restore = quiet();
    try {
      const create = (reply: () => Response | Promise<Response>) => fake(url => url.endsWith("/files") ? ok({ id: "file-input" }) : reply());
      expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt", "Explain"], cfg, create(() => new Response("{}", { status: 400 })), human, undefined, consent)).toBe(1);
      expect(ledger()).toEqual([]);
      expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt", "Explain"], cfg, create(() => { throw new TypeError("socket closed"); }), human, undefined, consent)).toBe(1);
      const rows = ledger();
      expect(rows.map(row => row.requestId)).toEqual(["file-input:item-0001"]);
      expect(rows[0]).toMatchObject({ provider: "openai-apikey", usageStatus: "unreported", clientName: "ocx-batch" });
      expect(rows[0]!.status).not.toBe(200);
      expect(typeof rows[0]!.status).toBe("number");
    } finally { restore(); }
  });
});

describe("reviewed OpenAI Batch input", () => {
  const project = "proj_A";
  const model = "gpt-4.1-mini";
  const itemId = "item-0001-fixture.txt";

  function artifacts() {
    const input = join(home, "batch.jsonl");
    const receiptPath = join(home, "review.json");
    const source = join(home, "fixture.txt");
    writeFileSync(source, "정산자료 요약");
    const jsonl = prepareBatch(model, "Summarize", [source]).jsonl.replaceAll("\n", "\r\n");
    const bytes = Buffer.from(jsonl, "utf8");
    const receipt = {
      submitted: false,
      model,
      count: 1,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      reviewed_project: project,
      creation: { endpoint: "/v1/responses", completion_window: "24h", metadata: { source: "ocx-responses-v1" } },
      items: [{ custom_id: itemId }],
    };
    writeFileSync(input, bytes);
    writeFileSync(receiptPath, JSON.stringify(receipt));
    return { input, receiptPath, jsonl, bytes, receipt };
  }

  function approveArgs(input: string, receipt: string, targetProject = project) {
    return ["approve", "--input", input, "--receipt", receipt, "--project", targetProject, "--json"];
  }

  test("review and approval dry-run are offline and emit a project-bound receipt", async () => {
    const { input, receiptPath, receipt } = artifacts();
    const output = spyOn(console, "log").mockImplementation(() => {});
    const agent = { CODEX_THREAD_ID: "test-thread" };
    try {
      expect(await handleOpenAiBatchCommand(["review", "--input", input, "--project", project, "--json"], never, fake(never), agent)).toBe(0);
      expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toEqual(receipt);
      expect(await handleOpenAiBatchCommand([...approveArgs(input, receiptPath), "--dry-run"], never, fake(never), agent, never)).toBe(0);
      expect(ledger()).toEqual([]);
    } finally { output.mockRestore(); }
  });

  test("approval requires fresh operator consent and an unsubmitted matching receipt before config or network", async () => {
    const { input, receiptPath, receipt } = artifacts();
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const approve = approveArgs(input, receiptPath);
    const load = spyOn({ load: never }, "load");
    const transport = spyOn({ request: never }, "request");
    const decline = spyOn({ confirm: async () => false }, "confirm");
    const unexpected = spyOn({ confirm: never }, "confirm");
    try {
      expect(await handleOpenAiBatchCommand(approve, load, fake(transport), human, decline)).toBe(1);
      expect(decline).toHaveBeenCalledTimes(1);
      expect(await handleOpenAiBatchCommand(approveArgs(input, receiptPath, "proj_B"), load, fake(transport), human, unexpected)).toBe(1);
      for (const env of [{ CODEX_THREAD_ID: "test-thread" }, { CI: "true" }, { CLAUDECODE: "1" }]) {
        expect(await handleOpenAiBatchCommand(approve, load, fake(transport), env, unexpected)).toBe(1);
      }
      writeFileSync(receiptPath, JSON.stringify({ ...receipt, approved: true }));
      expect(await handleOpenAiBatchCommand(approve, load, fake(transport), human, decline)).toBe(1);
      expect(decline).toHaveBeenCalledTimes(2);
      writeFileSync(receiptPath, JSON.stringify({ ...receipt, submitted: true }));
      expect(await handleOpenAiBatchCommand(approve, load, fake(transport), human, unexpected)).toBe(1);
      expect(errors).toHaveBeenLastCalledWith(expect.stringContaining("Batch review receipt does not match"));
      expect(unexpected).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
      expect(ledger()).toEqual([]);
    } finally { errors.mockRestore(); }
  });

  test("changed bytes fail approval whether substituted before or during confirmation", async () => {
    const { input, receiptPath, jsonl, receipt } = artifacts();
    const approve = approveArgs(input, receiptPath);
    const changed = jsonl.replace("요약", "검토");
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const load = spyOn({ load: never }, "load");
    const transport = spyOn({ request: never }, "request");
    const confirm = spyOn({ confirm: async () => {
      writeFileSync(input, changed);
      return true;
    } }, "confirm");
    try {
      writeFileSync(input, changed);
      expect(await handleOpenAiBatchCommand(approve, load, fake(transport), human, confirm)).toBe(1);
      expect(confirm).not.toHaveBeenCalled();
      writeFileSync(input, jsonl);
      expect(await handleOpenAiBatchCommand(approve, load, fake(transport), human, confirm)).toBe(1);
      expect(confirm).toHaveBeenCalledTimes(1);
      writeFileSync(input, jsonl);
      expect(await handleOpenAiBatchCommand(approve, load, fake(transport), human, async () => {
        writeFileSync(input, changed);
        writeFileSync(receiptPath, JSON.stringify({ ...receipt, sha256: createHash("sha256").update(changed).digest("hex") }));
        return true;
      })).toBe(1);
      expect(load).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
      expect(ledger()).toEqual([]);
    } finally { errors.mockRestore(); }
  });

  test("malformed receipts and ambiguous input fail during offline validation", async () => {
    const { input, receiptPath, jsonl, receipt } = artifacts();
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const load = spyOn({ load: never }, "load");
    const transport = spyOn({ request: never }, "request");
    try {
      for (const invalid of ["[", JSON.stringify({ ...receipt, reviewed_project: undefined }),
        JSON.stringify({ ...receipt, submitted: true }), JSON.stringify({ ...receipt, items: [{ custom_id: "item-0002" }] }),
        JSON.stringify(receipt).replace('"reviewed_project":', '"reviewed_project":"proj_B","reviewed_project":')]) {
        writeFileSync(receiptPath, invalid);
        expect(await handleOpenAiBatchCommand([...approveArgs(input, receiptPath), "--dry-run"], load, fake(transport), human)).toBe(1);
      }
      const secondModel = jsonl.replace("item-0001", "item-0002").replace(model, "gpt-4.1");
      const duplicateProperty = jsonl.replace('"store":false', '"store":true,"st\\u006fre":false');
      expect(duplicateProperty).not.toBe(jsonl);
      const oversized = JSON.parse(jsonl);
      oversized.body.instructions = "x".repeat(65537);
      for (const invalid of [jsonl + secondModel, duplicateProperty, jsonl + jsonl, JSON.stringify(oversized) + "\n"]) {
        writeFileSync(input, invalid);
        expect(await handleOpenAiBatchCommand(["review", "--input", input, "--project", project], load, fake(transport), human)).toBe(1);
      }
      expect(load).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
    } finally { errors.mockRestore(); }
  });

  test("a project-bound Python-compatible receipt uploads exact bytes and creates one job", async () => {
    const { input, receiptPath, bytes, receipt } = artifacts();
    writeFileSync(receiptPath, JSON.stringify({ ...receipt, output: input, items: [{ custom_id: itemId, file: "fixture.txt" }] }));
    const output = spyOn(console, "log").mockImplementation(() => {});
    const requests: string[] = [];
    const confirm = spyOn({ confirm: async (review: { reviewed_project: string; sha256: string }) => {
      expect(review).toMatchObject({ reviewed_project: project, sha256: receipt.sha256 });
      return true;
    } }, "confirm");
    const transport = fake(async (url, init) => {
      requests.push(url);
      expect(new Headers(init.headers).get("OpenAI-Project")).toBe(project);
      expect(init.method).toBe("POST");
      if (url.endsWith("/files")) {
        const form = init.body as FormData;
        expect(form.get("purpose")).toBe("batch");
        expect(Buffer.from(await (form.get("file") as Blob).arrayBuffer())).toEqual(bytes);
        return ok({ id: job.input_file_id });
      }
      expect(JSON.parse(String(init.body))).toEqual({ input_file_id: job.input_file_id, ...receipt.creation });
      return ok(job);
    });
    try {
      expect(await handleOpenAiBatchCommand(approveArgs(input, receiptPath), cfg, transport, human, confirm)).toBe(0);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(requests).toEqual(["https://api.openai.com/v1/files", "https://api.openai.com/v1/batches"]);
      expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
        job: { id: job.id, input_file_id: job.input_file_id }, reviewed_project: project, sha256: receipt.sha256,
      });
      expect(ledger().map(row => row.requestId)).toEqual(["batch_abc:" + itemId]);
    } finally { output.mockRestore(); }
  });

  test("an unanswered create reports the input file without another attempt", async () => {
    const { input, receiptPath } = artifacts();
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const requests: string[] = [];
    const transport = fake((url, init) => {
      requests.push(url);
      expect(new Headers(init.headers).get("OpenAI-Project")).toBe(project);
      if (url.endsWith("/files")) return ok({ id: job.input_file_id });
      throw new TypeError("socket closed");
    });
    try {
      expect(await handleOpenAiBatchCommand(approveArgs(input, receiptPath), cfg, transport, human, async () => true)).toBe(1);
      expect(requests).toEqual(["https://api.openai.com/v1/files", "https://api.openai.com/v1/batches"]);
      expect(errors.mock.calls.flat().join(" ")).toContain(job.input_file_id);
      expect(ledger().map(row => row.requestId)).toEqual(["file-input:" + itemId]);
    } finally { errors.mockRestore(); }
  });

  test("approval still requires the operator's enabled Batch provider and allowed model", async () => {
    const { input, receiptPath } = artifacts();
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const transport = spyOn({ request: never }, "request");
    try {
      for (const config of [{ ...cfg(), openaiBatch: { enabled: false } }, { ...cfg(), deniedModels: [model] }]) {
        expect(await handleOpenAiBatchCommand(approveArgs(input, receiptPath), () => config, fake(transport), human, async () => true)).toBe(1);
      }
      expect(transport).not.toHaveBeenCalled();
      expect(ledger()).toEqual([]);
    } finally { errors.mockRestore(); }
  });

  test("read-only Batch refuses both paid commands before credential lookup, upload or accounting", async () => {
    const { input, receiptPath } = artifacts();
    const config = readOnlyConfig();
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const transport = spyOn({ request: never }, "request");
    const key = spyOn({ get: never }, "get");
    try {
      expect(() => batchCredential(config, undefined, key, human)).toThrow("read-only");
      expect(() => batchCredential(config, model, key, human)).toThrow("read-only");
      expect(key).not.toHaveBeenCalled();
      const events: string[] = [];
      const load = () => { events.push("load"); return config; };
      const confirm = async () => { events.push("confirm"); return true; };
      const submit = ["submit", "--model", model, "--prompt", "Summarize"];
      for (const args of [submit, approveArgs(input, receiptPath)]) {
        expect(await handleOpenAiBatchCommand(args, load, fake(transport), human, confirm)).toBe(1);
      }
      expect(events).toEqual(["load", "confirm", "load"]);
      expect(errors.mock.calls.flat().filter(line => String(line).includes("read-only"))).toHaveLength(2);
      expect(transport).not.toHaveBeenCalled();
      expect(ledger()).toEqual([]);
    } finally { errors.mockRestore(); }
  });

  test.each(["enabled", "read-only"] as const)("%s Batch reads keep the explicit project through all fetches", async mode => {
    const config = mode === "read-only" ? readOnlyConfig() : cfg();
    const output = spyOn(console, "log").mockImplementation(() => {});
    const requests: string[] = [];
    const transport = fake((url, init) => {
      requests.push(url);
      expect(init.method ?? "GET").toBe("GET");
      expect(new Headers(init.headers).get("OpenAI-Project")).toBe(project);
      if (url.includes("limit=")) return ok({ data: [job], has_more: false });
      if (url.endsWith("/content")) return new Response(JSON.stringify({
        custom_id: "item-0001", response: { status_code: 200, body: { status: "completed", output: [] } },
      }));
      return ok({ ...job, status: "completed", output_file_id: "file-output" });
    });
    try {
      for (const args of [["list"], ["status", job.id], ["results", job.id]]) {
        const env = mode === "read-only" ? { CI: "true" } : human;
        expect(await handleOpenAiBatchCommand([...args, "--project", project, "--json"], () => config, transport, env)).toBe(0);
      }
      expect(ledger()).toEqual([]);
      expect(requests.map(url => new URL(url).pathname)).toEqual([
        "/v1/batches", "/v1/batches/batch_abc", "/v1/batches/batch_abc", "/v1/files/file-output/content",
      ]);
    } finally { output.mockRestore(); }
  });

  test("the human pagination hint retains the project even on a filtered empty page", async () => {
    const output = spyOn(console, "log").mockImplementation(() => {});
    const transport = fake(() => ok({ data: [], has_more: true, last_id: "batch_cursor" }));
    try {
      expect(await handleOpenAiBatchCommand(["list", "--project", project], cfg, transport, human)).toBe(0);
      expect(output.mock.calls.flat()).toContain("Next: ocx batch list --after batch_cursor --project " + project);
    } finally { output.mockRestore(); }
  });
});

describe("openaiBatch config admission", () => {
  test("read-only survives older config exports and unrelated writes without enabling legacy submission", () => {
    // The older schema drops unknown fields within openaiBatch and preserves unknown root keys.
    const legacy = z.object({
      openaiBatch: z.object({ enabled: z.boolean().optional() }).strict().optional().catch(undefined),
    }).passthrough();
    const valid = { ...getDefaultConfig(), openaiBatchAccess: "read-only" };
    expect(validateConfigCandidate(valid)).toMatchObject({ ok: true });
    const current = configDiagnosticsFromRaw(JSON.stringify(valid)).config;
    const prior = legacy.parse(current);
    expect(prior.openaiBatch?.enabled).toBeUndefined();
    for (const saved of [prior, { ...prior, port: 10101 }]) {
      const raw = JSON.stringify(saved);
      const restored = configDiagnosticsFromRaw(raw).config;
      expect(restored.openaiBatchAccess).toBe("read-only");
      expect(restored.openaiBatch).toBeUndefined();
      expect(() => batchCredential(restored, undefined, never, human)).toThrow("read-only");
    }
  });

  test("malformed or conflicting access stays off even when one side degrades on load", () => {
    const base = getDefaultConfig();
    const key = spyOn({ get: never }, "get");
    for (const fields of [
      { openaiBatchAccess: "write" }, { openaiBatchAccess: null }, { openaiBatchAccess: true },
      { openaiBatch: { access: "read-only" } },
      { openaiBatchAccess: "read-only", openaiBatch: { enabled: true } },
      { openaiBatchAccess: "read-only", openaiBatch: { enabled: false } },
      { openaiBatchAccess: "read-only", openaiBatch: null },
      { openaiBatchAccess: "bogus", openaiBatch: { enabled: true } },
    ]) {
      const candidate = { ...base, ...fields };
      expect(validateConfigCandidate(candidate)).toMatchObject({ ok: false });
      const raw = JSON.stringify(candidate);
      writeFileSync(join(home, "config.json"), raw);
      for (const loaded of [configDiagnosticsFromRaw(raw).config, loadConfig()]) {
        expect(loaded.openaiBatch).toBeUndefined();
        expect(loaded.openaiBatchAccess).toBeUndefined();
        expect(loaded.providers).toEqual(base.providers);
      }
      const config = candidate as unknown as OcxConfig;
      expect(() => batchCredential(config, undefined, key, human, "read")).toThrow("openaiBatch");
      expect(() => batchCredential(config, "gpt-4.1-mini", key, human)).toThrow("openaiBatch");
    }
    expect(key).not.toHaveBeenCalled();
  });

  test("live writes reject malformed values; a malformed hand edit leaves Batch off", () => {
    const base = getDefaultConfig();
    expect(validateConfigCandidate({ ...base, openaiBatch: { enabled: true } })).toMatchObject({ ok: true });
    expect(validateConfigCandidate({ ...base, openaiBatch: { enabled: "yes" } })).toMatchObject({ ok: false, error: "schema_invalid: openaiBatch.enabled: must be a boolean" });
    expect(validateConfigCandidate({ ...base, openaiBatch: { enabled: true, project: "x" } })).toMatchObject({ ok: false, error: "schema_invalid: openaiBatch: contains an unsupported field" });
    expect(validateConfigCandidate({ ...base, openaiBatch: true })).toMatchObject({ ok: false, error: "schema_invalid: openaiBatch: must be an object or omitted" });
    for (const openaiBatch of [{ enabled: "yes" }, { enabled: true, project: "x" }]) {
      const diagnostics = configDiagnosticsFromRaw(JSON.stringify({ ...base, openaiBatch }));
      expect(diagnostics.config.openaiBatch).toBeUndefined();
      expect(diagnostics.config.providers).toEqual(base.providers);
    }
    expect(getDefaultConfig().openaiBatch).toBeUndefined();
  });
});
