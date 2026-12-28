import { expect, test } from "bun:test";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { atomicWriteFileAsync, type AtomicWriteAsyncIO } from "../../src/config/atomic-write";
import { createTempHome } from "../helpers/temp-home";

test("an async write refused right before its rename leaves the target and removes its temp", async () => {
  const home = createTempHome("ocx-async-validate-");
  try {
    const path = home.path("store.json");
    writeFileSync(path, "old");
    const refusal = new Error("written by a newer build");
    const seen: string[] = [];
    await expect(atomicWriteFileAsync(path, "mine", undefined, {
      // Another build publishes its file after the temporary one is complete.
      afterTempWrite: temp => { expect(readFileSync(temp, "utf8")).toBe("mine"); writeFileSync(path, "newer"); },
      validateBeforeRename: target => { seen.push(readFileSync(target, "utf8")); throw refusal; },
    })).rejects.toBe(refusal);
    expect(seen).toEqual(["newer"]);
    expect(readFileSync(path, "utf8")).toBe("newer");
    expect(readdirSync(home.root)).toEqual(["store.json"]);
    await atomicWriteFileAsync(path, "mine", undefined, { validateBeforeRename: () => {} });
    expect(readFileSync(path, "utf8")).toBe("mine");
  } finally { home.remove(); }
});

test("an async write through its own file operations is validated before the rename too", async () => {
  const home = createTempHome("ocx-async-validate-io-");
  try {
    const calls: string[] = [];
    const io: AtomicWriteAsyncIO = {
      write: (_path, content) => { calls.push(content === "" ? "scrub" : "write"); },
      harden: () => { calls.push("harden"); },
      rename: () => { calls.push("rename"); },
      truncate: () => { calls.push("truncate"); },
      unlink: () => { calls.push("unlink"); },
    };
    await expect(atomicWriteFileAsync(home.path("store.json"), "mine", io, { validateBeforeRename: () => { throw new Error("refused"); } })).rejects.toThrow("refused");
    expect(calls).toEqual(["write", "harden", "truncate", "unlink"]);
  } finally { home.remove(); }
});
