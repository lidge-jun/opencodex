/**
 * Whose is `opencodex.config.toml` when no journal can tell? Only a file that holds nothing but what OpenCodex writes
 * is OpenCodex's. The restore itself is compared with its preview in tests/server/connection-status-routes.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProfileFile, buildProfileFileForTarget, preserveUnmanagedProfileKeys } from "../../src/codex/inject/config-toml";
import { isGeneratedCodexProfile } from "../../src/codex/inject/profile-ownership";
import type { CodexRoutingTarget } from "../../src/codex/inject/routing-target";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const targets: CodexRoutingTarget[] = ["http://127.0.0.1:10100/v1", "http://[::1]:10100/v1", "http://hub.example.test/v1", "https://hub.example.test:8443/v1",
  // As a configured host name comes out of standaloneCodexRoutingTarget: the comment names it the way a URL spells it.
  "http://MyHub.LAN:10100/v1", "http://192.0.2.1:80/v1", "http://[2001:DB8:0::1]:10100/v1"]
  .flatMap(baseUrl => [{}, { requiresAdmissionToken: true }, { desktopAuthless: true }, { clientCompaction: true }]
    .map(extra => ({ baseUrl, requiresAdmissionToken: false, tokenEnv: "OPENCODEX_API_AUTH_TOKEN" as const, ...extra })));
const current = targets.flatMap(target => [undefined, null, "/home/me/.codex/opencodex-catalog.json", "C:\\Users\\me \"x\"\\catalog.json"]
  .flatMap(catalog => [false, true].flatMap(websockets => [undefined, true, false].flatMap(fastMode =>
    [undefined, 'My "Hub" [1]'].map(name => buildProfileFileForTarget(target, catalog, websockets, fastMode, name))))));

/** What earlier releases wrote, from the history of buildProfileFile and buildProviderTableBlock. */
const PROFILE_HEAD = (host: string) => `# OpenCodex proxy profile — use with: codex --profile opencodex
# Routes all model requests through the opencodex proxy at ${host}
model_provider = "opencodex"
`;
const FALLBACK_HEAD = `# OpenCodex proxy fallback config (Design B)
# Root override that points Codex's built-in openai provider at the proxy on 127.0.0.1:10100.
# Merge these root keys into ~/.codex/config.toml manually if auto-injection was removed.
openai_base_url = "http://127.0.0.1:10100/v1"
`;
const FAST = '\n[features]\nfast_mode = true\n';
const TABLE = (host: string, extra = "") => `
# Auto-injected by opencodex
[model_providers.opencodex]
name = "OpenCodex Proxy"
base_url = "http://${host}/v1"
wire_api = "responses"
${extra}`;
const earlier = [
  PROFILE_HEAD("localhost:10100"),
  PROFILE_HEAD("localhost:10100") + 'model_catalog_json = "/home/me/.codex/opencodex-catalog.json"\n',
  PROFILE_HEAD("localhost:10100") + 'model_catalog_json = "/home/me/.codex/opencodex-catalog.json"\n' + FAST,
  PROFILE_HEAD("localhost:10100") + FAST + TABLE("localhost:10100", "requires_openai_auth = true\n"),
  PROFILE_HEAD("localhost:10100") + FAST + TABLE("localhost:10100", "requires_openai_auth = true\nsupports_websockets = true\n"),
  PROFILE_HEAD("192.0.2.1:10100") + FAST
    + TABLE("192.0.2.1:10100", 'requires_openai_auth = true\nenv_http_headers = { "x-opencodex-api-key" = "OPENCODEX_API_AUTH_TOKEN" }\n'),
  PROFILE_HEAD("192.0.2.1:10100") + TABLE("192.0.2.1:10100", 'requires_openai_auth = true\nenv_key = "OPENCODEX_API_AUTH_TOKEN"\nsupports_websockets = true\n'),
  PROFILE_HEAD("127.0.0.1:10100") + FAST + TABLE("127.0.0.1:10100", "requires_openai_auth = false\n").replace("by opencodex", "by opencodex (undo: ocx restore)"),
  FALLBACK_HEAD + 'model_catalog_json = "/home/me/.codex/opencodex-catalog.json"\n' + FAST,
];

