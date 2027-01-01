import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { dirname } from "node:path";
import { createTempHome, type TempHome } from "../helpers/temp-home";

// Install the fs wrapper before importing either publisher or rename helper.
const native = { ...fs };
const descriptors = new Map<number, string>();
let target = "";
let failure: "temp" | "directory" | null = null;
let events: string[] = [];
let stagedBytes = 0;
let interruptStage = false;
let probeFailure: "once" | "persist" | "replaced" | null = null;
let failedStage = "";
let cloneProbe: "path" | "fd" | "both" | "replaced" | null = null;
let failedClone = "";
let verifyOpen: ((path: string) => void) | undefined;
let denyStagingRead = false;
mock.module("node:fs", () => ({
  ...native,
  openSync: (...args: Parameters<typeof fs.openSync>) => {
    if (typeof args[1] === "number" && String(args[0]).endsWith(".tmp")) {
      if (denyStagingRead) throw Object.assign(new Error("no verification access"), { code: "EACCES" });
      if (verifyOpen && native.lstatSync(args[0]).size > 0) verifyOpen(String(args[0]));
    }
    const descriptor = native.openSync(...args);
    descriptors.set(descriptor, String(args[0])); return descriptor;
  },
  fstatSync: (fd: number, options?: fs.StatOptions) => {
    const path = descriptors.get(fd);
    if ((cloneProbe === "fd" || cloneProbe === "both") && path?.startsWith(target + ".ocx.") && path.endsWith(".tmp") && native.fstatSync(fd).size > 0) {
      failedClone = path;
      cloneProbe = cloneProbe === "both" ? "fd" : null;
      throw new Error("clone descriptor probe failed");
    }
    return native.fstatSync(fd, options);
  },
  lstatSync: (path: fs.PathLike, options?: fs.StatOptions) => {
    if ((cloneProbe === "path" || cloneProbe === "replaced") && String(path).startsWith(target + ".ocx.") && String(path).endsWith(".tmp") && native.lstatSync(path).size > 0) {
      failedClone = String(path);
      if (cloneProbe === "replaced") {
        native.unlinkSync(path);
        native.writeFileSync(path, "unrelated", { flag: "wx" });
      }
      cloneProbe = null;
      throw new Error("clone path probe failed");
    }
    if (probeFailure && String(path).endsWith(".tmp.stage") && (!failedStage || path === failedStage)) {
      failedStage = String(path);
      if (probeFailure === "replaced") {
        native.unlinkSync(path);
        native.writeFileSync(path, "unrelated", { flag: "wx" });
      }
      if (probeFailure !== "persist") probeFailure = null;
      throw new Error("staging identity unavailable");
    }
    return native.lstatSync(path, options);
  },
  closeSync: (descriptor: number) => { descriptors.delete(descriptor); native.closeSync(descriptor); },
  writeSync: (fd: number, bytes: Uint8Array, offset: number, length: number, position: number) => {
    if (!descriptors.get(fd)?.startsWith(target + ".ocx.") || native.fstatSync(fd).nlink !== 0) {
      return native.writeSync(fd, bytes, offset, length, position);
    }
    if (interruptStage && stagedBytes) throw new Error("interrupted snapshot patch");
    const count = native.writeSync(fd, bytes, offset, Math.min(length, 4096), position);
    stagedBytes += count;
    return count;
  },
  fsyncSync: (descriptor: number) => {
    const path = descriptors.get(descriptor) ?? "";
    const stage = path.startsWith(target + ".ocx.") ? "temp" : path === dirname(target) ? "directory" : null;
    if (stage) events.push("fsync:" + stage);
    if (stage && failure === stage) throw new Error("fixture fsync failure");
    native.fsyncSync(descriptor);
  },
  renameSync: (source: fs.PathLike, destination: fs.PathLike) => {
    if (String(destination) === target) events.push("rename");
    native.renameSync(source, destination);
  },
}));
const { atomicWriteFile, atomicWriteFileNoFollowStreamed, createAtomicSnapshotWriter } = await import("../../src/config/atomic-write");
const { publishConfigWriteTarget, withConfigWriteLock } = await import("../../src/codex/config-write-lock");
let home: TempHome;
beforeEach(() => {
  home = createTempHome("ocx-nofollow-streamed-");
  target = home.path("dashboard-sessions.json"); failure = null; events = [];
  native.writeFileSync(target, "previous");
});
afterEach(() => { failure = null; home.remove(); });
afterAll(() => { mock.restore(); });
function publish() {
  atomicWriteFileNoFollowStreamed(target, descriptor => native.writeFileSync(descriptor, "replacement"));
}

