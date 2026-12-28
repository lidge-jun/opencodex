/**
 * OpenCode, OpenClaw, Hermes, Kimi Code and Gemini CLI keep everything in their files that is not ours.
 *
 * One table, one sequence: connect, edit the file beside our entries, let a refresh run, disconnect. The file then has
 * to be the one the person would have without us, byte for byte: comments, key order, unknown keys, quotes, line ends.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { INTEGRATION_CLIENTS, type IntegrationClientId } from "../../src/integrations/registry";
import { readIntegrationState } from "../../src/integrations/state";
import { createIntegrationStateStore } from "../../src/integrations/store";
import {
  applyIntegrationCoordinated, disableIntegrationCoordinated, refreshIntegrationCoordinated, restoreIntegrationCoordinated,
} from "../../src/integrations/writer";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "ocx-preservation-")); });
afterEach(() => { removeTreeWithRetry(home); });

const config = {
  port: 10100, hostname: "127.0.0.1", defaultProvider: "mock",
  providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1/v1" } },
} as OcxConfig;
const model = { namespaced: "openai/gpt-5.5", provider: "openai", id: "gpt-5.5", contextWindow: 400_000 };

/** What one file holds before we connect, and an edit the person makes while connected. */
interface UserFile { name?: string; text: string; from: string; to: string }

const FILES: Partial<Record<IntegrationClientId, UserFile[]>> = {
  opencode: [{
    text: `// My OpenCode settings
{
  "$schema": "https://opencode.ai/config.json", // editor help
  "zeta": { "unknown": [1, 2,], },
  /* providers I pay for */
  "provider": {
    // home server
    "mine": { "npm": "@ai-sdk/openai-compatible", "options": { "baseURL": "http://keep-me/v1" } },
  },
  "alpha": true,
}
`,
    from: '"alpha": true,', to: '"alpha": false, // changed while connected\n  "later": "added",',
  }],
  openclaw: [{
    text: `// gateway
{
  zeta: 'single quotes',
  models: {
    mode: "merge", // keep the bundled catalog
    providers: {
      mine: { baseUrl: 'http://keep-me/v1', models: [], },
    },
  },
  /* unknown to opencodex */
  alpha: 0x10,
}
`,
    from: "alpha: 0x10,", to: "alpha: 0x11, // changed while connected\n  later: +1,",
  }],
  hermes: [{
    text: `# My Hermes settings
zeta: 'single quotes'
providers:
  # home server
  mine:
    base_url: http://keep-me/v1
alpha: true # note
`,
    from: "alpha: true # note", to: "alpha: false # changed while connected\nlater: added",
  }],
  kimi: [{
    text: `# My Kimi settings
zeta = 'single quotes'

[providers.mine] # home server
type = "openai_legacy"
base_url = "http://keep-me/v1"

[[hooks]]
event = "Stop"

[alpha]
known = true # note
`,
    from: "known = true # note", to: "known = false # changed while connected\nlater = 1",
  }],
  "gemini-cli": [{
    text: "# My variables\nexport GOOGLE_CLOUD_PROJECT='mine'\n\nZETA=1 # note\nALPHA=\"two\\nlines\"\n",
    from: "ZETA=1 # note", to: "ZETA=2 # changed while connected\nLATER=added",
  }, {
    name: "settings.json",
    text: `// My Gemini settings
{
  "zeta": { "unknown": [1, 2] },
  "security": {
    // folders I trust
    "folderTrust": { "enabled": true }
  },
  "ui": { "theme": "GitHub" } // note
}
`,
    from: '"theme": "GitHub"', to: '"theme": "Dracula", "later": 1',
  }],
};

