import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { omoJsoncPath, omoReasoningFor, planOmoRoles, readOmoRoleModels, writeOmoRoleModel } from "../../src/clients/omo-role-models";

let dir: string | null = null;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

function file(text?: string): string {
  dir = mkdtempSync(join(tmpdir(), "ocx-omo-roles-"));
  const path = join(dir, "omo.jsonc");
  if (text !== undefined) writeFileSync(path, text);
  return path;
}

describe("omo role models", () => {
  test("writes [codex].agents.<role>.model and keeps sibling keys and indentation", () => {
    const path = file('{\n    "agents": { "sisyphus": { "model": "a" } },\n    "[codex]": { "agents": { "explorer": { "reasoning": "high" } } }\n}\n');
    expect(writeOmoRoleModel("explorer", "gpt-5.6-sol", path)).toBe("written");
    const written = readFileSync(path, "utf8");
    expect(JSON.parse(written)).toEqual({
      agents: { sisyphus: { model: "a" } },
      "[codex]": { agents: { explorer: { reasoning: "high", model: "gpt-5.6-sol" } } },
    });
    expect(written.startsWith('{\n    "agents"')).toBe(true);
    expect(written.endsWith("}\n")).toBe(true);
    expect(readOmoRoleModels(path)).toEqual({ state: "present", models: { explorer: "gpt-5.6-sol" } });
    expect(writeOmoRoleModel("explorer", "gpt-5.6-sol", path)).toBe("unchanged");
  });

  test("creates the [codex] block in a file that has none", () => {
    const path = file("{}");
    expect(writeOmoRoleModel("librarian", "m", path)).toBe("written");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ "[codex]": { agents: { librarian: { model: "m" } } } });
  });

  test("reasoning is set, kept, or removed with the model", () => {
    const path = file('{ "[codex]": { "agents": { "plan": { "model": "a", "reasoning": "low", "temperature": 0.2 } } } }');
    const entry = () => JSON.parse(readFileSync(path, "utf8"))["[codex]"].agents.plan;
    expect(writeOmoRoleModel("plan", "a", path, "low")).toBe("unchanged");
    expect(writeOmoRoleModel("plan", "b", path)).toBe("written");
    expect(entry()).toEqual({ model: "b", reasoning: "low", temperature: 0.2 });
    expect(writeOmoRoleModel("plan", "b", path, "xhigh")).toBe("written");
    expect(entry()).toEqual({ model: "b", reasoning: "xhigh", temperature: 0.2 });
    expect(writeOmoRoleModel("plan", "b", path, null)).toBe("written");
    expect(entry()).toEqual({ model: "b", temperature: 0.2 });
  });

  test("an omitted model changes only reasoning and never adds a model", () => {
    const path = file('{ "[codex]": { "agents": { "plan": { "model": "a", "reasoning": "low", "temperature": 0.2 } } } }');
    const agents = () => JSON.parse(readFileSync(path, "utf8"))["[codex]"].agents;
    expect(writeOmoRoleModel("plan", undefined, path)).toBe("unchanged");
    expect(writeOmoRoleModel("plan", undefined, path, "low")).toBe("unchanged");
    expect(writeOmoRoleModel("plan", undefined, path, "high")).toBe("written");
    expect(agents().plan).toEqual({ model: "a", reasoning: "high", temperature: 0.2 });
    expect(writeOmoRoleModel("plan", undefined, path, null)).toBe("written");
    expect(agents().plan).toEqual({ model: "a", temperature: 0.2 });

    // A role without an entry gets a reasoning-only one, which LazyCodex accepts.
    expect(writeOmoRoleModel("explorer", undefined, path, "off")).toBe("written");
    expect(agents().explorer).toEqual({ reasoning: "off" });
    expect(readOmoRoleModels(path)).toEqual({ state: "present", models: { plan: "a" } });
    expect(writeOmoRoleModel("explorer", undefined, path, null)).toBe("written");
    expect(agents().explorer).toEqual({});
  });

  test("an omitted model with nothing to set creates no entry and no [codex] block", () => {
    const text = '{\n  "other": 1\n}\n';
    const path = file(text);
    expect(writeOmoRoleModel("explorer", undefined, path, null)).toBe("unchanged");
    expect(writeOmoRoleModel("explorer", undefined, path)).toBe("unchanged");
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  test("Codex efforts map to the levels LazyCodex accepts", () => {
    expect(omoReasoningFor("none")).toBe("off");
    expect(omoReasoningFor("xhigh")).toBe("xhigh");
    expect(omoReasoningFor("max")).toBe("max");
    expect(omoReasoningFor("ultra")).toBeNull();
  });

  test("a bare codex key, which LazyCodex ignores, is neither read nor written", () => {
    const path = file('{ "codex": { "agents": { "explorer": { "model": "stale" } } } }');
    expect(readOmoRoleModels(path)).toEqual({ state: "present", models: {} });
    expect(writeOmoRoleModel("explorer", "m", path)).toBe("written");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      codex: { agents: { explorer: { model: "stale" } } },
      "[codex]": { agents: { explorer: { model: "m" } } },
    });
  });

  test.each<[name: string, before: string, reasoning: string | null | undefined, after: string]>([
    ["comments around and inside the entry",
      '{\n  // pick carefully\n  "[codex]": { /* mine */\n    "agents": {\n      "explorer": {\n        // fast one\n        "model": "a", // was b\n        "reasoning": /* deep */ "low",\n      },\n    },\n  },\n  "big": 12345678901234567890,\n}\n',
      "high",
      '{\n  // pick carefully\n  "[codex]": { /* mine */\n    "agents": {\n      "explorer": {\n        // fast one\n        "model": "m", // was b\n        "reasoning": /* deep */ "high",\n      },\n    },\n  },\n  "big": 12345678901234567890,\n}\n'],
    ["an absent role behind a trailing comma",
      '{\n  "[codex]": {\n    "agents": {\n      "plan": { "model": "a" }, // keep  \n    }\n  }\n}\n',
      "low",
      '{\n  "[codex]": {\n    "agents": {\n      "plan": { "model": "a" }, // keep  \n      "explorer": {\n        "model": "m",\n        "reasoning": "low"\n      },\n    }\n  }\n}\n'],
    ["a missing agents section and CR line endings",
      '{\r  "[codex]": {\r    // nothing yet\t\r  }\r}\r',
      undefined,
      '{\r  "[codex]": {\r    // nothing yet\t\r    "agents": {\r      "explorer": {\r        "model": "m"\r      }\r    }\r  }\r}\r'],
    ["a missing [codex] section, tabs, CRLF and a BOM",
      '\ufeff{\r\n\t// theirs\r\n\t"other": 1\r\n}\r\n',
      undefined,
      '\ufeff{\r\n\t// theirs\r\n\t"other": 1,\r\n\t"[codex]": {\r\n\t\t"agents": {\r\n\t\t\t"explorer": {\r\n\t\t\t\t"model": "m"\r\n\t\t\t}\r\n\t\t}\r\n\t}\r\n}\r\n'],
    ["a removed key between comments",
      '{\n  "[codex]": { "agents": { "explorer": {\n    // why\n    "reasoning": "low", // slow\n    "model": "a" // name\n  } } }\n}\n',
      null,
      '{\n  "[codex]": { "agents": { "explorer": {\n    // why\n    // slow\n    "model": "m" // name\n  } } }\n}\n'],
    ["spaces behind a line comment before the last key",
      '{"[codex]":{"agents":{"explorer":{"model":"a", // keep  \n "reasoning":"low"}}}}',
      null,
      '{"[codex]":{"agents":{"explorer":{"model":"m" // keep  \n }}}}'],
    ["a tab behind a line comment before CRLF",
      '{"[codex]":{"agents":{"explorer":{"model":"a", // keep\t\r\n "reasoning":"low"}}}}',
      null,
      '{"[codex]":{"agents":{"explorer":{"model":"m" // keep\t\r\n }}}}'],
  ])("a save changes only its own values in a file with %s", (_name, before, reasoning, after) => {
    const path = file(before);
    expect(writeOmoRoleModel("explorer", "m", path, reasoning)).toBe("written");
    expect(readFileSync(path, "utf8")).toBe(after);
    expect(readOmoRoleModels(path)).toMatchObject({ state: "present", models: { explorer: "m" } });
  });

  test("an entry that loses its last key goes, unless a comment stands in it", () => {
    const path = file('{ "[codex]": { "agents": {\n  "plan": { "model": "a" },\n  "explorer": { /* mine */ "model": "b" }\n} } }\n');
    const plan = planOmoRoles(["plan", "explorer", "absent"], () => ({ model: null }), path);
    expect(plan).toMatchObject({ status: "change", after: '{ "[codex]": { "agents": {\n  "explorer": { /* mine */ }\n} } }\n' });
  });

  test("a file with comments is reported and left byte for byte", () => {
    const text = '{ "[codex]": { "agents": { "explorer": { "reasoning": /* why */ "low" } } } }';
    const path = file(text);
    expect(writeOmoRoleModel("explorer", "m", path, null)).toBe("invalid");
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  test("comment detection ignores comment markers inside strings", () => {
    const path = file('{ "[codex]": { "agents": { "explorer": { "model": "a", "reasoning": "// /* low */" } } } }');
    expect(writeOmoRoleModel("explorer", undefined, path, null)).toBe("written");
    expect(readFileSync(path, "utf8")).toBe('{ "[codex]": { "agents": { "explorer": { "model": "a" } } } }');
  });

  test("a key written twice is invalid and left byte for byte", () => {
    const text = '{ "[codex]": { "agents": { "explorer": { "model": "a", "model": "b" } } } }';
    const path = file(text);
    expect(writeOmoRoleModel("explorer", "m", path)).toBe("invalid");
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  test("a double BOM is invalid and the original file is left byte for byte", () => {
    const text = '\ufeff\ufeff{ "other": "keep", "[codex]": {} }\n';
    const path = file(text);
    expect(writeOmoRoleModel("explorer", "m", path)).toBe("invalid");
    expect(readFileSync(path)).toEqual(Buffer.from(text));
    expect(readOmoRoleModels(path)).toEqual({ state: "invalid" });
  });

  test("a file that is not UTF-8 is invalid and left byte for byte", () => {
    const path = file("");
    // "한글" in the Korean code page.
    const bytes = Buffer.concat([Buffer.from('{ "note": "'), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]), Buffer.from('", "[codex]": {} }\n')]);
    writeFileSync(path, bytes);
    expect(writeOmoRoleModel("explorer", "m", path)).toBe("invalid");
    expect(readOmoRoleModels(path)).toEqual({ state: "invalid" });
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });

  test("a single BOM is accepted and retained when writing", () => {
    const path = file('\ufeff{ "other": "keep", "[codex]": {} }\n');
    expect(writeOmoRoleModel("explorer", "m", path)).toBe("written");
    const written = readFileSync(path, "utf8");
    expect(written.startsWith("\ufeff{")).toBe(true);
    expect(JSON.parse(written.slice(1))).toEqual({
      other: "keep", "[codex]": { agents: { explorer: { model: "m" } } },
    });
    expect(readOmoRoleModels(path)).toEqual({ state: "present", models: { explorer: "m" } });
  });

  test("a missing file is reported absent and not created", () => {
    const path = file();
    expect(writeOmoRoleModel("explorer", "m", path)).toBe("absent");
    expect(readOmoRoleModels(path)).toEqual({ state: "absent" });
    expect(() => readFileSync(path)).toThrow();
  });

  test("refuses a symlink substituted before the integration file is opened", () => {
    const path = file("{}");
    const secret = join(dir!, "secret.json");
    writeFileSync(secret, '{ "tokens": { "access_token": "secret" } }');
    const realOpen = fs.openSync;
    const spy = spyOn(fs, "openSync").mockImplementation(((target, flags, mode) => {
      if (target === path) {
        rmSync(path);
        symlinkSync(secret, path);
      }
      return realOpen(target, flags, mode);
    }) as typeof fs.openSync);
    try {
      expect(writeOmoRoleModel("explorer", "m", path)).toBe("invalid");
      expect(readFileSync(secret, "utf8")).toBe('{ "tokens": { "access_token": "secret" } }');
    } finally {
      spy.mockRestore();
    }
  });

  test.each(["dev", "ino"] as const)("rejects distinct %s values that collide as numbers", identity => {
    const path = file("{}");
    const first = 2n ** 53n;
    const second = first + 1n;
    expect(first).not.toBe(second);
    expect(Number(first)).toBe(Number(second));
    const numeric = fs.lstatSync(path);
    const exact = fs.lstatSync(path, { bigint: true });
    const realFstat = fs.fstatSync;
    const realLstat = fs.lstatSync;
    const opened = spyOn(fs, "fstatSync").mockImplementation(((fd, options) => {
      const stats = realFstat(fd, options);
      return Object.assign(stats, { [identity]: options?.bigint ? first : Number(first) });
    }) as typeof fs.fstatSync);
    const current = spyOn(fs, "lstatSync").mockImplementation(((target, options) => {
      if (target !== path) return realLstat(target, options);
      return Object.assign(options?.bigint ? exact : numeric, {
        [identity]: options?.bigint ? second : Number(second),
      });
    }) as typeof fs.lstatSync);
    const read = spyOn(fs, "readFileSync");
    const close = spyOn(fs, "closeSync");
    try {
      expect(readOmoRoleModels(path)).toEqual({ state: "invalid" });
      expect(writeOmoRoleModel("explorer", "m", path)).toBe("invalid");
      expect(read).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(2);
      expect(close.mock.calls.map(([fd]) => fd)).toEqual(opened.mock.calls.map(([fd]) => fd));
    } finally {
      close.mockRestore();
      read.mockRestore();
      current.mockRestore();
      opened.mockRestore();
    }
    expect(readFileSync(path, "utf8")).toBe("{}");
  });

  test.skipIf(process.platform === "win32").each(["read", "write"])(
    "%s refuses a FIFO without waiting for a writer",
    operation => {
      const path = file();
      expect(spawnSync("mkfifo", [path], { timeout: 3000 }).status).toBe(0);
      const moduleUrl = new URL("../../src/clients/omo-role-models.ts", import.meta.url).href;
      const script = `
        const { readOmoRoleModels, writeOmoRoleModel } = await import(${JSON.stringify(moduleUrl)});
        const result = process.argv[2] === "read"
          ? readOmoRoleModels(process.argv[1])
          : writeOmoRoleModel("explorer", "m", process.argv[1]);
        console.log(JSON.stringify(result));
      `;
      // A subprocess deadline bounds the test even if synchronous open regresses.
      const child = spawnSync(process.execPath, ["--eval", script, path, operation], {
        timeout: 3000, killSignal: "SIGKILL", encoding: "utf8",
      });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual(operation === "read" ? { state: "invalid" } : "invalid");
      expect(fs.lstatSync(path).isFIFO()).toBe(true);
    },
  );

  test("a [codex] value of the wrong shape is invalid rather than overwritten", () => {
    const text = '{ "[codex]": { "agents": ["explorer"] } }';
    const path = file(text);
    expect(writeOmoRoleModel("explorer", "m", path)).toBe("invalid");
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  test("an explicit null [codex], agents, or role entry is invalid and left byte for byte", () => {
    for (const text of ['{ "[codex]": null }', '{ "[codex]": { "agents": null } }', '{ "[codex]": { "agents": { "explorer": null } } }']) {
      const path = file(text);
      expect(writeOmoRoleModel("explorer", "m", path)).toBe("invalid");
      expect(readFileSync(path, "utf8")).toBe(text);
      rmSync(dir!, { recursive: true, force: true });
    }
  });

  test("an unreadable file reads as unreadable, and the write still reports the failure", () => {
    const path = file('{ "[codex]": {} }');
    const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const spy = spyOn(fs, "readFileSync").mockImplementation((() => { throw denied; }) as never);
    try {
      expect(readOmoRoleModels(path)).toEqual({ state: "unreadable" });
      expect(() => writeOmoRoleModel("explorer", "m", path)).toThrow("EACCES");
    } finally {
      spy.mockRestore();
    }
  });

  test("the path follows HOME before USERPROFILE", () => {
    expect(omoJsoncPath({ HOME: "/h", USERPROFILE: "/u" }, "/os")).toBe(join("/h", ".omo", "omo.jsonc"));
    expect(omoJsoncPath({ USERPROFILE: "/u" }, "/os")).toBe(join("/u", ".omo", "omo.jsonc"));
    expect(omoJsoncPath({}, "/os")).toBe(join("/os", ".omo", "omo.jsonc"));
  });
});