test("a custom snapshot rename uses the private full writer and can refuse publication", () => {
  const writer = createAtomicSnapshotWriter();
  const content = "a".repeat(160 * 1024);
  try {
    stagedBytes = 0;
    expect(() => writer.write(target, content, {
      rename: (temp, destination) => {
        expect(destination).toBe(target);
        expect(native.readFileSync(temp, "utf8")).toBe(content);
        throw new Error("publication refused");
      },
    })).toThrow("publication refused");
    expect(native.readFileSync(target, "utf8")).toBe("previous");
    expect(native.readdirSync(home.root).filter(name => name.endsWith(".tmp"))).toEqual([]);
    expect(stagedBytes).toBe(0);
  } finally { writer.reset(); }
});

test("ordinary string writes avoid a durability barrier", () => {
  atomicWriteFile(target, "ordinary");
  expect(events).toEqual(["rename"]);
});

for (const name of ["config.toml", "opencodex.config.toml", "opencodex-journal.json"]) {
  test(`locked ${name} publication preserves the old file on a failed flush and can retry`, () => {
    const config = home.path("config.toml");
    target = home.path(name);
    native.writeFileSync(config, "previous");
    native.writeFileSync(target, "previous");
    const result = withConfigWriteLock(config, held => {
      const save = () => publishConfigWriteTarget(config, held, target, (destination, hooks) =>
        atomicWriteFile(destination, "replacement", undefined, hooks));
      events = [];
      failure = "temp";
      expect(save).toThrow("fixture fsync failure");
      expect(events).toEqual(["fsync:temp"]);
      expect(native.readFileSync(target, "utf8")).toBe("previous");
      expect(native.readdirSync(home.root).filter(file => file.startsWith(name + ".ocx."))).toEqual([]);
      events = [];
      failure = null;
      save();
      expect(events).toEqual(process.platform === "win32" ? ["fsync:temp", "rename"] : ["fsync:temp", "rename", "fsync:directory"]);
      expect(native.readFileSync(target, "utf8")).toBe("replacement");
    });
    expect(result.ok).toBe(true);
  });
}

test("content fsync precedes publication, followed by best-effort directory fsync", () => {
  publish();
  expect(native.readFileSync(target, "utf8")).toBe("replacement");
  expect(events).toEqual(process.platform === "win32" ? ["fsync:temp", "rename"] : ["fsync:temp", "rename", "fsync:directory"]);
});

test("temp fsync failure prevents rename and removes the unpublished temporary file", () => {
  failure = "temp";
  expect(publish).toThrow("fixture fsync failure");
  expect(events).toEqual(["fsync:temp"]);
  expect(native.readFileSync(target, "utf8")).toBe("previous");
  expect(native.readdirSync(home.root).filter(name => name.includes(".ocx.") && name.endsWith(".tmp"))).toEqual([]);
});

test("a failed receipt after rename preserves the new bytes and still attempts directory sync where supported", () => {
  expect(() => atomicWriteFile(target, "committed", undefined, {
    syncBeforeRename: true,
    afterRename: () => { throw new Error("receipt failed"); },
  })).toThrow("receipt failed");
  expect(events).toEqual(process.platform === "win32" ? ["fsync:temp", "rename"] : ["fsync:temp", "rename", "fsync:directory"]);
  expect(native.readFileSync(target, "utf8")).toBe("committed");
});

test.skipIf(process.platform === "win32")("directory fsync failure still reports a successful publication", () => {
  failure = "directory"; publish();
  expect(events).toEqual(["fsync:temp", "rename", "fsync:directory"]);
  expect(native.readFileSync(target, "utf8")).toBe("replacement");
});

