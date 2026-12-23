import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ASK_USAGE, parseAsk, readReport, requestAnswer, type AskRequest } from "../../src/chatgpt/skydive-ask";
import {
  allowRoots, createSkydiveTool, MCP_INSTRUCTIONS, MCP_USAGE, parseSkydiveMcp, readAllowedImage, type AllowedRoot,
} from "../../src/chatgpt/skydive-mcp";
import { CAPABILITIES } from "../../src/cli/capabilities";
import { handleChatgptCommand } from "../../src/cli/chatgpt-command";
import { repoPath } from "../helpers/repo-root";

let home: string;
let shots: string;
let roots: AllowedRoot[];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-sd-mcp-"));
  shots = join(home, "shots");
  mkdirSync(shots);
  writeFileSync(join(shots, "a.png"), "inside");
  writeFileSync(join(home, "secret.png"), "outside");
  roots = allowRoots([shots])!;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("Skydive answers for agents", () => {
  test("the command requires an operator folder and offers no model, screen or control option", async () => {
    const usage = (name: string) => CAPABILITIES.find(c => c.command.join(" ") === `chatgpt skydive ${name}`)?.usage;
    expect(usage("mcp")).toBe(MCP_USAGE);
    expect(usage("ask")).toBe(ASK_USAGE);
    expect(parseSkydiveMcp(["--root", shots, "--root", home])?.roots).toEqual([shots, home]);
    for (const invalid of [[], ["--root"], ["--root", "relative"], ["--worker-dir", shots], ["--root", shots, "--screen"],
      ["--root", shots, "--model", "a/b"], ["--root", shots, "--control", "true"]]) {
      expect(parseSkydiveMcp(invalid)).toBeNull();
    }
    expect(await handleChatgptCommand(["skydive", "mcp"], "linux")).toBe(64);
    expect(await handleChatgptCommand(["skydive", "mcp", "--root", join(home, "missing")], "linux")).toBe(1);
    expect(allowRoots([join(shots, "a.png")])).toBeNull();
    expect(parseAsk(["--image", "a.png", "--json", "describe"])?.json).toBe(true);
    // Clients may show only this much while they choose a server.
    for (const rule of ["may be billed", "not_sent", "unconfirmed", "do NOT resend", "Never click"]) {
      expect(MCP_INSTRUCTIONS.slice(0, 512)).toContain(rule);
    }
  });

  test("only ordinary files inside an allowed folder are read", async () => {
    const when = new Date("2026-01-02T03:04:05.000Z");
    utimesSync(join(shots, "a.png"), when, when);
    const read = await readAllowedImage(roots, join(shots, "a.png"));
    if (typeof read === "string") throw new Error(read);
    expect(Buffer.from(read.bytes).toString()).toBe("inside");
    expect(read.modified).toBe(when.toISOString());

    mkdirSync(join(home, "shots-other"));
    writeFileSync(join(home, "shots-other", "b.png"), "outside");
    for (const file of [join(home, "secret.png"), join(shots, "..", "secret.png"), join(home, "shots-other", "b.png"),
      shots, process.platform === "win32" ? "\\\\ocx.invalid\\share\\a.png" : "/etc/hosts"]) {
      expect(await readAllowedImage(roots, file)).toBe("outside_allowed_folders");
    }
    expect(await readAllowedImage(roots, "a.png")).toBe("path_not_absolute");
    expect(await readAllowedImage(roots, join(shots, "none.png"))).toBe("image_not_found");
    mkdirSync(join(shots, "folder"));
    expect(typeof await readAllowedImage(roots, join(shots, "folder"))).toBe("string");
    writeFileSync(join(shots, "huge.png"), "");
    truncateSync(join(shots, "huge.png"), 20 * 1024 * 1024 + 1);
    expect(await readAllowedImage(roots, join(shots, "huge.png"))).toBe("image_too_large");
  });

  test("a link inside an allowed folder never exposes a file outside it", async () => {
    // A junction needs no Windows privilege, so an agent could create one.
    symlinkSync(home, join(shots, "up"), process.platform === "win32" ? "junction" : "dir");
    expect(await readAllowedImage(roots, join(shots, "up", "secret.png"))).toBe("links_not_allowed");
    linkSync(join(home, "secret.png"), join(shots, "hard.png"));
    expect(await readAllowedImage(roots, join(shots, "hard.png"))).toBe("links_not_allowed");
    // The operator may still name the folder itself through a link.
    symlinkSync(shots, join(home, "alias"), process.platform === "win32" ? "junction" : "dir");
    expect(typeof await readAllowedImage(allowRoots([join(home, "alias")])!, join(home, "alias", "a.png"))).toBe("object");
  });

  test("a folder replaced by a link during the checks is noticed after opening", async () => {
    const folder = join(shots, "folder");
    const outside = join(home, "outside");
    for (const [dir, text] of [[folder, "inside"], [outside, "outside"]] as const) {
      mkdirSync(dir);
      writeFileSync(join(dir, "a.png"), text);
    }
    let swapped = false;
    const result = await readAllowedImage(roots, join(folder, "a.png"), async (...args: Parameters<typeof open>) => {
      renameSync(folder, join(shots, "moved"));
      symlinkSync(outside, folder, process.platform === "win32" ? "junction" : "dir");
      swapped = true;
      return open(...args);
    });
    expect(swapped).toBe(true);
    expect(result).toBe("outside_allowed_folders");
  });

  test("a stopped worker reports whether the image may have left", () => {
    const sending = '{"status": "sending"}\n';
    expect(readReport("", "m")).toEqual({ status: "not_sent", model: "m", reason: "worker_failed" });
    expect(readReport("Traceback\n", "m", "timeout")).toEqual({ status: "not_sent", model: "m", reason: "timeout" });
    expect(readReport(sending, "m")).toEqual({ status: "unconfirmed", model: "m", reason: "worker_stopped" });
    expect(readReport(sending, "m", "cancelled")).toEqual({ status: "unconfirmed", model: "m", reason: "cancelled" });
    expect(readReport(sending + '{"status":"unconfirmed","reason":"http_429"}\n', "m")).toMatchObject({ status: "unconfirmed", reason: "http_429" });
    const long = "first\n- second\n" + "detail ".repeat(400);
    expect(readReport(sending + JSON.stringify({ status: "answered", answer: long }), "m")).toEqual({ status: "answered", model: "m", answer: long });
    const hostile = JSON.stringify({ status: "answered", answer: "ok\u001b[2J\u202e\u{e0041}\u200d" });
    expect(readReport(sending + hostile, "m")).toMatchObject({ answer: "ok[2J\u200d" });
  });

  test("the tool sends one verified image at a time and forwards cancellation", async () => {
    const sent: AskRequest[] = [];
    let finish!: () => void;
    const tool = createSkydiveTool(roots, "worker", request => {
      sent.push(request);
      return new Promise(resolve => { finish = () => resolve({ status: "answered", model: "saved/model", answer: "ok" }); });
    });
    const input = { image_path: join(shots, "a.png"), question: "What is this?", model: "agent/choice" };
    expect(await tool({ ...input, image_path: join(home, "secret.png") })).toEqual({ status: "not_sent", reason: "outside_allowed_folders" });
    expect(sent).toHaveLength(0);
    const stop = new AbortController();
    const first = tool(input, stop.signal);
    expect(await tool(input)).toEqual({ status: "not_sent", reason: "busy" });
    while (!sent.length) await Bun.sleep(1);
    expect(sent[0]).toMatchObject({ prompt: "What is this?", workerDir: "worker", signal: stop.signal });
    expect(sent[0]!.model).toBeUndefined();
    expect(sent[0]!.image).toEqual({ bytes: Buffer.from("inside") });
    finish();
    expect(await first).toMatchObject({ status: "answered", answer: "ok", image_modified_at: expect.any(String) });
    const next = tool(input);
    while (sent.length < 2) await Bun.sleep(1);
    finish();
    expect((await next).status).toBe("answered");
  });

  test("a missing worker is reported before model or proxy discovery", async () => {
    expect(await requestAnswer({ prompt: "x", image: "screen", workerDir: home })).toEqual({ status: "not_sent", reason: "worker_missing" });
  });

  test("the CLI serves the tool over clean stdio and stops with its client", async () => {
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, OPENCODEX_HOME: join(home, "ocx"),
      CODEX_HOME: join(home, "codex"), TEMP: home, TMP: home, TMPDIR: home, LOCALAPPDATA: home, APPDATA: home, CI: "1" };
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const transport = new StdioClientTransport({
      command: process.execPath, env, stderr: "ignore",
      args: ["--no-env-file", repoPath("src", "cli", "index.ts"), "chatgpt", "skydive", "mcp", "--root", shots, "--worker-dir", home],
    });
    const errors: unknown[] = [];
    const client = new Client({ name: "test", version: "1" });
    // Anything other than protocol frames on stdout surfaces here.
    client.onerror = error => errors.push(error);
    try {
      await client.connect(transport);
      expect(client.getInstructions()).toBe(MCP_INSTRUCTIONS);
      const { tools } = await client.listTools();
      expect(tools.map(tool => tool.name)).toEqual(["skydive_ask"]);
      expect(Object.keys(tools[0]!.inputSchema.properties ?? {})).toEqual(["image_path", "question"]);
      expect(tools[0]!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
      const call = async (image_path: string) => {
        const result = await client.callTool({ name: "skydive_ask", arguments: { image_path, question: "What is this?" } });
        return { isError: result.isError, ...JSON.parse((result.content as { text: string }[])[0]!.text) };
      };
      expect(await call(join(home, "secret.png"))).toEqual({ isError: true, status: "not_sent", reason: "outside_allowed_folders" });
      expect(await call(join(shots, "a.png"))).toMatchObject({ isError: true, status: "not_sent", reason: "worker_missing" });
      expect(errors).toEqual([]);
    } finally {
      const pid = transport.pid;
      await client.close();
      if (pid) expect(() => process.kill(pid, 0)).toThrow();
    }
  }, 30000);
});
