/**
 * A temporary home and a small stand-in for the Google Colab routes of a running proxy, for tests
 * that start the real `ocx colab mcp`. It listens on a free port, and the home names that port, so
 * the process under test never looks for a proxy anywhere else.
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { pathToFileURL } from "node:url";
import { colabPolicyRevision } from "../../src/colab/file-policy";
import type { JobView } from "../../src/colab/jobs";
import type { RuntimeView } from "../../src/colab/runtimes";
import { removeTreeWithRetry } from "./remove-tree";
import { repoPath } from "./repo-root";

/** Part of the made-up administrator token. No tool result may contain it. */
export const TOKEN_MARKER = "FAKE-ADMIN-TOKEN-MARKER";
const ADMIN_TOKEN = `ocx_admin_${TOKEN_MARKER.replaceAll("-", "_").padEnd(43, "x")}`;

export interface SeenRequest {
  continuation?: string | null;
  method: string;
  path: string;
  query: Record<string, string>;
  json: Record<string, unknown> | null;
  bytes: number;
}

export const runtimeView = (overrides: Partial<RuntimeView> = {}): RuntimeView => ({
  id: "ocx-one", variant: "GPU", accelerator: "T4", highMemory: false, state: "ready", createdAt: "2026-12-24T00:00:00.000Z",
  idleMinutes: 30, idleReleaseAt: null, runningJobs: 1, sessions: ["main"], ...overrides,
});

export const jobView = (overrides: Partial<JobView> = {}): JobView & { client: string | null } => ({
  jobId: "job-1", kind: "run", client: null, status: "done", elapsedMs: 1_200, startedAt: Date.now(), runtime: runtimeView(), session: "main", ...overrides,
});

export const statusView = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  client: { source: "imported", projectNumber: "123456789012" },
  signIn: { state: "signed_in", email: "person@example.com" },
  agentAccess: true, limits: {}, plan: "pro",
  runtimeSpecs: [
    { variant: "CPU", accelerator: null, highMemory: false, eligible: true },
    { variant: "CPU", accelerator: null, highMemory: true, eligible: true },
    { variant: "GPU", accelerator: "T4", highMemory: false, eligible: true },
    { variant: "GPU", accelerator: "A100", highMemory: true, eligible: false },
  ],
  problem: null, runtimes: [runtimeView()], jobs: [jobView({ status: "in_progress", phase: "running" })], otherRuntimes: 2,
  ...overrides,
});

/** The environment of a child that reaches neither the real home nor the settings of any client. */
export function isolatedEnvironment(home: string, openCodexHome: string): Record<string, string> {
  return {
    ...Object.fromEntries(["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR", "PATHEXT", "COMSPEC"].flatMap(name => process.env[name] ? [[name, process.env[name]!]] : [])),
    HOME: home, USERPROFILE: home, APPDATA: join(home, "appdata"), LOCALAPPDATA: join(home, "localappdata"),
    XDG_CONFIG_HOME: join(home, ".config"), OPENCODEX_HOME: openCodexHome, CODEX_HOME: join(home, ".codex"),
  };
}

/**
 * A temporary user home whose OpenCodex names `port`, and the environment of a child that reaches
 * neither the real home nor the user's own proxy. The default is a port where nothing can listen.
 */
export function colabHome(port = 1) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-colab-home-")));
  const openCodexHome = join(home, ".opencodex");
  mkdirSync(openCodexHome);
  writeFileSync(join(openCodexHome, "admin-api-token"), ADMIN_TOKEN, { mode: 0o600 });
  // Both name the port: a config that does not load would lead to the default one, where the user's own proxy may run.
  writeFileSync(join(openCodexHome, "runtime-port.json"), JSON.stringify({ pid: process.pid, port, hostname: "127.0.0.1" }));
  writeFileSync(join(openCodexHome, "config.json"), JSON.stringify({
    port, defaultProvider: "openai", openaiProviderTierVersion: 2,
    providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" } },
  }));
  return { home, openCodexHome, env: isolatedEnvironment(home, openCodexHome), dispose: () => removeTreeWithRetry(home) };
}

type Answer = (request: SeenRequest) => Response | Promise<Response> | undefined;

export class ColabStandIn {
  readonly requests: SeenRequest[] = [];
  /** Keep policy reads separate from the requests that actually perform work. */
  accessChecks = 0;
  access = () => Response.json({ agentAccess: true });
  provideRevision = true;
  /** Files on the pretend runtime, by path. */
  readonly files = new Map<string, Uint8Array[]>();
  /** Answers first; undefined leaves the request to the defaults. */
  answer: Answer = () => undefined;
  readonly #server = Bun.serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: 17 * 1024 * 1024, fetch: request => this.#serve(request) });
  readonly #place = colabHome(this.#server.port);
  readonly home = this.#place.home;
  readonly openCodexHome = this.#place.openCodexHome;
  readonly project = join(this.home, "project");