test.skipIf(process.platform === "win32")("a symlinked final entry is replaced without following its target", () => {
  const other = home.path("other.json"); native.writeFileSync(other, "untouched");
  native.unlinkSync(target); native.symlinkSync(other, target);
  publish();
  expect(native.lstatSync(target).isSymbolicLink()).toBe(false);
  expect(native.readFileSync(target, "utf8")).toBe("replacement");
  expect(native.readFileSync(other, "utf8")).toBe("untouched");
});

// Probe the test volume independently. A broken production stage() must never select fallback coverage.
function volumeClones(): boolean {
  const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
  const lib = dlopen("/usr/lib/libSystem.B.dylib", {
    fclonefileat: { args: ["i32", "i32", "cstring", "u32"], returns: "i32" },
  });
  const source = home.path("clone-source");
  const fd = native.openSync(source, "wx+", 0o600);
  try {
    native.unlinkSync(source);
    native.writeFileSync(fd, "probe");
    return lib.symbols.fclonefileat(fd, -2, Buffer.from(home.path("clone-check") + "\0"), 2) === 0;
  } finally {
    native.closeSync(fd);
    lib.close();
  }
}

test.skipIf(process.platform !== "darwin")("failed pre-unlink probes cannot occupy the fallback name", () => {
  const writer = createAtomicSnapshotWriter();
  try {
    for (const failure of ["once", "persist", "replaced"] as const) {
      failedStage = "";
      probeFailure = failure;
      const content = failure.repeat(160 * 1024);
      writer.write(target, content);
      probeFailure = null;
      expect(failedStage).not.toBe("");
      expect(native.readFileSync(target, "utf8")).toBe(content);
      expect(native.statSync(target).mode & 0o777).toBe(0o600);
      if (failure === "once") expect(native.existsSync(failedStage)).toBe(false);
      else if (failure === "persist") expect(native.statSync(failedStage).size).toBe(0);
      else expect(native.readFileSync(failedStage, "utf8")).toBe("unrelated");
    }
  } finally { probeFailure = null; writer.reset(); }
});

test.skipIf(process.platform !== "darwin")("a snapshot retries short writes and discards a partially patched staging file", () => {
  const writer = createAtomicSnapshotWriter();
  const base = "a".repeat(160 * 1024);
  const next = base.slice(0, -1) + "x";
  try {
    stagedBytes = 0;
    writer.write(target, base);
    expect(native.readFileSync(target, "utf8")).toBe(base);
    const staged = () => [...descriptors].some(([fd, path]) =>
      path.startsWith(target + ".ocx.") && native.fstatSync(fd).nlink === 0);
    // A non-cloning volume must still publish the full result.
    if (!volumeClones()) {
      writer.write(target, next);
      expect(native.readFileSync(target, "utf8")).toBe(next);
      return;
    }
    expect(staged()).toBe(true);
    expect(stagedBytes).toBe(base.length);
    stagedBytes = 0;
    writer.write(target, next);
    expect(stagedBytes).toBe(16 * 1024);
    expect(native.readFileSync(target, "utf8")).toBe(next);
    stagedBytes = 0;
    interruptStage = true;
    const replacement = "z".repeat(base.length);
    writer.write(target, replacement);
    expect(stagedBytes).toBe(4096);
    expect(staged()).toBe(false);
    expect(native.readFileSync(target, "utf8")).toBe(replacement);
    interruptStage = false;
    writer.write(target, next);
    expect(native.readFileSync(target, "utf8")).toBe(next);
    writer.reset();
    expect(staged()).toBe(false);
  } finally {
    interruptStage = false;
    writer.reset();
  }
});

test.skipIf(process.platform !== "darwin")("a transient clone failure backs off and retries from complete bytes", async () => {
  const { SnapshotClone } = await import("../../src/config/snapshot-clone");
  const stage = new SnapshotClone();
  const temp = home.path("snapshot.tmp");
  const base = "a".repeat(160 * 1024);
  const clock = spyOn(performance, "now").mockReturnValue(100);
  try {
    if (!volumeClones()) return;
    expect(stage.stage(target, temp, base)).toBe(true);
    // An occupied destination refuses the clone without touching the published bytes.
    expect(stage.stage(target, temp, "b".repeat(base.length))).toBe(false);
    expect(native.readFileSync(temp, "utf8")).toBe(base);
    native.unlinkSync(temp);
    expect(stage.stage(target, temp, base)).toBe(false);
    clock.mockReturnValue(61_000);
    const next = base.slice(0, -1) + "x";
    expect(stage.stage(target, temp, next)).toBe(true);
    expect(native.readFileSync(temp, "utf8")).toBe(next);
  } finally { clock.mockRestore(); stage.reset(); }
});

