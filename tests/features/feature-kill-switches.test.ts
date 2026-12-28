import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { join } from "node:path";
import { setFeaturesDisabled } from "../../src/features/feature-safety-store";
import * as reader from "../../src/lib/bounded-file-read";
import {
  disabledFeatures, featureDisabled, featureSafetyStatus, FEATURE_IDS, FEATURE_KILL_SWITCHES, parseFeatureSafetyFile,
  MAX_FILE_BYTES, readFeatureSafetyFile, resetFeatureKillSwitchesForTests, runWithFeatureSnapshot,
} from "../../src/features/kill-switches";
import { closeFeatureSafetyHome, disableInFile, openFeatureSafetyHome } from "../helpers/feature-safety-home";
import { repoRoot } from "../helpers/repo-root";
import { spawnTestChild } from "../helpers/spawn-test-child";

let home = "";
let warn: ReturnType<typeof spyOn<Console, "warn">>;
const file = () => join(home, "feature-safety.json");
const warnings = () => warn.mock.calls.map(call => String(call[0]));
const off = () => [...disabledFeatures()].sort();

beforeEach(() => { home = openFeatureSafetyHome(); warn = spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { warn.mockRestore(); closeFeatureSafetyHome(); });

describe("what turns a feature off", () => {
  test("nothing is off without a file or a variable, and checking creates nothing", () => {
    for (const id of FEATURE_IDS) expect(featureDisabled(id)).toBe(false);
    expect(existsSync(file())).toBe(false);
    expect(warnings()).toEqual([]);
  });

  test.each([...FEATURE_IDS])("%s can be turned off by the file and by the variable", id => {
    disableInFile(id);
    expect(off()).toEqual([id]);
    expect(featureDisabled(id)).toBe(true);
    disableInFile();
    resetFeatureKillSwitchesForTests();
    expect(featureDisabled(id)).toBe(false);
    resetFeatureKillSwitchesForTests();
    process.env.OCX_DISABLE_FEATURES = id;
    expect(off()).toEqual([id]);
    expect(featureDisabled(id)).toBe(true);
  });

  test("the variable adds to the file and cannot turn a feature on", () => {
    disableInFile("grok-acp");
    process.env.OCX_DISABLE_FEATURES = " Parked-MCP,acp-pool link-ws ,,";
    expect(off()).toEqual(["acp-pool", "grok-acp", "link-ws", "parked-mcp"]);
    process.env.OCX_DISABLE_FEATURES = "";
    expect(off()).toEqual(["grok-acp"]);
    process.env.OCX_DISABLE_FEATURES = "-grok-acp,!grok-acp,grok-acp=on";
    expect(off()).toEqual(["grok-acp"]);
  });

  test("a damaged config.json changes nothing", () => {
    writeFileSync(join(home, "config.json"), "{ broken");
    disableInFile("client-writers");
    process.env.OCX_DISABLE_FEATURES = "acp-pool";
    expect(off()).toEqual(["acp-pool", "client-writers"]);
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe("{ broken");
  });

  test("unknown ids are ignored with one warning each, and no id reaches a security check", () => {
    disableInFile("future-feature", "grok-acp", "auth");
    process.env.OCX_DISABLE_FEATURES = "management-auth,admission,agy-local-only,acp-pool";
    for (let i = 0; i < 3; i += 1) expect(off()).toEqual(["acp-pool", "grok-acp"]);
    expect(warnings().length).toBe(5);
    for (const id of ["future-feature", "auth", "management-auth", "admission", "agy-local-only"]) {
      expect(warnings().filter(line => line.includes(`"${id}"`))).toHaveLength(1);
    }
    const status = featureSafetyStatus();
    expect(status.file.unknown).toEqual(["future-feature", "auth"]);
    expect(status.env.unknown).toEqual(["management-auth", "admission", "agy-local-only"]);
    expect(status.features.map(feature => feature.id)).toEqual([...FEATURE_IDS]);
  });

  test("text from the variable is shortened and stripped before it is logged", () => {
    process.env.OCX_DISABLE_FEATURES = "\u001b[31m" + "x".repeat(200);
    disabledFeatures();
    expect(warnings()[0]).not.toContain("\u001b");
    expect(warnings()[0]!.length).toBeLessThan(200);
  });
});

describe("a file that cannot be used as it is", () => {
  // Replace the actual file after the descriptor closes but before the reader checks the path again.
  function replaceDuringReads(replacements: number) {
    const read = reader.readBoundedRegularFileSync;
    return spyOn(reader, "readBoundedRegularFileSync").mockImplementation((path, limit, options) => {
      const bytes = read(path, limit, options);
      if (path === file() && replacements-- > 0) {
        writeFileSync(path + ".next", JSON.stringify({ disabled: ["wasm-core", "link-ws"], revision: replacements }));
        renameSync(path + ".next", path);
      }
      return bytes;
    });
  }

  test("a cold start retries a replaced file before fixing the wasm-core decision", () => {
    disableInFile("wasm-core");
    const reads = replaceDuringReads(1);
    try {
      expect(featureDisabled("wasm-core")).toBe(true);
      expect(off()).toEqual(["link-ws", "wasm-core"]);
      expect(reads).toHaveBeenCalledTimes(2);
      expect(warnings()).toEqual([]);
    } finally { reads.mockRestore(); }
  });

  test("repeated replacements stop after two retries and preserve the cached policy", () => {
    disableInFile("grok-acp");
    expect(off()).toEqual(["grok-acp"]);
    disableInFile("wasm-core");
    const reads = replaceDuringReads(4);
    try {
      const state = readFeatureSafetyFile();
      expect(state.status).toBe("unreadable");
      expect([...state.disabled]).toEqual(["grok-acp"]);
      expect(reads).toHaveBeenCalledTimes(3);
    } finally { reads.mockRestore(); }
  });

  test("malformed preceding quotes do not hide an escaped id during repair", () => {
    writeFileSync(file(), String.raw`{"bad":"oops, "disabled":["\u0067rok-acp"]}`);
    expect(off()).toEqual(["grok-acp"]);
    expect(readFeatureSafetyFile().unknown).toEqual([]);
    expect(setFeaturesDisabled(["link-ws"], true).repaired).toBe(true);
    expect(off()).toEqual(["grok-acp", "link-ws"]);
  });

  test("truncated JSON retains escaped known ids without collecting arbitrary strings", () => {
    writeFileSync(file(), String.raw`{"disabled":["link-ws","future-feature","\u0067rok-acp"`);
    expect(off()).toEqual(["grok-acp", "link-ws"]);
    expect(readFeatureSafetyFile().unknown).toEqual([]);
    expect(setFeaturesDisabled(["link-ws"], false).repaired).toBe(true);
    expect(off()).toEqual(["grok-acp"]);
  });

  test("an oversized safety file keeps the last readable switches", () => {
    writeFileSync(file(), '{"disabled":["grok-acp"]}'.padEnd(MAX_FILE_BYTES));
    expect(off()).toEqual(["grok-acp"]);
    writeFileSync(file(), " ".repeat(MAX_FILE_BYTES + 1));
    expect(readFeatureSafetyFile().status).toBe("unreadable");
    expect(off()).toEqual(["grok-acp"]);
    expect(() => setFeaturesDisabled(["link-ws"], true)).toThrow("cannot be read");
    resetFeatureKillSwitchesForTests();
    process.env.OCX_DISABLE_FEATURES = "link-ws";
    expect(readFeatureSafetyFile().status).toBe("unreadable");
    expect(off()).toEqual(["link-ws"]);
  });

  test.skipIf(process.platform === "win32")("a FIFO and symlinks return unreadable without blocking or clearing switches", async () => {
    disableInFile("grok-acp");
    execFileSync("mkfifo", [join(home, "pipe")], { timeout: 2_000 });
    // A blocking open would also stall an in-process timeout.
    const child = await spawnTestChild([process.execPath, "--eval", `
      const { renameSync, symlinkSync, unlinkSync } = require("node:fs");
      const { featureSafetyPath, readFeatureSafetyFile } = require("./src/features/kill-switches");
      const path = featureSafetyPath();
      const pipe = require("node:path").join(process.env.OPENCODEX_HOME, "pipe");
      function read() {
        const state = readFeatureSafetyFile();
        console.log(state.status, ...state.disabled);
      }
      read();
      renameSync(path, path + ".saved");
      renameSync(pipe, path);
      read();
      renameSync(path, pipe);
      symlinkSync(pipe, path);
      read();
      unlinkSync(path);
      symlinkSync(path + ".saved", path);
      read();
    `], { cwd: repoRoot(), env: { ...process.env, OPENCODEX_HOME: home }, deadlineMs: 3_000 });
    expect(child.timedOut).toBe(false);
    expect(child.exitCode).toBe(0);
    expect(child.stdout.trim().split("\n")).toEqual([
      "ok grok-acp", "unreadable grok-acp", "unreadable grok-acp", "unreadable grok-acp",
    ]);
  }, 12_000);

  test.each([
    ["a trailing comma", '{"version":1,"disabled":["grok-acp","link-ws",]}', ["grok-acp", "link-ws"]],
    ["a cut-off file", '{"disabled":["client-writers"', ["client-writers"]],
    ["another shape", '{"features":{"acp-pool":{"disabled":true}}}', ["acp-pool"]],
    ["mixed entries", '{"disabled":["acp-pool",7]}', ["acp-pool"]],
    ["nothing useful", "not json", []],
    ["null", "null", []],
  ])("%s keeps every feature it names off", (_name, text, expected) => {
    const state = parseFeatureSafetyFile(text);
    expect(state.status).toBe("invalid");
    expect([...state.disabled]).toEqual(expected as never);
  });

  test("it is reported once, and the next edit repairs it without losing a switch", () => {
    writeFileSync(file(), '{"disabled":["future-feature","grok-acp",]}');
    expect(off()).toEqual(["grok-acp"]);
    disabledFeatures();
    expect(warnings().filter(line => line.includes("not valid"))).toHaveLength(1);
    expect(featureSafetyStatus().file.status).toBe("invalid");
    expect(setFeaturesDisabled(["link-ws"], true)).toEqual({ changed: true, repaired: true });
    expect(readFeatureSafetyFile().status).toBe("ok");
    expect(readFeatureSafetyFile().unknown).toEqual(["future-feature"]);
    expect(off()).toEqual(["grok-acp", "link-ws"]);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("losing access keeps the last known switches", () => {
    disableInFile("grok-acp");
    expect(off()).toEqual(["grok-acp"]);
    const beforeChmod = fs.lstatSync(file(), { bigint: true });
    chmodSync(file(), 0o000);
    const realLstatSync = fs.lstatSync;
    const sameTickStats = spyOn(fs, "lstatSync").mockImplementation((path, options) => {
      const stat = realLstatSync(path, options);
      if (path === file() && typeof options === "object" && options?.bigint) {
        Object.defineProperties(stat, {
          mtimeNs: { value: beforeChmod.mtimeNs },
          ctimeNs: { value: beforeChmod.ctimeNs },
        });
      }
      return stat;
    });
    try {
      expect(off()).toEqual(["grok-acp"]);
      expect(featureSafetyStatus().file.status).toBe("unreadable");
      expect(() => setFeaturesDisabled(["link-ws"], true)).toThrow("cannot be read");
    } finally {
      sameTickStats.mockRestore();
      chmodSync(file(), 0o600);
    }
  });
});

describe("when a change counts", () => {
  const turnFeatures = FEATURE_IDS.filter(id => FEATURE_KILL_SWITCHES[id].takesEffect === "next-turn");

  test("the effect of each feature follows the contract", () => {
    expect(Object.fromEntries(FEATURE_IDS.map(id => [id, FEATURE_KILL_SWITCHES[id].takesEffect]))).toEqual({
      "parked-mcp": "next-turn", "acp-pool": "next-turn", "wasm-core": "restart", "codex-app-server": "next-turn",
      "claude-cli-sdk": "next-turn", "grok-acp": "next-turn", "link-ws": "next-reconnect", "client-writers": "immediate",
    });
  });

  test.each(turnFeatures)("a running turn keeps %s as it was, and the next turn sees the change", async id => {
    await runWithFeatureSnapshot(async () => {
      disableInFile(id);
      await Bun.sleep(1);
      expect(featureDisabled(id)).toBe(false);
    });
    await runWithFeatureSnapshot(async () => {
      expect(featureDisabled(id)).toBe(true);
      disableInFile();
      await Bun.sleep(1);
      expect(featureDisabled(id)).toBe(true);
    });
    expect(featureDisabled(id)).toBe(false);
  });

  test.each(["client-writers", "link-ws"] as const)("%s is read again on every use, also inside a request", id => {
    runWithFeatureSnapshot(() => {
      disableInFile(id);
      expect(featureDisabled(id)).toBe(true);
      disableInFile();
      expect(featureDisabled(id)).toBe(false);
    });
  });

  test("wasm-core is fixed at the first use, and the status asks for a restart", () => {
    expect(featureDisabled("wasm-core")).toBe(false);
    disableInFile("wasm-core");
    expect(featureDisabled("wasm-core")).toBe(false);
    expect(featureSafetyStatus().features.find(feature => feature.id === "wasm-core")).toMatchObject({ disabled: true, disabledBy: ["file"], restartRequired: true });
    resetFeatureKillSwitchesForTests();
    expect(featureDisabled("wasm-core")).toBe(true);
    expect(featureSafetyStatus().features.find(feature => feature.id === "wasm-core")).toMatchObject({ disabled: true, restartRequired: false });
  });
});

describe("editing the file", () => {
  test("keeps other switches and ids this version does not know", () => {
    disableInFile("future-feature", "grok-acp");
    expect(setFeaturesDisabled(["acp-pool"], true)).toEqual({ changed: true, repaired: false });
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ version: 1, disabled: ["acp-pool", "grok-acp", "future-feature"] });
    expect(setFeaturesDisabled(["grok-acp", "acp-pool"], false)).toEqual({ changed: true, repaired: false });
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ version: 1, disabled: ["future-feature"] });
  });

  test("an edit that changes nothing writes nothing", () => {
    expect(setFeaturesDisabled(["grok-acp"], false)).toEqual({ changed: false, repaired: false });
    expect(existsSync(file())).toBe(false);
  });
});
