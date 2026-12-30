/** Connecting coding clients to Google Colab, only ever in temporary client homes. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ADVISOR_MCP_SERVER_NAME, advisorCommandArgs, mountAdvisorMcpForClient, unmountAdvisorMcpForClient } from "../../src/advisor/client-mcp";
import { COLAB_MCP_SERVER_NAME } from "../../src/colab/client-entry-files";
import {
  COLAB_CLIENT_IDS, ColabClientError, connectColabClient, disconnectColabClient, disconnectRecordedColabClients, listColabClients,
  type ColabClientId,
} from "../../src/colab/client-connect";
import { withConfigWriteLock } from "../../src/codex/config-write-lock";
import * as atomic from "../../src/config/atomic-write";
import * as mcpConfig from "../../src/integrations/mcp-client-config";
import { fingerprint, integrationsDir, readRecords, writeRecord } from "../../src/integrations/ownership";
import { setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home: string;
let options: NonNullable<Parameters<typeof connectColabClient>[1]>;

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
const JSON_CLIENTS = mcpConfig.JSON_MCP_CLIENT_IDS;
const legacyKorean = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]); // "한글" in CP949, invalid as UTF-8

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

test("an explicit home controls Codex even when empty or when CODEX_HOME uses a tilde", () => {
  for (const [custom, expected] of [
    ["", join(home, ".codex")], ["~", home], ["~/profiles/test", join(home, "profiles", "test")],
    ["~\\local", join(home, "local")], ["relative", join(home, "relative")], [join(home, "absolute"), join(home, "absolute")],
  ]) {
    const clients = listColabClients({ ...options, env: { CODEX_HOME: custom } });
    expect(clients.filter(c => c.id === "codex").map(c => c.configPath)).toEqual([join(expected, "config.toml")]);
  }
  expect(readdirSync(home)).toEqual([]);
});

test("Codex appears once beside the JSON clients, and none are found in an empty home", () => {
  expect(JSON_CLIENTS as readonly string[]).not.toContain("codex");
  expect(COLAB_CLIENT_IDS as readonly string[]).toEqual(Object.keys(LOCATIONS));
  for (const id of JSON_CLIENTS) expect(mcpConfig.MCP_CLIENTS[id].id).toBe(id);
  const clients = listColabClients(options);
  expect(clients.map(client => [client.state, client.detected])).toEqual(COLAB_CLIENT_IDS.map(() => ["not_connected", false]));
  expect(clients.map(client => client.configPath)).toEqual(COLAB_CLIENT_IDS.map(fileOf));
  for (const id of COLAB_CLIENT_IDS) expect(refusal(() => connectColabClient(id, options))).toMatchObject({ code: "client_not_found", httpStatus: 404 });
  expect(readdirSync(home)).toEqual([]);
});

for (const id of ["commandcode", "qoder"] as const) {
  test(`${id}: Advisor and Colab preserve unrelated JSON tokens on registration and cleanup`, () => {
    const original = '{"label":"한글\ufffd","account":9007199254740993,"rate":1e400,"mcpServers":{"other":{"id":9007199254740995}},'
      + '"hooks":{"UserPromptSubmit":[{"matcher":"existing","id":9007199254740997,"hooks":[]}]}}\r\n';
    write(id, original);
    expect(connectColabClient(id, options).changed).toBe(true);
    const withColab = read(id);
    expect(mountAdvisorMcpForClient(id, options).ok).toBe(true);
    for (const token of ["9007199254740993", "1e400", "9007199254740995", "9007199254740997"]) {
      expect(read(id)).toContain(token);
    }
    expect(unmountAdvisorMcpForClient(id, options)).toMatchObject({ ok: true, changed: true });
    expect(read(id)).toBe(withColab);
    expect(disconnectColabClient(id, options).changed).toBe(true);
    expect(read(id)).toBe(original);
  });
}

for (const operation of ["mount", "unmount"] as const) {
  test(`Advisor ${operation} keeps a Colab registration published while staging`, () => {
    const id = "commandcode";
    write(id, '{"mcpServers":{"other":{"command":"keep"}}}');
    if (operation === "unmount") expect(mountAdvisorMcpForClient(id, options).ok).toBe(true);
    let published: string | undefined;
    const original = atomic.atomicWriteFile;
    const spy = spyOn(atomic, "atomicWriteFile").mockImplementation((path, content, io, hooks) => {
      if (path !== fileOf(id) || published !== undefined) return original(path, content, io, hooks);
      original(path, content, io, {
        ...hooks,
        beforeRename(tmp, dest) {
          hooks?.beforeRename?.(tmp, dest);
          published = "";
          connectColabClient(id, options);
          published = read(id);
        },
      });
    });
    try {
      const change = operation === "mount" ? mountAdvisorMcpForClient : unmountAdvisorMcpForClient;
      expect(change(id, options).ok).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(published).toContain(COLAB_MCP_SERVER_NAME);
    expect(read(id)).toBe(published);
    if (operation === "unmount") expect(unmountAdvisorMcpForClient(id, options).ok).toBe(true);
    expect(stateOf(id)).toBe("connected");
  });
}

test("renewing Colab only replaces its changed fields, including inside the environment", () => {
  write("commandcode", "{}");
  connectColabClient("commandcode", options);
  const saved = read("commandcode")
    .replace('"opencodex-colab": {', '"opencodex-colab": {"counter":9007199254740993,')
    .replace('"env": {', '"env": {"custom":9007199254740995,');
  expect(saved).toContain('"counter":9007199254740993');
  expect(saved).toContain('"custom":9007199254740995');
  write("commandcode", saved);
  const moved = { ...options, execPath: "/moved/bun" };
  expect(connectColabClient("commandcode", moved).changed).toBe(true);
  expect(read("commandcode")).toBe(saved.replace("/opt/ocx/bun", "/moved/bun"));
});

for (const conflict of ["after-script", "before-hook-rename"] as const) {
  test(`Qoder retains the cleanup record when settings change (${conflict})`, () => {
    const id = "qoder";
    write(id, "{}");
    const file = fileOf(id);
    const script = join(dirname(file), "hooks", "opencodex-advisor-notice.sh");
    let fired = false;
    function edit() {
      fired = true;
      const latest = parse(id);
      write(id, JSON.stringify({ ...latest, hooks: { UserPromptSubmit: {} }, userEdit: true }));
    }
    const original = atomic.atomicWriteFile;
    const spy = spyOn(atomic, "atomicWriteFile").mockImplementation((path, content, io, hooks) => {
      if (!fired && path === script && conflict === "after-script") {
        original(path, content, io, hooks);
        edit();
      } else if (!fired && path === file && conflict === "before-hook-rename" && String(content).includes("UserPromptSubmit")) {
        original(path, content, io, { ...hooks, beforeRename(tmp, dest) { hooks?.beforeRename?.(tmp, dest); edit(); } });
      } else original(path, content, io, hooks);
    });
    try {
      expect(mountAdvisorMcpForClient(id, options)).toMatchObject({ ok: false, changed: true });
    } finally {
      spy.mockRestore();
    }
    expect(fired).toBe(true);
    expect(parse(id)).toMatchObject({ userEdit: true, hooks: { UserPromptSubmit: {} } });
    expect(existsSync(script)).toBe(true);
    expect(unmountAdvisorMcpForClient(id, options).ok).toBe(true);
    expect(existsSync(script)).toBe(false);
    expect(parse(id)).toMatchObject({ userEdit: true, hooks: { UserPromptSubmit: {} } });
  });
}

test("Qoder publishes Advisor and Colab settings and their Routing fingerprints under the same lock", () => {
  const id = "qoder";
  const configDir = join(home, ".opencodex");
  const dir = integrationsDir(configDir);
  write(id, '{"env":{"keep":"unchanged"}}');
  writeRecord({
    clientId: id, configPath: fileOf(id), fileFingerprint: fingerprint(read(id)), blockFingerprint: fingerprint("unchanged"),
    fragmentPaths: [["env", "keep"]], appliedAt: new Date().toISOString(), opId: "synthetic",
  }, dir);
  const lockStates: string[] = [];
  const sync = mcpConfig.syncOwnershipFingerprintIfClean;
  const spy = spyOn(mcpConfig, "syncOwnershipFingerprintIfClean").mockImplementation((...args) => {
    const db = new Database(join(configDir, "config-mutation.sqlite"), { readwrite: true });
    try {
      db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK");
      lockStates.push("unlocked");
    } catch (error) {
      lockStates.push((error as { code: string }).code);
    } finally { db.close(); }
    sync(...args);
  });
  const current = () => expect(readRecords(dir)[id]?.fileFingerprint).toBe(fingerprint(read(id)));
  try {
    expect(mountAdvisorMcpForClient(id, options).ok).toBe(true);
    current();
    expect(connectColabClient(id, options).changed).toBe(true);
    current();
    expect(unmountAdvisorMcpForClient(id, options).ok).toBe(true);
    current();
    expect(entryOf(id)).toBeDefined();
    expect(disconnectColabClient(id, options).changed).toBe(true);
    current();
  } finally { spy.mockRestore(); }
  expect(lockStates).toEqual(Array(6).fill("SQLITE_BUSY"));
});

for (const failAt of [1, 2]) {
  test(`Advisor records a published Qoder change if fingerprint write ${failAt} fails`, () => {
    const id = "qoder";
    write(id, '{"keep":1}');
    let count = 0;
    const spy = spyOn(mcpConfig, "syncOwnershipFingerprintIfClean").mockImplementation(() => {
      if (++count === failAt) throw new Error("routing failed");
    });
    try {
      expect(mountAdvisorMcpForClient(id, options)).toMatchObject({ ok: false, changed: true, error: expect.stringContaining("routing failed") });
    } finally { spy.mockRestore(); }
    expect(count).toBe(failAt);
    expect(parse(id).mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeDefined();
    expect(unmountAdvisorMcpForClient(id, options)).toMatchObject({ ok: true, changed: true });
    expect(parse(id).mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeUndefined();
    expect(parse(id).hooks).toBeUndefined();
    expect(parse(id).keep).toBe(1);
    expect(existsSync(join(dirname(fileOf(id)), "hooks", "opencodex-advisor-notice.sh"))).toBe(false);
  });
}

test("Command Code keeps separate Advisor and Colab entries when either is disconnected", () => {
  const id = "commandcode";
  write(id, '{"mcpServers":{"other":{"command":"keep"}}}');
  expect(mountAdvisorMcpForClient(id, options).ok).toBe(true);
  const advisor = parse(id).mcpServers[ADVISOR_MCP_SERVER_NAME];
  expect(advisor).toEqual(mcpConfig.buildClientMcpEntry("commandcode", advisorCommandArgs(join(home, ".opencodex"), options),
    { waitVariable: "OCX_ADVISOR_MCP_WAIT_MS", description: "" }));
  expect(connectColabClient(id, options).client.state).toBe("connected");
  expect(parse(id).mcpServers[ADVISOR_MCP_SERVER_NAME]).toEqual(advisor);
  expect(disconnectColabClient(id, options).changed).toBe(true);
  expect(parse(id).mcpServers[ADVISOR_MCP_SERVER_NAME]).toEqual(advisor);
  const original = connectColabClient(id, options);
  expect(original.client.state).toBe("connected");
  const entry = entryOf(id);
  expect(unmountAdvisorMcpForClient(id, options).ok).toBe(true);
  expect(parse(id).mcpServers).toEqual({ other: { command: "keep" }, [COLAB_MCP_SERVER_NAME]: entry });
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
    const legacy = Buffer.concat([Buffer.from('{"label":"'), legacyKorean, Buffer.from('"}')]);
    writeFileSync(fileOf(id), legacy);
    expect(mountAdvisorMcpForClient(id, options)).toMatchObject({ ok: false, changed: false });
    expect(existsSync(join(home, ".opencodex", "advisor-mcp-backups", id))).toBe(false);
    expect(stateOf(id)).toBe("unreadable");
    expect(refusal(() => connectColabClient(id, options)).code).toBe("config_unreadable");
    expect(existsSync(join(home, ".opencodex", "colab-client-backups", id))).toBe(false);
    expect(readFileSync(fileOf(id))).toEqual(legacy);
  });
});

/** What the clients themselves write into the entry in normal use. */
describe("an entry that its client keeps settings in", () => {
  /** Codex with an approved tool, a switched-off server, and the form `codex mcp add` gives every server. */
  const approve = '\n[mcp_servers.opencodex-colab.tools.colab_run]\napproval_mode = "approve"\n';
  const rewritten = (text: string) => text
    .replace(/\nenv = \{ (.*) \}\n([^]*)$/, (_all, env: string, rest: string) => `\n${rest.replaceAll(/= (\d+)\n/g, "= $1.0\n")}\n[mcp_servers.opencodex-colab.env]\n${env.replaceAll(", no_proxy", "\nno_proxy").replace(", NO_PROXY", "\nNO_PROXY")}\n`);
  const codexCases: [string, (text: string) => string][] = [
    ["an approved tool", text => text + approve],
    ["an approved tool in the middle of the file", text => `${text}${approve}\n[projects."/work"]\ntrust_level = "trusted"\n`],
    ["a switch at the end of the table", text => `${text}enabled = false\n`],
    ["the environment in a table of its own", rewritten],
    ["a list over several lines", text => text.replace(/args = \[(.*)\]/, (_all, list: string) => `args = [\n  ${list.replaceAll(", ", ",\n  ")}\n]`)],
    ["Windows line breaks", text => text.replaceAll("\n", "\r\n")],
  ];

  test.each(codexCases)("Codex: %s", (_name, change) => {
    write("codex", 'model = "x"\n');
    connectColabClient("codex", options);
    const changed = change(read("codex"));
    expect(changed).not.toBe(read("codex"));
    write("codex", changed);
    const before = parse("codex");
    expect(stateOf("codex")).toBe("connected");
    expect(connectColabClient("codex", options).changed).toBe(false);

    const moved = { ...options, execPath: "/new/bun" };
    expect(stateOf("codex", moved)).toBe("outdated");
    connectColabClient("codex", moved);
    expect(parse("codex")).toEqual({ ...before, mcp_servers: { "opencodex-colab": { ...before.mcp_servers["opencodex-colab"], command: "/new/bun" } } });

    disconnectColabClient("codex", moved);
    const { mcp_servers: _servers, ...rest } = before;
    expect(parse("codex")).toEqual(rest);
    if (Object.keys(rest).length === 1) expect(read("codex").replaceAll("\r\n", "\n")).toBe('model = "x"\n');
  });

  test("JSON clients: an approved tool, a switch, other key order and a variable of the user's", () => {
    write("cline", '{"mcpServers":{}}');
    connectColabClient("cline", options);
    const { command, args, env, ...rest } = entryOf("cline");
    write("cline", JSON.stringify({ mcpServers: { [COLAB_MCP_SERVER_NAME]: { ...rest, disabled: true, autoApprove: ["colab_run"], env: { ...env, HTTP_PROXY: "http://proxy.invalid" }, args, command } } }));
    expect(stateOf("cline")).toBe("connected");
    connectColabClient("cline", { ...options, execPath: "/new/bun" });
    expect(entryOf("cline")).toMatchObject({ command: "/new/bun", args, disabled: true, autoApprove: ["colab_run"], env: { ...env, HTTP_PROXY: "http://proxy.invalid" } });
    disconnectColabClient("cline", options);
    expect(parse("cline")).toEqual({ mcpServers: {} });
  });

  test("one that starts something else is refused, and still counts as recorded", () => {
    write("codex", "");
    connectColabClient("codex", options);
    write("codex", read("codex").replace('"/opt/ocx/bun"', '"/usr/bin/other"'));
    const client = listColabClients(options).find(({ id }) => id === "codex");
    expect(client).toMatchObject({ state: "foreign_entry", recorded: true });
    expect(refusal(() => disconnectColabClient("codex", options)).code).toBe("foreign_entry");
  });
});