test.skipIf(process.platform !== "darwin")("the last rename guard rejects a changed clone even at equal size", () => {
  const writer = createAtomicSnapshotWriter();
  const content = "x".repeat(160 * 1024);
  try {
    writer.write(target, content);
    if (!volumeClones()) return;
    expect([...descriptors].some(([fd, path]) =>
      path.startsWith(target + ".ocx.") && native.fstatSync(fd).nlink === 0)).toBe(true);
    let tmp = "";
    let checks = 0;
    expect(() => writer.write(target, "y".repeat(content.length), {
      beforeRename: path => { tmp = path; },
      validateBeforeRename: () => {
        if (++checks === 2) {
          native.writeFileSync(tmp, "z".repeat(content.length));
          native.utimesSync(tmp, 1, 1);
        }
      },
    })).toThrow();
    expect(checks).toBe(2);
    expect(native.readFileSync(target, "utf8")).toBe(content);
    expect(native.existsSync(tmp)).toBe(false);
    writer.write(target, content + "end");
    expect(native.readFileSync(target, "utf8")).toBe(content + "end");
  } finally { writer.reset(); }
});

test.skipIf(process.platform !== "darwin")("large saves preserve the ordinary writer's symlink name budget", () => {
  const dest = home.path("q".repeat(220));
  native.writeFileSync(dest, "initial");
  native.unlinkSync(target);
  native.symlinkSync(dest, target);
  const writer = createAtomicSnapshotWriter();
  try {
    atomicWriteFile(target, "ordinary");
    expect(native.readFileSync(dest, "utf8")).toBe("ordinary");
    for (const value of ["a", "b"]) {
      const content = value.repeat(160 * 1024);
      writer.write(target, content);
      expect(native.lstatSync(target).isSymbolicLink()).toBe(true);
      expect(native.readFileSync(dest, "utf8")).toBe(content);
      expect(native.statSync(dest).mode & 0o777).toBe(0o600);
    }
  } finally { writer.reset(); }
});

test.skipIf(process.platform !== "darwin")("a first clone probe failure cleans only the descriptor's own temporary", () => {
  if (!volumeClones()) return;
  const writer = createAtomicSnapshotWriter();
  const content = "x".repeat(160 * 1024);
  try {
    for (const probe of ["path", "fd", "replaced"] as const) {
      failedClone = "";
      cloneProbe = probe;
      expect(() => writer.write(target, content)).toThrow();
      expect(cloneProbe).toBeNull();
      expect(native.readFileSync(target, "utf8")).toBe("previous");
      if (probe === "replaced") expect(native.readFileSync(failedClone, "utf8")).toBe("unrelated");
      else expect(native.existsSync(failedClone)).toBe(false);
    }
    writer.write(target, content);
    expect(native.readFileSync(target, "utf8")).toBe(content);
  } finally { cloneProbe = null; writer.reset(); }
});