describe("a profile OpenCodex generated", () => {
  test("is recognized in every form this version writes", () => {
    expect(new Set(current).size).toBeGreaterThan(200);
    expect(current.filter(content => !isGeneratedCodexProfile(content))).toEqual([]);
    expect(isGeneratedCodexProfile(buildProfileFile(10100, null, true, true, "192.0.2.1", true))).toBe(true);
  });
  test.each(earlier.map((content, index) => [index, content] as const))("is recognized as an earlier release wrote it (%i)", (_index, content) => {
    expect(() => Bun.TOML.parse(content)).not.toThrow();
    expect(isGeneratedCodexProfile(content)).toBe(true);
  });
});

test("every character a catalog path can hold is recognized as OpenCodex writes it", () => {
  const characters = Array.from({ length: 0x180 }, (_, code) => String.fromCharCode(code)).concat("\u2028", "한", "😀");
  expect(characters.filter(character => !isGeneratedCodexProfile(buildProfileFile(10100, "/a" + character + "b", false, true, undefined, true)))).toEqual([]);
});

describe("the provider name", () => {
  const named = (name: string) => buildProfileFileForTarget({ ...targets[0]!, requiresAdmissionToken: true }, null, false, true, name);

  test.each(["Mine", "Größe 한 😀", 'a "b" \\ c', "half \ud800 of a pair", "n".repeat(128)])("%j is recognized as OpenCodex writes it", name => {
    expect(named(name)).toContain("name = " + JSON.stringify(name));
    expect(isGeneratedCodexProfile(named(name))).toBe(true);
  });
  test.each(["", " ", " Mine", "Mine ", "a\tb", "a\u0007b", "a\u007fb", "n".repeat(129)])("%j is one OpenCodex never writes", name => {
    expect(named(name)).not.toContain("name = " + JSON.stringify(name) + "\n");
    expect(isGeneratedCodexProfile(named("Mine").replace('name = "Mine"', () => "name = " + JSON.stringify(name)))).toBe(false);
  });
});

test.each(["me:secret@gateway.example.test", "gateway.example.test/codex", "gateway.example.test?key=1", "gateway.example.test#1", "https://gateway.example.test"])(
  "a first release never named %s as its proxy", host => { expect(isGeneratedCodexProfile(PROFILE_HEAD(host))).toBe(false); });

describe("lines that no release wrote together", () => {
  const admission = buildProfileFileForTarget({ ...targets[0]!, requiresAdmissionToken: true }, "/home/me/catalog.json", true, true, "Mine");
  const auth = "requires_openai_auth = true\n";
  const header = 'env_http_headers = { "x-opencodex-api-key" = "OPENCODEX_API_AUTH_TOKEN" }\n';
  const cyber = "capabilities = { cyber_access_programs = true }\n";

  test("taking out one line leaves a file of ours only where a release or setting has none", () => {
    const lines = admission.split("\n");
    expect(isGeneratedCodexProfile(admission)).toBe(true);
    const optional = lines.filter((line, index) => line !== "" && isGeneratedCodexProfile(lines.filter((_line, other) => other !== index).join("\n")));
    expect(optional).toEqual(['model_catalog_json = "/home/me/catalog.json"', 'env_key = "OPENCODEX_API_AUTH_TOKEN"', "supports_websockets = true", cyber.trim()]);
  });
  test.each([
    ["a token without the login line", admission.replace(auth, "")],
    ["a token and no login", admission.replace(auth, "requires_openai_auth = false\n")],
    ["the header of earlier releases under the marker of later ones", admission.replace(/env_key = .*\n/, () => header)],
    ["the header beside a name of the person", PROFILE_HEAD("192.0.2.1:10100") + TABLE("192.0.2.1:10100", auth + header).replace("OpenCodex Proxy", "Mine")],
    ["capabilities under the earlier marker", PROFILE_HEAD("192.0.2.1:10100") + TABLE("192.0.2.1:10100", auth + cyber)],
    ["the first releases' keys with fast mode off", PROFILE_HEAD("localhost:10100") + FAST.replace("true", "false")],
    ["the first releases' keys for another machine", PROFILE_HEAD("192.0.2.1:10100")],
  ])("%s", (_name, content) => {
    expect(() => Bun.TOML.parse(content)).not.toThrow();
    expect(isGeneratedCodexProfile(content)).toBe(false);
  });
});

