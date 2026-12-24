/** Connecting coding clients to Google Colab, only ever in temporary client homes. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ADVISOR_MCP_CLIENT_IDS } from "../../src/advisor/settings";
import {
  COLAB_CLIENT_IDS, COLAB_MCP_SERVER_NAME, ColabClientError, connectColabClient, disconnectColabClient, listColabClients,
  type ColabClientId, type ColabConnectOptions,
} from "../../src/colab/client-connect";
import { withConfigWriteLock } from "../../src/codex/config-write-lock";
import { setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home: string;
let options: ColabConnectOptions;

const LOCATIONS: Record<ColabClientId, { path: string; container: string }> = {
  codex: { path: ".codex/config.toml", container: "mcp_servers" },
  workbuddy: { path: ".workbuddy/mcp.json", container: "mcpServers" },
  "workbuddy-ai": { path: ".workbuddy-ai/mcp.json", container: "mcpServers" },
  qoder: { path: ".qoder/settings.json", container: "mcpServers" },
  "qoder-cn": { path: ".qoder-cn/settings.json", container: "mcpServers" },
  commandcode: { path: ".commandcode/mcp.json", container: "mcpServers" },
  cline: { path: ".cline/data/settings/cline_mcp_settings.json", container: "mcpServers" },
  opencode: { path: ".config/opencode/opencode.json", container: "mcp" },
  claude: { path: ".claude.json", container: "mcpServers" },
};
const JSON_CLIENTS = ADVISOR_MCP_CLIENT_IDS;

const fileOf = (id: ColabClientId) => join(home, ...LOCATIONS[id].path.split("/"));
const read = (id: ColabClientId) => readFileSync(fileOf(id), "utf8");
function write(id: ColabClientId, text: string): void {
  mkdirSync(dirname(fileOf(id)), { recursive: true });
  writeFileSync(fileOf(id), text);
}
const parse = (id: ColabClientId) => (id === "codex" ? Bun.TOML.parse(read(id).replace(/^\uFEFF/, "")) : JSON.parse(read(id))) as Record<string, any>;
const entryOf = (id: ColabClientId) => parse(id)[LOCATIONS[id].container][COLAB_MCP_SERVER_NAME];
const stateOf = (id: ColabClientId, at = options) => listColabClients(at).find(client => client.id === id)!.state;
const records = () => JSON.parse(readFileSync(join(home, ".opencodex", "colab-client-entries.json"), "utf8")) as Record<string, unknown>;

function refusal(run: () => unknown): ColabClientError {
  try { run(); } catch (error) { if (error instanceof ColabClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

beforeEach(() => {
  setIcaclsRunnerForTests(() => ({ success: true, exitCode: 0, timedOut: false, stdout: "" }));
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-colab-clients-")));
  options = { homeDir: home, execPath: "/opt/ocx/bun", sourceEntrypoint: "/opt/ocx/src/cli/index.ts", isStandaloneExecutable: false };
});
afterEach(() => {
  setIcaclsRunnerForTests(null);
  removeTreeWithRetry(home);
});

test("serves the Advisor's clients and Codex, and finds none in an empty home", () => {
  expect(COLAB_CLIENT_IDS as readonly string[]).toEqual(["codex", ...ADVISOR_MCP_CLIENT_IDS]);
  const clients = listColabClients(options);
  expect(clients.map(client => [client.state, client.detected])).toEqual(COLAB_CLIENT_IDS.map(() => ["not_connected", false]));
  expect(clients.map(client => client.configPath)).toEqual(COLAB_CLIENT_IDS.map(fileOf));
  for (const id of COLAB_CLIENT_IDS) expect(refusal(() => connectColabClient(id, options))).toMatchObject({ code: "client_not_found", httpStatus: 404 });
  expect(readdirSync(home)).toEqual([]);
});

describe.each(JSON_CLIENTS.map(id => [id] as const))("%s", id => {
  test("gets an entry beside the others and loses exactly that one", () => {
    const { container } = LOCATIONS[id];
    const original = `${JSON.stringify({ theme: "dark", [container]: { other: { command: "x" } }, last: [1, 2] }, null, 2)}\n`;
    write(id, original);
    expect(connectColabClient(id, options)).toMatchObject({ changed: true, client: { id, state: "connected", detected: true } });
    const entry = entryOf(id);
    const command = Array.isArray(entry.command) ? entry.command : [entry.command, ...entry.args];
    expect(command).toEqual(["/opt/ocx/bun", "/opt/ocx/src/cli/index.ts", "colab", "mcp"]);
    expect((entry.env ?? entry.environment).OPENCODEX_HOME).toBe(join(home, ".opencodex"));
    expect(parse(id)).toMatchObject({ theme: "dark", [container]: { other: { command: "x" } }, last: [1, 2] });
    expect(connectColabClient(id, options).changed).toBe(false);
    expect(readFileSync(join(home, ".opencodex", "colab-client-backups", id, fileOf(id).split(/[\\/]/).at(-1)! + ".bak"), "utf8")).toBe(original);

    expect(disconnectColabClient(id, options)).toMatchObject({ changed: true, client: { state: "not_connected" } });
    expect(read(id)).toBe(original);
    expect(records()).toEqual({});
    expect(disconnectColabClient(id, options).changed).toBe(false);
  });

  test("keeps an entry of the user's, and refuses broken JSON", () => {
    const { container } = LOCATIONS[id];
    const theirs = `${JSON.stringify({ [container]: { [COLAB_MCP_SERVER_NAME]: { command: "mine" } } })}\n`;
    write(id, theirs);
    expect(stateOf(id)).toBe("foreign_entry");
    expect(refusal(() => connectColabClient(id, options))).toMatchObject({ code: "foreign_entry", httpStatus: 409 });
    expect(refusal(() => disconnectColabClient(id, options)).code).toBe("foreign_entry");
    expect(read(id)).toBe(theirs);
    write(id, "{ // a comment\n}");
    expect(stateOf(id)).toBe("unreadable");
    expect(refusal(() => connectColabClient(id, options)).code).toBe("config_unreadable");
    expect(read(id)).toBe("{ // a comment\n}");
  });
});

describe("a JSON file", () => {
  test("keeps its indentation and line breaks, and disappears again when it was made for the entry", () => {
    const original = '{\r\n\t"numStartups": 3,\r\n\t"projects": {}\r\n}';
    write("claude", original);
    connectColabClient("claude", options);
    expect(read("claude")).toContain('\r\n\t"mcpServers": {\r\n\t\t"opencodex-colab"');
    disconnectColabClient("claude", options);
    expect(read("claude")).toBe(original);

    mkdirSync(join(home, ".qoder"));
    connectColabClient("qoder", options);
    disconnectColabClient("qoder", options);
    expect(existsSync(fileOf("qoder"))).toBe(false);
  });

  test("is left alone where the user changed the entry since", () => {
    write("claude", "{}\n");
    connectColabClient("claude", options);
    const changed = read("claude").replace('"mcp"', '"mcp", "--root", "/work"');
    write("claude", changed);
    expect(stateOf("claude")).toBe("foreign_entry");
    expect(refusal(() => disconnectColabClient("claude", options)).code).toBe("foreign_entry");
    expect(refusal(() => connectColabClient("claude", options)).code).toBe("foreign_entry");
    expect(read("claude")).toBe(changed);
    // Once the user removed it, nothing stands in the way any more.
    write("claude", "{}\n");
    expect(disconnectColabClient("claude", options).changed).toBe(true);
    expect(connectColabClient("claude", options).changed).toBe(true);
  });

  test("shared by two clients keeps the entry until both are disconnected", () => {
    const shared = { ...options, env: { WORKBUDDY_CONFIG_DIR: join(home, "shared") } };
    mkdirSync(join(home, "shared"));
    connectColabClient("workbuddy", shared);
    expect(stateOf("workbuddy-ai", shared)).toBe("not_connected");
    connectColabClient("workbuddy-ai", shared);
    disconnectColabClient("workbuddy", shared);
    expect(stateOf("workbuddy-ai", shared)).toBe("connected");
    disconnectColabClient("workbuddy-ai", shared);
    expect(existsSync(join(home, "shared", "mcp.json"))).toBe(false);
  });
});

describe("Codex", () => {
  const plain = 'model = "gpt-5.5" # mine\n\n[mcp_servers.other]\ncommand = "x"\n';

  test("gets one table that Codex can read, with times long enough for a job", () => {
    write("codex", plain);
    connectColabClient("codex", { ...options, execPath: "C:\\Program Files\\ocx\\bun.exe", roots: [join(home, "work")] });
    expect(read("codex").startsWith(`${plain}\n[mcp_servers.opencodex-colab]\n`)).toBe(true);
    expect(entryOf("codex")).toEqual({
      command: "C:\\Program Files\\ocx\\bun.exe", args: ["/opt/ocx/src/cli/index.ts", "colab", "mcp", "--root", join(home, "work")],
      env: { OPENCODEX_HOME: join(home, ".opencodex"), NO_PROXY: "localhost,127.0.0.1,::1,*.local", no_proxy: "localhost,127.0.0.1,::1,*.local" },
      startup_timeout_sec: 60, tool_timeout_sec: 900,
    });
    expect(parse("codex").mcp_servers.other).toEqual({ command: "x" });
  });

  test.each([
    ["plain", plain],
    ["without a last line break", 'model = "x"'],
    ["with Windows line breaks", plain.replaceAll("\n", "\r\n")],
    ["with a BOM and a multiline string", '\uFEFFnotes = """\n[mcp_servers.opencodex-colab]\n"""\n'],
    ["empty", ""],
  ])("has its file back byte for byte: %s", (_name, original) => {
    write("codex", original);
    connectColabClient("codex", options);
    expect(stateOf("codex")).toBe("connected");
    disconnectColabClient("codex", options);
    expect(read("codex")).toBe(original);
  });

  test("keeps what was added below the table since", () => {
    write("codex", 'model = "x"');
    connectColabClient("codex", options);
    writeFileSync(fileOf("codex"), `${read("codex")}\n[projects."/work"]\ntrust_level = "trusted"\n`);
    disconnectColabClient("codex", options);
    expect(Bun.TOML.parse(read("codex"))).toEqual({ model: "x", projects: { "/work": { trust_level: "trusted" } } });
  });

  test("a file made for the entry goes with it, and a folder that is gone needs no cleanup", () => {
    mkdirSync(join(home, ".codex"));
    connectColabClient("codex", options);
    disconnectColabClient("codex", options);
    expect(readdirSync(join(home, ".codex"))).toEqual([]);
    connectColabClient("codex", options);
    rmSync(join(home, ".codex"), { recursive: true });
    expect(disconnectColabClient("codex", options)).toMatchObject({ changed: true, client: { state: "not_connected", detected: false } });
  });

  test("refuses a foreign table, a form it cannot extend and a file another writer holds", () => {
    const cases: [string, string][] = [
      ['[mcp_servers.opencodex-colab]\ncommand = "mine"\n', "foreign_entry"],
      ['mcp_servers = { other = { command = "x" } }\n', "config_unreadable"],
      ["model = \n", "config_unreadable"],
    ];
    for (const [text, code] of cases) {
      write("codex", text);
      expect(refusal(() => connectColabClient("codex", options)).code as string).toBe(code);
      expect(read("codex")).toBe(text);
    }
    expect(existsSync(join(home, ".opencodex", "colab-client-entries.json"))).toBe(false);
    write("codex", plain);
    const locked = withConfigWriteLock(fileOf("codex"), () => refusal(() => connectColabClient("codex", options)));
    expect(locked).toMatchObject({ ok: true, value: { code: "config_busy", httpStatus: 409 } });
    expect(read("codex")).toBe(plain);
  });
});

test("connecting again renews the entry of an older installation and keeps the named folders", () => {
  for (const id of ["codex", "opencode"] as const) {
    write(id, id === "codex" ? "" : "{}\n");
    const before = read(id);
    connectColabClient(id, { ...options, roots: [join(home, "work")] });
    const moved = { ...options, execPath: "/new/bun" };
    expect(listColabClients(moved).find(client => client.id === id)).toMatchObject({ state: "outdated", roots: [join(home, "work")] });
    expect(connectColabClient(id, moved)).toMatchObject({ changed: true, client: { state: "connected" } });
    expect(JSON.stringify(entryOf(id))).toContain("/new/bun");
    expect(JSON.stringify(entryOf(id))).toContain("--root");
    disconnectColabClient(id, moved);
    expect(read(id)).toBe(before);
  }
});

test("a client whose folder moved leaves no entry behind", () => {
  write("claude", "{}\n");
  connectColabClient("claude", options);
  const moved = { ...options, env: { CLAUDE_CONFIG_DIR: join(home, "claude-two") } };
  mkdirSync(join(home, "claude-two"));
  connectColabClient("claude", moved);
  expect(read("claude")).toBe("{}\n");
  expect(existsSync(join(home, "claude-two", ".claude.json"))).toBe(true);
  expect(Object.keys(records())).toEqual(["claude"]);
});