  constructor() {
    mkdirSync(this.project);
    // This process owns the stand-in listener. Discovery must see the same live PID in both records.
    writeFileSync(join(this.openCodexHome, "ocx.pid"), String(process.pid), { flag: "wx" });
    writeFileSync(join(this.openCodexHome, "auth.json"), "{}");
    writeFileSync(join(this.openCodexHome, "colab.json"), JSON.stringify({ version: 1, agentAccess: true, limits: {} }));
  }

  async #serve(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") return Response.json({ status: "ok", service: "opencodex", version: "0.0.0-test", pid: process.pid });
    if (request.headers.get("x-opencodex-api-key") !== ADMIN_TOKEN) return Response.json({ error: "unauthorized" }, { status: 401 });
    const bytes = new Uint8Array(await request.arrayBuffer());
    const isJson = request.headers.get("content-type")?.includes("json") === true && bytes.byteLength > 0;
    const seen: SeenRequest = {
      ...(request.headers.has("x-ocx-colab-next") ? { continuation: request.headers.get("x-ocx-colab-next") } : {}),
      method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams),
      json: isJson ? JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown> : null, bytes: isJson ? 0 : bytes.byteLength,
    };
    if (seen.method === "GET" && seen.path === "/api/colab" && seen.query.accessOnly === "1") {
      this.accessChecks++;
      const response = this.access();
      if (seen.query.publish !== "1" || !this.provideRevision || !response.ok) return response;
      const body = await response.json() as object;
      const receipt = request.headers.get("x-ocx-colab-publish");
      return Response.json({ ...body, revision: colabPolicyRevision(this.openCodexHome), bound: receipt !== null });
    }
    this.requests.push(seen);
    const response = await this.answer(seen) ?? this.#default(seen, bytes);
    if (seen.query.verification === "defer" && response.status === 200 && !response.headers.has("x-ocx-colab-next")) {
      response.headers.set("x-ocx-colab-publish", "synthetic-publish");
    }
    return response;
  }

  #default({ method, path, query, json }: SeenRequest, bytes: Uint8Array): Response {
    if (path === "/api/colab") return Response.json(statusView());
    if (path === "/api/colab/run") return Response.json(jobView({ stdout: `ran ${String(json?.code).length} characters` }));
    if (path === "/api/colab/runtimes") return Response.json(jobView({ jobId: "job-start", kind: "start", session: undefined }));
    if (path.startsWith("/api/colab/jobs/")) return Response.json(jobView({ status: json?.action === "cancel" ? "cancelled" : "done", stdout: "finished" }));
    if (path.endsWith("/files") && method === "PUT") {
      const parts = query.part === "1" ? [] : this.files.get(query.path!) ?? [];
      this.files.set(query.path!, [...parts, bytes]);
      return Response.json({ ok: true, path: `/content/${query.path}`, receivedBytes: bytes.byteLength }, {
        headers: query.last === "0" ? { "x-ocx-colab-next": `upload-${query.part}` } : {},
      });
    }
    if (path.endsWith("/files")) {
      const parts = this.files.get(query.path!);
      if (!parts) return Response.json({ error: "There is no such file on the runtime.", code: "file_not_found" }, { status: 404 });
      const file = Buffer.concat(parts);
      const offset = Number(query.offset);
      return new Response(file.subarray(offset, offset + Number(query.length)), { headers: {
        "x-colab-file-size": String(file.byteLength),
        ...(offset + Number(query.length) < file.byteLength ? { "x-ocx-colab-next": `download-${offset}` } : {}),
      } });
    }
    if (method === "DELETE") return Response.json({ ok: true, stopped: true });
    return Response.json({ error: "not found" }, { status: 404 });
  }

  /** Start the real command, as a coding client does. `roots` are the folders that client offers. */
  async connect(options: { args?: string[]; cwd?: string; roots?: string[] } = {}): Promise<ColabMcpSession> {
    const client = new Client({ name: "test-client", version: "1" }, { capabilities: options.roots ? { roots: {} } : {} });
    if (options.roots) client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: options.roots!.map(root => ({ uri: pathToFileURL(root).href })) }));
    const transport = new StdioClientTransport({
      command: process.execPath, args: [repoPath("src/cli/index.ts"), "colab", "mcp", ...options.args ?? []],
      cwd: options.cwd ?? this.project, env: this.#place.env, stderr: "pipe",
    });
    const session = new ColabMcpSession(client);
    transport.stderr?.on("data", chunk => { session.stderr += String(chunk); });
    await client.connect(transport);
    return session;
  }

  async dispose(): Promise<void> {
    await this.#server.stop(true);
    this.#place.dispose();
  }
}

export class ColabMcpSession {
  stderr = "";
  constructor(readonly client: Client, readonly onText: (text: string) => void = () => {}) {}

  async call(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<{ isError: boolean; fields: Record<string, unknown>; text: string }> {
    const result = await this.client.callTool({ name, arguments: args }, undefined, { signal, timeout: 60_000 });
    const [content] = result.content as { type: string; text: string }[];
    this.onText(content!.text);
    return { isError: result.isError === true, fields: JSON.parse(content!.text) as Record<string, unknown>, text: content!.text };
  }
}