describe("a profile with anything else in it is the person's", () => {
  const fallback = buildProfileFile(10100, "/home/me/.codex/opencodex-catalog.json", false, false, undefined, true);
  const named = buildProfileFile(10100, "/home/me/.codex/opencodex-catalog.json", true, true, "192.0.2.1", true);
  const generated = [["fallback", fallback], ["named", named]] as const;

  test.each([
    ["no file", null], ["an empty file", ""], ["their own settings", 'model = "gpt-5.5"\n'],
    ["their own provider under our name", 'model_provider = "opencodex"\n\n[model_providers.opencodex]\nname = "Mine"\nbase_url = "http://127.0.0.1:10100/v1"\nwire_api = "responses"\n'],
    ["our first line above their settings", '# OpenCodex proxy fallback config (Design B)\nmodel = "gpt-5.5"\nopenai_base_url = "http://127.0.0.1:10100/v1"\n'],
  ])("%s", (_name, content) => { expect(isGeneratedCodexProfile(content)).toBe(false); });

  test.each(generated)("%s: one added or changed line", (_name, content) => {
    expect(isGeneratedCodexProfile(content)).toBe(true);
    const variants = {
      "a key kept from an earlier profile": preserveUnmanagedProfileKeys("stream_max_retries = 9\n", content),
      "a key at the end": content.trimEnd() + "\nmodel_verbosity = \"low\"\n",
      "a table at the end": content.trimEnd() + '\n\n[mcp_servers.mine]\ncommand = "mine"\n',
      "a comment of theirs": content.replace("[features]", "# keep this on\n[features]"),
      "a note behind a value": content.replace("fast_mode = true", "fast_mode = true # mine"),
      "another endpoint": content.replace(/(base_url = "http:\/\/)[^/]+/, "$1gateway.example.test"),
      "another endpoint with a password, in both places": content.replaceAll(/(?:127\.0\.0\.1|192\.0\.2\.1):10100/g, "me:secret@gateway.example.test"),
      "another endpoint with a path, in both places": content.replaceAll(/(?:127\.0\.0\.1|192\.0\.2\.1):10100/g, "gateway.example.test/codex"),
      "a path that leads to ours": content.replace(/(base_url = "http:\/\/[^/]+)\/v1/, "$1/other/../v1"),
      "an empty query": content.replace(/(base_url = "http:\/\/[^"]+)/, "$1?"),
      "an empty fragment": content.replace(/(base_url = "http:\/\/[^"]+)/, "$1#"),
      "another endpoint than the comment names": content.replace(/(base_url = "http:\/\/)[^/]+/, "$1192.0.2.99:10100"),
      "an empty line more": content.replace("[features]", "\n[features]"),
      "an empty line less": content.replace("\n\n[features]", "\n[features]"),
      "a last line of a space that is none": content + "\n\u00a0\n",
      "other line ends": content.replaceAll("\n", "\r\n"),
      "no last line end": content.trimEnd(),
      "a line taken out": content.replace(/.*base_url = .*\n/, ""),
      "the same line twice": content.replace(/(model_catalog_json = .*\n)/, "$1$1"),
      "an invalid value": content.replace(/model_catalog_json = .*/, 'model_catalog_json = "\\q"'),
      "an escape without a code point": content.replace(/model_catalog_json = .*/, 'model_catalog_json = "\\uZZZZ"'),
      "a letter written as an escape": content.replace(/model_catalog_json = .*/, 'model_catalog_json = "/\\u0063atalog"'),
      "a line feed written as a code point": content.replace(/model_catalog_json = .*/, 'model_catalog_json = "/\\u000acatalog"'),
      "an escape in capitals": content.replace(/model_catalog_json = .*/, 'model_catalog_json = "/\\u001Fcatalog"'),
      "half of a pair as an escape": content.replace(/model_catalog_json = .*/, 'model_catalog_json = "/\\ud83d\\ude00"'),
      "an escaped slash": content.replace(/model_catalog_json = .*/, 'model_catalog_json = "\\/catalog"'),
    };
    for (const [name, text] of Object.entries(variants)) {
      expect({ name, changed: text !== content, generated: isGeneratedCodexProfile(text) }).toEqual({ name, changed: true, generated: false });
    }
  });
});
/** A restore in a child with homes of its own. "body" runs with the modules below in scope and sets "out". */
function restoreChild(profile: string | Buffer, body: string) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-profile-race-")));
  try {
    for (const dir of ["codex", "ocx", "home"]) mkdirSync(join(root, dir));
    writeFileSync(join(root, "codex", "config.toml"), ROUTED);
    writeFileSync(join(root, "codex", "opencodex.config.toml"), profile);
    const child = Bun.spawnSync([process.execPath, "--eval", `
      const fs = require("node:fs");
      const { spyOn } = require("bun:test");
      const section = require("./src/codex/inject/config-write-section");
      const history = require("./src/codex/history-provider");
      const { restoreNativeCodexAsync } = require("./src/codex/inject");
      const profilePath = require("./src/codex/paths").CODEX_PROFILE_PATH;
      ${body}
    `], {
      cwd: repoRoot(), stdout: "pipe", stderr: "pipe",
      env: { ...process.env, CODEX_HOME: join(root, "codex"), OPENCODEX_HOME: join(root, "ocx"), HOME: join(root, "home"), USERPROFILE: join(root, "home") },
    });
    if (child.exitCode !== 0) throw new Error(child.stderr.toString().slice(-3000));
    const read = (name: string) => { const path = join(root, "codex", name); return existsSync(path) ? readFileSync(path, "utf8") : null; };
    const profilePath = join(root, "codex", "opencodex.config.toml");
    return {
      out: JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!), config: read("config.toml"), profile: read("opencodex.config.toml"),
      bytes: existsSync(profilePath) ? [...readFileSync(profilePath)] : null,
    };
  } finally { removeTreeWithRetry(root); }
}
const ROUTED = 'model_provider = "opencodex"\n\n[model_providers.opencodex]\nname = "opencodex"\nbase_url = "http://127.0.0.1:10100/v1"\n';
const EDITED = 'model = "mine"\n';
const EDIT = `section.setBeforeCodexConfigPublishForTests(site => { if (site === "profile") fs.writeFileSync(profilePath, ${JSON.stringify(EDITED)}); });`;
/** The history check after config and profile are done refuses, so everything is rolled back. */
const LATE_REFUSAL = `
  let removed = false;
  const remove = section.removeCodexProfileEntry;
  spyOn(section, "removeCodexProfileEntry").mockImplementation((...args) => { const left = remove(...args); removed = true; return left; });
  const preflight = history.preflightCodexHistoryInjection;
  spyOn(history, "preflightCodexHistoryInjection").mockImplementation((...args) => removed ? "history_fixture_refusal" : preflight(...args));
`;
const RUN = `restoreNativeCodexAsync().then(result => console.log(JSON.stringify({ success: result.success, message: result.message })));`;

describe("an edit made while a restore runs", () => {
  const generated = buildProfileFile(10100);

  test("keeps the profile, and the restore says so", () => {
    const { out, config, profile } = restoreChild(generated, EDIT + RUN);
    expect({ success: out.success, kept: out.message.includes("Kept opencodex.config.toml"), profile }).toEqual({ success: true, kept: true, profile: EDITED });
    expect(config).not.toContain("opencodex");
  }, SPAWN_BUDGET_MS);

  test("keeps the profile also when it changed into another one OpenCodex could have written", () => {
    const switched = buildProfileFile(10100, null, false, false, undefined, false);
    expect([switched === generated, isGeneratedCodexProfile(switched)]).toEqual([false, true]);
    const { out, profile } = restoreChild(generated, EDIT.replace(JSON.stringify(EDITED), () => JSON.stringify(switched)) + RUN);
    expect({ success: out.success, kept: out.message.includes("Kept opencodex.config.toml because it changed"), profile }).toEqual({ success: true, kept: true, profile: switched });
  }, SPAWN_BUDGET_MS);

  test("is not written over when a later step fails and config.toml is rolled back", () => {
    const { out, config, profile } = restoreChild(generated, EDIT + LATE_REFUSAL + RUN);
    expect({ success: out.success, config, profile }).toEqual({ success: false, config: ROUTED, profile: EDITED });
  }, SPAWN_BUDGET_MS);

  test("without one, that roll back brings the removed profile back", () => {
    const { out, config, profile } = restoreChild(generated, LATE_REFUSAL + RUN);
    expect({ success: out.success, config, profile }).toEqual({ success: false, config: ROUTED, profile: generated });
  }, SPAWN_BUDGET_MS);
});

test("bytes that are no text are not ours, for the restore and its preview", () => {
  const [head, tail] = buildProfileFile(10100, "/home/me/SPLIT", false, false, undefined, true).split("SPLIT") as [string, string];
  const { out, profile } = restoreChild(Buffer.concat([Buffer.from(head), Buffer.from([0xff]), Buffer.from(tail)]), `
    const preview = require("./src/codex/restore-preview").previewCodexNativeRestore({ historyDisposition: () => ({ kind: "proceed" }) });
    restoreNativeCodexAsync().then(result => console.log(JSON.stringify({ preserved: preview.profilePreserved, success: result.success, message: result.message })));
  `);
  expect(out).toMatchObject({ preserved: true, success: true, message: expect.stringContaining("Kept opencodex.config.toml") });
  expect(profile).toContain("\ufffd");
}, SPAWN_BUDGET_MS);

test("the character those bytes are read as is text when the file holds it", () => {
  const { out, profile } = restoreChild(buildProfileFile(10100, "/home/me/\ufffd", false, false, undefined, true), `
    const preview = require("./src/codex/restore-preview").previewCodexNativeRestore({ historyDisposition: () => ({ kind: "proceed" }) });
    restoreNativeCodexAsync().then(result => console.log(JSON.stringify({ preserved: preview.profilePreserved, success: result.success })));
  `);
  expect({ out, profile }).toEqual({ out: { preserved: false, success: true }, profile: null });
}, SPAWN_BUDGET_MS);

describe("an edit made while a journal puts the profile back", () => {
  /** A real injection over "own", and the restore of its journal. */
  const replay = (own: string | null, edited: string | null) => restoreChild("", `
    const { injectCodexConfig } = require("./src/codex/inject");
    const configPath = require("./src/codex/paths").CODEX_CONFIG_PATH;
    fs.writeFileSync(configPath, "");
    ${own === null ? "fs.unlinkSync(profilePath);" : `fs.writeFileSync(profilePath, ${JSON.stringify(own)});`}
    injectCodexConfig(10100, { port: 10100, providers: {}, defaultProvider: "openai" }, { catalogPath: null }).then(async injected => {
      if (!injected.success || !fs.readFileSync(profilePath, "utf8").includes("10100")) throw new Error("fixture injection failed: " + injected.message);
      const routed = fs.readFileSync(configPath, "utf8");
      ${edited === null ? "" : EDIT.replace(JSON.stringify(EDITED), () => JSON.stringify(edited))}
      const result = await restoreNativeCodexAsync();
      console.log(JSON.stringify({ success: result.success, routed: routed === fs.readFileSync(configPath, "utf8"), journal: fs.existsSync(require("./src/codex/journal").JOURNAL_PATH) }));
    });
  `);
  const cases = [["a profile the person had", 'model = "before"\n'], ["no profile", null]] as const;

  test.each(cases)("back to %s: the edit stays, nothing is half restored and the journal is kept", (_name, own) => {
    const { out, profile } = replay(own, EDITED);
    expect({ out, profile }).toEqual({ out: { success: false, routed: true, journal: true }, profile: EDITED });
  }, SPAWN_BUDGET_MS);
  test("an edit that is the earlier profile already is not taken for the restore's own write", () => {
    const { out, profile } = replay('model = "before"\n', 'model = "before"\n');
    expect({ out, profile }).toEqual({ out: { success: false, routed: true, journal: true }, profile: 'model = "before"\n' });
  }, SPAWN_BUDGET_MS);
  test.each(cases)("back to %s without an edit", (_name, own) => {
    const { out, profile } = replay(own, null);
    expect({ out, profile }).toEqual({ out: { success: true, routed: false, journal: false }, profile: own });
  }, SPAWN_BUDGET_MS);
});

describe("an edit made while a roll back puts the profile back", () => {
  /** "ours" is what the section made of the profile, "before" what the roll back wants there again. */
  const rollBack = (ours: string | null, before: string | null, edited: string | number[] | null) => restoreChild(ours ?? "ours", `
    const locks = require("./src/codex/config-write-lock");
    const coordination = require("./src/codex/inject-coordination");
    const paths = require("./src/codex/paths");
    const ours = ${JSON.stringify(ours)}, edited = ${JSON.stringify(edited)};
    if (ours === null) fs.unlinkSync(profilePath);
    const locked = locks.withConfigWriteLock(paths.CODEX_CONFIG_PATH, held => {
      section.beginCodexWriteSection(held);
      locks.recordPublishedCodexProfile(held, ours);
      coordination.setAfterCompensationDecisionForTests(surface => { if (surface === "profile" && edited !== null) fs.writeFileSync(profilePath, typeof edited === "string" ? edited : Buffer.from(edited)); });
      return coordination.restoreCodexPreImages({ config: fs.readFileSync(paths.CODEX_CONFIG_PATH, "utf8"), profile: ${JSON.stringify(before)}, journal: null }, held);
    });
    console.log(JSON.stringify(locked.value));
  `);
  const cases = [["over a removal", null, "before"], ["over our bytes", "ours", "before"], ["by removing ours", "ours", null]] as const;

  test.each(cases)("%s keeps the edit and reports the roll back as incomplete", (_name, ours, before) => {
    const { out, profile } = rollBack(ours, before, EDITED);
    expect({ out, profile }).toEqual({ out: { complete: false, unrestored: ["profile", "journal"] }, profile: EDITED });
  }, SPAWN_BUDGET_MS);
  test.each(["before", null])("bytes that only read like ours are an edit (back to %j)", before => {
    const edited = [0x61, 0xff, 0x62];
    const { out, bytes } = rollBack("a\ufffdb", before, edited);
    expect({ out, bytes }).toEqual({ out: { complete: false, unrestored: ["profile", "journal"] }, bytes: edited });
  }, SPAWN_BUDGET_MS);
  test.each(cases)("%s completes without one", (_name, ours, before) => {
    const { out, profile } = rollBack(ours, before, null);
    expect({ out, profile }).toEqual({ out: { complete: true, unrestored: [] }, profile: before });
  }, SPAWN_BUDGET_MS);
});

test("a profile that cannot be read safely stops the restore before anything changes, as its preview says", () => {
  const oversized = "#".repeat(1024 * 1024 + 16);
  const { out, config, profile } = restoreChild(oversized, `
    const preview = require("./src/codex/restore-preview").previewCodexNativeRestore({ historyDisposition: () => ({ kind: "proceed" }) });
    restoreNativeCodexAsync().then(result => console.log(JSON.stringify({ outcome: preview.outcome, success: result.success, message: result.message })));
  `);
  expect(out).toMatchObject({ outcome: "unreadable", success: false, message: expect.stringContaining("could not be read safely") });
  expect({ config, same: profile === oversized }).toEqual({ config: ROUTED, same: true });
}, SPAWN_BUDGET_MS);