test.skipIf(process.platform !== "darwin")("unverified clones signal residue independently of the save outcome", () => {
  if (!volumeClones()) return;
  const content = "x".repeat(160 * 1024);
  for (const denied of [true, false]) {
    const reports: unknown[][] = [];
    const writer = createAtomicSnapshotWriter((...args: unknown[]) => {
      reports.push(args);
      throw new Error("unavailable diagnostic sink");
    });
    target = home.path(denied ? "denied" : "unidentified");
    try {
      native.writeFileSync(target, "previous");
      writer.write(target, content);
      expect(reports).toHaveLength(0);
      if (denied) {
        verifyOpen = path => {
          failedClone = path;
          throw Object.assign(new Error("private details"), { code: "EACCES" });
        };
        writer.write(target, content + "next");
        expect(native.readFileSync(target, "utf8")).toBe(content + "next");
      } else {
        cloneProbe = "both";
        expect(() => writer.write(target, content + "next")).toThrow(/secret-bearing/);
        expect(cloneProbe).toBeNull();
        expect(native.readFileSync(target, "utf8")).toBe(content);
      }
      expect(reports).toEqual([[]]);
      expect(native.readFileSync(failedClone, "utf8")).toBe(content + "next");
      writer.reset();
      writer.write(target, content + "after reset");
      expect(reports).toHaveLength(1);
      expect(native.readFileSync(target, "utf8")).toBe(content + "after reset");
      if (denied) {
        target = home.path("second-denial");
        writer.write(target, content);
        expect(native.readFileSync(target, "utf8")).toBe(content);
        expect(reports).toHaveLength(1);
      }
    } finally { cloneProbe = null; verifyOpen = undefined; writer.reset(); }
  }
});

test.skipIf(process.platform !== "darwin")("one free descriptor suffices for consecutive large saves", () => {
  if (!volumeClones()) return;
  const writer = createAtomicSnapshotWriter();
  const stagingOpen = () => [...descriptors.values()].some(path => path.endsWith(".tmp.stage"));
  try {
    for (const code of ["EMFILE", "ENFILE"]) {
      let attempts = 0;
      verifyOpen = () => {
        attempts++;
        if (stagingOpen()) throw Object.assign(new Error("last slot in use"), { code });
      };
      const content = code.repeat(32 * 1024);
      writer.write(target, content);
      expect(attempts).toBe(2);
      expect(stagingOpen()).toBe(false);
      expect(native.readFileSync(target, "utf8")).toBe(content);
      expect(native.statSync(target).mode & 0o777).toBe(0o600);
      expect(native.readdirSync(home.root).filter(name => name.endsWith(".tmp"))).toEqual([]);
    }
  } finally { verifyOpen = undefined; writer.reset(); }
});

test.skipIf(process.platform !== "darwin")("unavailable verification uses a fresh private full write and bounds residue", () => {
  if (!volumeClones()) return;
  for (const code of ["EACCES", "EPERM", "EMFILE", "ENFILE"]) {
    const writer = createAtomicSnapshotWriter();
    target = home.path(code + ".json");
    let attempts = 0;
    let entry = "";
    verifyOpen = path => {
      attempts++;
      entry = path;
      throw Object.assign(new Error("verification unavailable"), { code });
    };
    try {
      const content = code.repeat(32 * 1024);
      for (const value of [content, "small", content + "next"]) {
        writer.write(target, value, {
          beforeRename: temp => { expect(temp).not.toBe(entry); },
        });
        expect(native.readFileSync(target, "utf8")).toBe(value);
        expect(native.statSync(target).mode & 0o777).toBe(0o600);
        expect(native.readFileSync(entry, "utf8")).toBe(content);
        expect(attempts).toBe(code === "EMFILE" || code === "ENFILE" ? 2 : 1);
      }
      writer.reset();
      stagedBytes = 0;
      writer.write(target, content + "after reset");
      const restarted = createAtomicSnapshotWriter();
      try { restarted.write(target, content + "after restart"); }
      finally { restarted.reset(); }
      expect(native.readFileSync(target, "utf8")).toBe(content + "after restart");
      expect(stagedBytes).toBe(0);
      expect(native.readFileSync(entry, "utf8")).toBe(content);
      expect(attempts).toBe(code === "EMFILE" || code === "ENFILE" ? 2 : 1);
      expect(native.readdirSync(home.root).filter(name => name.startsWith(code + ".json.ocx."))).toHaveLength(1);
    } finally { verifyOpen = undefined; writer.reset(); }
  }
});

test.skipIf(process.platform !== "darwin")("a failed full-write fallback keeps the prior revision and never replays hooks", () => {
  if (!volumeClones()) return;
  const writer = createAtomicSnapshotWriter();
  let calls = 0;
  let attempts = 0;
  const content = "x".repeat(160 * 1024);
  verifyOpen = () => { attempts++; throw Object.assign(new Error("denied"), { code: "EACCES" }); };
  try {
    expect(() => writer.write(target, content, {
      beforeRename: () => { calls++; throw new Error("cancel publication"); },
    })).toThrow("cancel publication");
    expect(calls).toBe(1);
    expect(native.readFileSync(target, "utf8")).toBe("previous");
    writer.write(target, content + "retry");
    expect(attempts).toBe(1);
    expect(native.readFileSync(target, "utf8")).toBe(content + "retry");
  } finally { verifyOpen = undefined; writer.reset(); }
});