describe("a JSON file", () => {
  test.each([
    ["lists on one line, wide numbers and number-like names", '{\n  "tools": ["a", "b"], "n": 1.0,\n  "id": 12345678901234567890,\n  "7": {"x":1},\n  "3": 0\n}\n'],
    ["two members of one name", '{\n  "a": 1,\n  "a": 2\n}'],
    ["everything on one line", '{"theme":"dark","mcpServers":{"other":{"command":"x \\"}{ \\\\"}}}'],
    ["one line with spaces", '{ "mcpServers": { "other": { "command": "x" } } }'],
    ["an empty line before the last server", '{\n    "mcpServers": {\n        "one": {},\n\n        "two": {"args": []}\n    }\n}\n'],
    ["an empty object of servers", '{\r\n  "mcpServers": {},\r\n  "last": "\\u00e9"\r\n}\r\n'],
    ["spaces inside the servers", '{ "mcpServers": {  \t } }'],
    ["blank lines inside the servers", '{\r\n  "mcpServers": {\r\n\t\r\n  }\r\n}'],
    ["whitespace inside the root", ' \t{\n\n  }\n'],
    ["a blank file", ' \r\n\t'],
  ])("has everything else back byte for byte: %s", (_name, original) => {
    write("claude", original);
    connectColabClient("claude", options);
    expect(stateOf("claude")).toBe("connected");
    // The user's own text stands there unchanged while the client is connected, too.
    const added = read("claude");
    connectColabClient("claude", { ...options, execPath: "/new/bun" });
    expect(read("claude")).toBe(added.replace("/opt/ocx/bun", "/new/bun"));
    disconnectColabClient("claude", options);
    expect(read("claude")).toBe(original);
  });

  test("with the entry twice is left alone", () => {
    write("claude", '{ "mcpServers": { "other": {} } }');
    connectColabClient("claude", options);
    const twice = read("claude").replace('"mcpServers": {', '"mcpServers": { "opencodex-colab": {},');
    write("claude", twice);
    expect(refusal(() => disconnectColabClient("claude", options)).code).toBe("config_unreadable");
    expect(read("claude")).toBe(twice);
  });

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

  test("uninstall keeps unreadable and incomplete ownership records for repair", () => {
    write("claude", "{}");
    connectColabClient("claude", options);
    const target = join(home, ".opencodex", "colab-client-entries.json");
    const original = readFileSync(target, "utf8");
    const file = read("claude");
    const row = JSON.parse(original).claude;
    for (const broken of ["{", "[]", '{"claude":null}', JSON.stringify({ claude: { ...row, roots: [true] } }),
      JSON.stringify({ claude: { ...row, previous: 1 } }), JSON.stringify({ claude: { ...row, retiring: {} } })]) {
      writeFileSync(target, broken);
      expect(refusal(() => disconnectRecordedColabClients(options)).code).toBe("config_unreadable");
      expect(readFileSync(target, "utf8")).toBe(broken);
      expect(read("claude")).toBe(file);
    }
    writeFileSync(target, original);
    disconnectRecordedColabClients(options);
    expect(read("claude")).toBe("{}");
  });

  test("an unreadable file keeps its ownership record until removal can be verified", () => {
    write("claude", "{}\n");
    write("codex", "");
    connectColabClient("claude", options);
    connectColabClient("codex", options);
    write("claude", `// mine\n${read("claude")}`);
    write("codex", `${read("codex")}model = \n`);
    const refused = () => { try { disconnectRecordedColabClients(options); return ""; } catch (error) { return (error as Error).message; } };
    for (const id of ["claude", "codex"] as const) expect(refused()).toContain(fileOf(id));
    expect(refused()).toMatch(/a comment.*repair/i);
    write("claude", "// mine\n{}\n");
    write("codex", "model = \n");
    for (const id of ["claude", "codex"] as const) expect(refused()).toContain(fileOf(id));
    expect(Object.keys(records()).sort()).toEqual(["claude", "codex"]);
    expect([read("claude"), read("codex")]).toEqual(["// mine\n{}\n", "model = \n"]);
    write("claude", "{}\n");
    write("codex", 'model = "fixed"\n');
    expect([refused(), records()]).toEqual(["", {}]);
    expect([read("claude"), read("codex")]).toEqual(["{}\n", 'model = "fixed"\n']);
  });

  test("disconnect reads escaped JSON keys before releasing ownership", () => {
    const initial = '{"mcpServers":{"other":{"command":"mine"}}}\n';
    write("claude", initial);
    connectColabClient("claude", options);
    write("claude", read("claude").replace(COLAB_MCP_SERVER_NAME, "opencodex\\u002dcolab"));
    expect(entryOf("claude")).toBeDefined();
    expect(disconnectColabClient("claude", options).client.state).toBe("not_connected");
    expect(read("claude")).toBe(initial);
    expect(records()).toEqual({});
  });

  test.each([true, false])("a shared renewal interrupted after publication is removable in either order (%s)", first => {
    const shared = { ...options, env: { WORKBUDDY_CONFIG_DIR: join(home, "shared") } };
    const file = join(home, "shared", "mcp.json");
    mkdirSync(dirname(file));
    const ids = ["workbuddy", "workbuddy-ai"] as const;
    for (const id of ids) connectColabClient(id, { ...shared, roots: [join(home, "old")] });
    const save = atomic.atomicWriteFile;
    let published = false;
    const failure = spyOn(atomic, "atomicWriteFile").mockImplementation((path, text, io, hooks) => {
      if (published && path.endsWith("colab-client-entries.json")) throw new Error("interrupted");
      save(path, text, io, hooks);
      if (path === file) published = true;
    });
    try {
      expect(refusal(() => connectColabClient(ids[0], { ...shared, roots: [join(home, "next")] })).message).toContain("interrupted");
    } finally { failure.mockRestore(); }
    expect(published).toBe(true);
    const installed = readFileSync(file, "utf8");
    expect(disconnectColabClient(ids[first ? 0 : 1], shared).changed).toBe(true);
    expect(readFileSync(file, "utf8")).toEqual(installed);
    expect(disconnectColabClient(ids[first ? 1 : 0], shared).changed).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(records()).toEqual({});
  });

  test("shared by two clients keeps the entry until both are disconnected", () => {
    const shared = { ...options, env: { WORKBUDDY_CONFIG_DIR: join(home, "shared") } };
    mkdirSync(join(home, "shared"));
    const roots = [join(home, "restricted")];
    connectColabClient("workbuddy", { ...shared, roots });
    expect(stateOf("workbuddy-ai", shared)).toBe("not_connected");
    const file = join(home, "shared", "mcp.json");
    const before = readFileSync(file, "utf8");
    expect(connectColabClient("workbuddy-ai", shared).client.roots).toEqual(roots);
    expect(readFileSync(file, "utf8")).toBe(before);
    const first = disconnectColabClient("workbuddy", shared);
    expect(first.client).toMatchObject({ recorded: false, shared: true, note: expect.stringContaining("shared") });
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(stateOf("workbuddy-ai", shared)).toBe("connected");
    expect(disconnectColabClient("workbuddy-ai", shared).client.shared).toBeUndefined();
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
    ["with a BOM and a multiline string", '\uFEFF# 한글\ufffd\nnotes = """\n[mcp_servers.opencodex-colab]\n"""\n'],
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
    const legacy = Buffer.concat([Buffer.from("# "), legacyKorean, Buffer.from("\n")]);
    writeFileSync(fileOf("codex"), legacy);
    expect(refusal(() => connectColabClient("codex", options)).code).toBe("config_unreadable");
    expect(readFileSync(fileOf("codex"))).toEqual(legacy);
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
  const roots = [join(home, "restricted")];
  connectColabClient("claude", { ...options, roots });
  const moved = { ...options, env: { CLAUDE_CONFIG_DIR: join(home, "claude-two") } };
  mkdirSync(join(home, "claude-two"));
  expect(connectColabClient("claude", moved).client.roots).toEqual(roots);
  expect(read("claude")).toBe("{}\n");
  const config = JSON.parse(readFileSync(join(home, "claude-two", ".claude.json"), "utf8"));
  expect(config.mcpServers[COLAB_MCP_SERVER_NAME].args.slice(-2)).toEqual(["--root", ...roots]);
  expect(Object.keys(records())).toEqual(["claude"]);
});

for (const id of ["codex", "claude"] as const) {
  test.each(["busy", "destination", "old file"])("moving " + id + " recovers a failure at %s", step => {
    const original = id === "codex" ? 'model = "example"\n' : '{"untouched":true}\n';
    write(id, original);
    const roots = [join(home, "restricted")];
    connectColabClient(id, { ...options, roots });
    const old = read(id), prev = records();
    const dir = join(home, "next");
    mkdirSync(dir);
    const env = id === "codex" ? { CODEX_HOME: dir } : { CLAUDE_CONFIG_DIR: dir };
    const moved = { ...options, env };
    const next = join(dir, id === "codex" ? "config.toml" : ".claude.json");
    writeFileSync(next, step === "busy" ? (id === "codex" ? "broken = " : "{") : original);
    const before = readFileSync(next, "utf8");
    const save = atomic.atomicWriteFile;
    const failure = spyOn(atomic, "atomicWriteFile").mockImplementation((path, content, io, hooks) => {
      if (path === (step === "old file" ? fileOf(id) : next)) throw new Error("simulated storage failure");
      return save(path, content, io, hooks);
    });
    try { refusal(() => connectColabClient(id, moved)); }
    finally { failure.mockRestore(); }
    expect(read(id)).toBe(old);
    if (step === "old file") {
      expect(readFileSync(next, "utf8")).toContain(COLAB_MCP_SERVER_NAME);
      expect(records()[id]).toHaveProperty("retiring");
    } else {
      expect(readFileSync(next, "utf8")).toBe(before);
      expect(records()).toEqual(prev);
    }
    if (step === "busy") writeFileSync(next, original);
    expect(connectColabClient(id, moved).client.roots).toEqual(roots);
    expect(read(id)).toBe(original);
    expect(records()[id]).not.toHaveProperty("retiring");
    expect(connectColabClient(id, moved).changed).toBe(false);
    disconnectColabClient(id, moved);
    expect(readFileSync(next, "utf8")).toBe(original);
  });
}

test("disconnect finishes an interrupted client move without losing user settings", () => {
  write("claude", "{}");
  connectColabClient("claude", options);
  const dir = join(home, "new");
  mkdirSync(dir);
  const moved = { ...options, env: { CLAUDE_CONFIG_DIR: dir } };
  const next = join(dir, ".claude.json");
  const save = atomic.atomicWriteFile;
  const failure = spyOn(atomic, "atomicWriteFile").mockImplementation((path, content, io, hooks) => {
    if (path === fileOf("claude")) throw new Error("storage busy");
    return save(path, content, io, hooks);
  });
  try { refusal(() => connectColabClient("claude", moved)); }
  finally { failure.mockRestore(); }
  const updated = JSON.stringify({ ...parse("claude"), user: "changed" });
  write("claude", updated);
  expect(disconnectColabClient("claude", moved).changed).toBe(true);
  expect(JSON.parse(read("claude"))).toEqual({ user: "changed" });
  expect(existsSync(next)).toBe(false);
  expect(records()).toEqual({});
});

test.each([true, false])("a move interrupted before publishing a shared entry is removable in either order (%s)", destinationFirst => {
  const target = fileOf("qoder");
  const original = '{"theme":"dark"}\n';
  for (const id of ["qoder", "qoder-cn"] as const) {
    write(id, original);
    connectColabClient(id, options);
  }
  const moved = { ...options, execPath: "/next/bun", env: { QODERCN_CONFIG_DIR: dirname(target) } };
  const save = atomic.atomicWriteFile;
  let interrupted = false;
  const stop = spyOn(atomic, "atomicWriteFile").mockImplementation((path, text, io, hooks) => {
    // Neither the destination write nor the rollback of its reservation reached disk.
    if (path === target) interrupted = true;
    if (interrupted) throw new Error("interrupted");
    save(path, text, io, hooks);
  });
  try {
    expect(refusal(() => connectColabClient("qoder-cn", moved)).message).toContain("interrupted");
  } finally { stop.mockRestore(); }
  expect(interrupted).toBe(true);
  expect(records()["qoder-cn"]).toHaveProperty("retiring");
  const first = destinationFirst ? "qoder" : "qoder-cn";
  const last = destinationFirst ? "qoder-cn" : "qoder";
  expect(disconnectColabClient(first, moved).changed).toBe(true);
  expect(read(first)).toBe(original);
  expect(read(last)).toContain(COLAB_MCP_SERVER_NAME);
  expect(disconnectColabClient(last, moved).changed).toBe(true);
  expect([read("qoder"), read("qoder-cn"), records()]).toEqual([original, original, {}]);
});

test("moving into a shared file with different restrictions leaves both entries alone", () => {
  for (const id of ["qoder", "qoder-cn"] as const) {
    write(id, "{}");
    connectColabClient(id, { ...options, roots: [join(home, id)] });
  }
  const before = [read("qoder"), read("qoder-cn"), records()];
  const moved = { ...options, env: { QODERCN_CONFIG_DIR: dirname(fileOf("qoder")) } };
  expect(refusal(() => connectColabClient("qoder-cn", moved)).httpStatus).toBe(409);
  expect([read("qoder"), read("qoder-cn"), records()]).toEqual(before);
});

test("a routing failure after publication leaves ownership consistent on add, renewal and removal", () => {
  write("qoder", "{  }");
  const sync = spyOn(mcpConfig, "syncOwnershipFingerprintIfClean").mockImplementation(() => { throw new Error("routing failed"); });
  try {
    for (const execPath of ["/first/bun", "/second/bun"]) {
      const at = { ...options, execPath };
      expect(refusal(() => connectColabClient("qoder", at)).message).toContain("routing failed");
      expect(entryOf("qoder").command).toBe(execPath);
      expect(stateOf("qoder", at)).toBe("connected");
      expect(connectColabClient("qoder", at).changed).toBe(false);
    }
    expect(refusal(() => disconnectColabClient("qoder", options)).message).toContain("routing failed");
    expect(records()).toEqual({});
    expect(read("qoder")).toBe("{  }");
  } finally {
    sync.mockRestore();
  }
});
