import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBatchClient } from "../../src/cli/openai-batch-wire";
import { prepareBatch } from "../../src/cli/openai-batch-input";
import { batchCredential, handleOpenAiBatchCommand } from "../../src/cli/openai-batch";
import type { OcxConfig } from "../../src/types";

const job = { id: "batch_abc", input_file_id: "file-input", endpoint: "/v1/responses", metadata: { source: "ocx-responses-v1" }, status: "validating" };
const ok = (value: unknown) => Response.json(value);
const cfg = () => ({ providers: { "openai-apikey": { adapter: "openai-responses", authMode: "key", baseUrl: "https://api.openai.com/v1", apiKey: "example" } } }) as unknown as OcxConfig;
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
      expect(await handleOpenAiBatchCommand(["submit","--model","gpt-4.1-mini","--prompt","Summarize","--file",paths[0],"--dry-run"], never, fake(never))).toBe(0);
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
      expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt=" + prompt], cfg, api)).toBe(0);
      expect(calls).toBe(2);
    }
    for (const args of [["--prompt", "--dry-run"], ["--prompt"], ["--prompt="], ["--prompt=first", "--prompt", "second"]]) {
      expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", ...args], never, fake(never))).toBe(2);
    }
    expect(await handleOpenAiBatchCommand(["submit", "--model", "gpt-4.1-mini", "--prompt=-- Section heading", "--dry-run"], never, fake(never))).toBe(0);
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
    const config=cfg(); expect(batchCredential(config,"model",() => "unit")).toBe("unit");
    for(const patch of [{disabled:true},{authMode:"forward"},{baseUrl:"https://api.openai.com.example/v1"},{headers:{"OpenAI-Project":"another"}},{proxy:"http://example.invalid"},{apiKey:"keychain:other/key"},{apiKeyPool:[{id:"a",key:"example",disabled:true}]}]) {
      const c=cfg(); Object.assign(c.providers["openai-apikey"],patch); let calls=0;
      expect(()=>batchCredential(c,"model",()=>{ calls++; return "unit"; })).toThrow(); expect(calls).toBe(0);
    }
    config.deniedModels=["openai-apikey/model"]; expect(()=>batchCredential(config,"model",never)).toThrow("blocked");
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
      const run = () => batchCredential(config, "gpt-4.1-mini", () => { resolutions++; return "unit"; });
      if (scenario.refused) expect(run).toThrow("blocked or redirected");
      else expect(run()).toBe("unit");
      expect(resolutions).toBe(scenario.refused ? 0 : 1);
    }
    const config = cfg(); config.blockedModelRedirects = { "gpt-4.1-mini": "other-model" };
    expect(() => batchCredential(config, "gpt-4.1-mini", never)).toThrow("blocked or redirected");
  });
});