describe.each(Object.entries(FILES) as [IntegrationClientId, UserFile[]][])("%s", (clientId, files) => {
  const spec = INTEGRATION_CLIENTS[clientId];
  const pathOf = ({ name }: UserFile) => {
    const configPath = spec.configPath({}, home);
    return name === undefined ? configPath : join(dirname(configPath), name);
  };
  const read = () => files.map(file => existsSync(pathOf(file)) ? readFileSync(pathOf(file), "utf8") : null);
  const input = (port = 10100) => ({
    clientId, models: [model], config, port, home, env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(home, "system", "settings.json") }, store: createIntegrationStateStore(join(home, "store", "integrations")),
  });
  const start = (eol = "\n") => {
    mkdirSync(spec.detectDir({}, home), { recursive: true });
    for (const file of files) {
      mkdirSync(dirname(pathOf(file)), { recursive: true });
      writeFileSync(pathOf(file), file.text.replaceAll("\n", eol));
    }
  };
  const unified = (port?: number) => readIntegrationState(input(port)).unifiedState;

  test("an edit beside our entries survives refresh and disconnect, and the file ends as the person's own", async () => {
    start();
    expect(await applyIntegrationCoordinated(input())).toMatchObject({ ok: true, changed: true });
    expect(unified()).toBe("on");
    files.forEach((file, index) => {
      const connected = read()[index]!;
      expect(connected).not.toBe(file.text);
      expect(connected).toContain(file.from);
      writeFileSync(pathOf(file), connected.replace(file.from, file.to));
    });
    // An edit beside our entries is not a change to the integration.
    expect(unified()).toBe("on");
    expect(unified(10999)).toBe("modified");
    if (clientId !== "hermes") expect(await refreshIntegrationCoordinated(input(10999))).toMatchObject({ ok: true, changed: true });
    // Hermes refreshes an edited file only when asked to (structure/clients/hermes.md).
    else expect(await applyIntegrationCoordinated(input(10999))).toMatchObject({ ok: true, changed: true });
    expect(read().join("\n")).toContain("10999");
    expect(await disableIntegrationCoordinated(input(10999))).toMatchObject({ ok: true, changed: true });
    expect(read()).toEqual(files.map(file => file.text.replace(file.from, file.to)));
    expect(unified()).toBe("off");
  });

  test("connecting and disconnecting gives a file with Windows line ends back byte for byte", async () => {
    start("\r\n");
    const before = read();
    expect((await applyIntegrationCoordinated(input())).ok).toBe(true);
    for (const text of read()) expect(text!.replaceAll("\r\n", "")).not.toContain("\n");
    expect((await disableIntegrationCoordinated(input())).ok).toBe(true);
    expect(read()).toEqual(before);
  });

  test("undo brings the exact text from before the connection back", async () => {
    start();
    const applied = await applyIntegrationCoordinated(input());
    if (!applied.ok) throw new Error(applied.message);
    expect((await restoreIntegrationCoordinated({ ...input(), opId: applied.opId! })).ok).toBe(true);
    expect(read()).toEqual(files.map(file => file.text));
    expect(unified()).toBe("off");
  });
});

describe("a comment inside an entry of ours", () => {
  test.each([
    ["opencode", '"npm": "@ai-sdk/openai",'], ["openclaw", '"api": '],
  ] as const)("%s refuses instead of dropping it, and says where it is", async (clientId, anchor) => {
    const configPath = INTEGRATION_CLIENTS[clientId].configPath({}, home);
    mkdirSync(dirname(configPath), { recursive: true });
    const input = { clientId, models: [model], config, port: 10100, env: {}, home, store: createIntegrationStateStore(join(home, "store")) };
    writeFileSync(configPath, "{\n  \"mine\": 1\n}\n");
    expect((await applyIntegrationCoordinated(input)).ok).toBe(true);
    const text = readFileSync(configPath, "utf8").replace(anchor, `/* mine */ ${anchor}`);
    expect(text).toContain("/* mine */");
    writeFileSync(configPath, text);
    const refused = await disableIntegrationCoordinated(input);
    expect(refused).toMatchObject({ ok: false, reason: "unsafe" });
    expect(refused.message).toContain("comment inside an opencodex entry");
    expect(readFileSync(configPath, "utf8")).toBe(text);
  });
});
