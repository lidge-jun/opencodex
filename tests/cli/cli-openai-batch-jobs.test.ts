import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createBatchClient } from "../../src/cli/openai-batch-wire";
import { prepareBatch } from "../../src/cli/openai-batch-input";
import { batchCredential, handleOpenAiBatchCommand } from "../../src/cli/openai-batch";
import { usageLogPath } from "../../src/usage/log";
import { configDiagnosticsFromRaw, validateConfigCandidate } from "../../src/config/diagnostics";
import { getDefaultConfig } from "../../src/config/proxy-env";
import type { OcxConfig } from "../../src/types";

const job = { id: "batch_abc", input_file_id: "file-input", endpoint: "/v1/responses", metadata: { source: "ocx-responses-v1" }, status: "validating" };
const ok = (value: unknown) => Response.json(value);
const cfg = () => ({ openaiBatch: { enabled: true }, providers: { "openai-apikey": { adapter: "openai-responses", authMode: "key", baseUrl: "https://api.openai.com/v1", apiKey: "example" } } }) as unknown as OcxConfig;
// A person at a terminal with no proxy variables. CI runners set CI, which marks a run agent-driven.
const human: NodeJS.ProcessEnv = {};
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
      expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt=" + prompt], cfg, api, human)).toBe(0);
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
        output: realpathSync(output),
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

  test.skipIf(process.platform === "win32")("chooses trusted staging for a shared POSIX output directory", async () => {
    const root = mkdtempSync(join(realpathSync("/tmp"), "ocx-batch-policy-"));
    const shared = mkdtempSync(join(root, "shared-"));
    const trusted = mkdtempSync(join(root, "private-"));
    const { createBatchStage } = await import("../../src/cli/openai-batch-stage");
    try {
      chmodSync(shared, 0o777);
      await expect(createBatchStage(shared, [shared])).rejects.toThrow("trusted staging directory");
      expect(dirname(await createBatchStage(shared, [trusted]))).toBe(trusted);
      if (process.geteuid?.() !== 0) {
        const readOnly = mkdtempSync(join(root, "read-only-"));
        chmodSync(readOnly, 0o500);
        expect(dirname(await createBatchStage(shared, [readOnly, trusted]))).toBe(trusted);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "win32")("checks inherited permissions on the direct Windows staging parent", async () => {
    const { createBatchStage } = await import("../../src/cli/openai-batch-stage");
    const { setWindowsOwnerAclRunnerForTests, windowsOwnerAclDefaultRunnerForTests } = await import("../../src/lib/windows-owner-acl");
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
        expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt", "Explain"], () => config, recordingFetch(inits), proxied)).toBe(0);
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
      expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt", "Summarize", "--file", paths[0]!, "--file", paths[1]!], cfg, recordingFetch([]), human)).toBe(0);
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
      expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt", "Explain"], cfg, create(() => new Response("{}", { status: 400 })), human)).toBe(1);
      expect(ledger()).toEqual([]);
      expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt", "Explain"], cfg, create(() => { throw new TypeError("socket closed"); }), human)).toBe(1);
      const rows = ledger();
      expect(rows.map(row => row.requestId)).toEqual(["file-input:item-0001"]);
      expect(rows[0]).toMatchObject({ provider: "openai-apikey", usageStatus: "unreported", clientName: "ocx-batch" });
      expect(rows[0]!.status).not.toBe(200);
      expect(typeof rows[0]!.status).toBe("number");
    } finally { restore(); }
  });
});

describe("openaiBatch config admission", () => {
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