test.skipIf(process.platform !== "darwin")("a substituted clone on open retry still aborts without a fallback", () => {
  if (!volumeClones()) return;
  const writer = createAtomicSnapshotWriter();
  const content = "x".repeat(160 * 1024);
  let attempts = 0;
  let entry = "";
  verifyOpen = path => {
    entry = path;
    if (++attempts === 1) throw Object.assign(new Error("last slot in use"), { code: "EMFILE" });
    native.renameSync(path, home.path("moved"));
    native.writeFileSync(path, "z".repeat(content.length), { mode: 0o600 });
  };
  try {
    expect(() => writer.write(target, content)).toThrow();
    expect(attempts).toBe(2);
    expect(native.readFileSync(target, "utf8")).toBe("previous");
    expect(native.readFileSync(entry, "utf8")).toBe("z".repeat(content.length));
  } finally { verifyOpen = undefined; writer.reset(); }
});

test.skipIf(process.platform !== "darwin")("a verification refusal cannot redirect the fallback through a changed link", () => {
  if (!volumeClones()) return;
  const writer = createAtomicSnapshotWriter();
  const link = home.path("quota-link");
  const other = home.path("other");
  native.writeFileSync(other, "unrelated");
  native.symlinkSync(target, link);
  verifyOpen = () => {
    native.unlinkSync(link);
    native.symlinkSync(other, link);
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  try {
    expect(() => writer.write(link, "x".repeat(160 * 1024))).toThrow();
    expect(native.readFileSync(target, "utf8")).toBe("previous");
    expect(native.readFileSync(link, "utf8")).toBe("unrelated");
  } finally { verifyOpen = undefined; writer.reset(); }
});

test.skipIf(process.platform !== "darwin")("persistent read denial falls back before staging any quota bytes", () => {
  if (!volumeClones()) return;
  denyStagingRead = true;
  verifyOpen = () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); };
  stagedBytes = 0;
  try {
    for (const value of ["a", "b"]) {
      const writer = createAtomicSnapshotWriter();
      const content = value.repeat(160 * 1024);
      try { writer.write(target, content); }
      finally { writer.reset(); }
      expect(native.readFileSync(target, "utf8")).toBe(content);
      expect(native.statSync(target).mode & 0o777).toBe(0o600);
      expect(native.readdirSync(home.root).filter(name => name.includes(".ocx."))).toEqual([]);
    }
    expect(stagedBytes).toBe(0);
  } finally { denyStagingRead = false; verifyOpen = undefined; }
});

test.skipIf(process.platform !== "darwin")("a possible sibling only vetoes cloning until a clean preflight", () => {
  if (!volumeClones()) return;
  const writer = createAtomicSnapshotWriter();
  const unrelated = home.path("unrelated");
  const sibling = target + ".ocx.123." + crypto.randomUUID() + ".tmp";
  const clock = spyOn(performance, "now").mockReturnValue(0);
  try {
    native.writeFileSync(unrelated, "keep");
    native.symlinkSync(unrelated, sibling);
    stagedBytes = 0;
    const content = "x".repeat(160 * 1024);
    writer.write(target, content);
    expect(native.lstatSync(sibling).isSymbolicLink()).toBe(true);
    expect(native.readFileSync(unrelated, "utf8")).toBe("keep");
    expect(native.readFileSync(target, "utf8")).toBe(content);
    native.unlinkSync(sibling);
    writer.write(target, content + "cooldown");
    expect(stagedBytes).toBe(0);
    clock.mockReturnValue(61_000);
    writer.write(target, content + "resumed");
    expect(stagedBytes).toBeGreaterThan(0);
    expect(native.readFileSync(target, "utf8")).toBe(content + "resumed");
  } finally { clock.mockRestore(); writer.reset(); }
});
