/** Regression tests for Issue #10175 Gaps 1 & 2 in src/usage/ledger-outgoing.ts. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const real = { ...nodeFs };

let onWrite: ((fd: number, data: string | Uint8Array, offset?: number, length?: number, position?: number | null) => number | undefined) | null = null;
let onFstat: ((fd: number) => void) | null = null;
let onTruncate: ((fd: number, len?: number) => void) | null = null;
let moveRows: typeof import("../../src/usage/ledger-outgoing").moveRows;

beforeAll(async () => {
  const wrapped = {
    ...real,
    writeSync(fd: number, data: string | Uint8Array, offset?: number, length?: number, position?: number | null): number {
      const handled = onWrite?.(fd, data, offset, length, position);
      if (handled !== undefined) return handled;
      return real.writeSync(fd, data as never, offset as never, length as never, position as never);
    },
    fstatSync(fd: number, options?: nodeFs.StatSyncOptions): nodeFs.Stats | nodeFs.BigIntStats {
      onFstat?.(fd);
      return real.fstatSync(fd, options as never);
    },
    ftruncateSync(fd: number, len?: number): void {
      onTruncate?.(fd, len);
      return real.ftruncateSync(fd, len);
    },
  };
  mock.module("node:fs", () => ({ ...wrapped, default: wrapped }));
  ({ moveRows } = await import("../../src/usage/ledger-outgoing"));
});

afterAll(() => {
  onWrite = null;
  onFstat = null;
  onTruncate = null;
  mock.module("node:fs", () => ({ ...real, default: real }));
});

let home = "";
let ledger = "";
let oldFile = "";

beforeEach(() => {
  home = real.mkdtempSync(join(tmpdir(), "ocx-ledger-outgoing-gaps-"));
  ledger = join(home, "usage.jsonl");
  oldFile = join(home, "old.retired");
});

afterEach(() => {
  onWrite = null;
  onFstat = null;
  onTruncate = null;
  removeTreeWithRetry(home);
});

const row = (id: string, note = "payload"): string => JSON.stringify({ requestId: id, note });
const bytesOf = (data: string | Uint8Array, offset = 0, length?: number): Buffer =>
  typeof data === "string"
    ? Buffer.from(data)
    : Buffer.from(data.subarray(offset, length === undefined ? undefined : offset + length));

const parsedIds = (): string[] =>
  real.readFileSync(ledger, "utf8")
    .split("\n")
    .filter(line => line.trim() !== "")
    .flatMap(line => {
      try {
        const parsed = JSON.parse(line) as { requestId?: unknown };
        return typeof parsed.requestId === "string" ? [parsed.requestId] : [];
      } catch {
        return [];
      }
    });

describe("issue #10175 gap 1: never blindly append a bare line feed on top of another writer's row", () => {
  test("in-flight short write missing trailing LF does not split a newly started foreign row and rescues the late row on retry", () => {
    const late1 = row("late-1");
    const late2 = row("late-2");
    const foreign = row("foreign-new");
    const oldText = `${late1}\n${late2}\n`;
    real.writeFileSync(oldFile, oldText);
    real.writeFileSync(ledger, '{"requestId":"cut');

    let writeCalls = 0;
    onWrite = (fd, data, offset, length, position) => {
      writeCalls += 1;
      const buf = bytesOf(data, offset, length);
      if (writeCalls === 1) {
        // Store everything except the final LF, then another writer finishes the line and starts a fresh row.
        const partial = buf.length - 1;
        real.writeSync(fd, buf, 0, partial, position ?? null);
        real.appendFileSync(ledger, 'off"}\n' + foreign.slice(0, 12));
        return partial;
      }
      return undefined;
    };

    const fd = real.openSync(oldFile, "r");
    try {
      expect(() => moveRows(fd, 0, oldText.length, ledger, 0, false)).toThrow();
      onWrite = null;
      // The fresh foreign row must NOT have had a bare LF injected into it.
      expect(real.readFileSync(ledger, "utf8").endsWith("\n" + foreign.slice(0, 12))).toBe(true);
      real.appendFileSync(ledger, foreign.slice(12) + "\n");
      // Retry resumes from offset 0: late-1 arrived, late-2 was glued and is written cleanly once.
      moveRows(fd, 0, oldText.length, ledger, 0, true);
      expect(parsedIds()).toEqual(["late-1", "foreign-new", "late-2"]);
    } finally {
      real.closeSync(fd);
    }
  });

  test("resumed move behind an unterminated late row does not split a foreign row started before the trailing LF", () => {
    const late = row("late-resumed");
    const foreign = row("foreign-resumed");
    const oldText = `${late}\n`;
    real.writeFileSync(oldFile, oldText);
    // Earlier crashed try wrote the whole late row without its trailing LF.
    real.writeFileSync(ledger, `\n${late}`);

    let fstatCalls = 0;
    onFstat = () => {
      fstatCalls += 1;
      // After moveRows' initial fstatSync + endOfEarlierTry, before appendRows checks EOF for LF.
      if (fstatCalls === 2) {
        real.appendFileSync(ledger, `glued\n${foreign.slice(0, 10)}`);
      }
    };

    const fd = real.openSync(oldFile, "r");
    try {
      expect(() => moveRows(fd, 0, oldText.length, ledger, 0, true)).toThrow();
      onFstat = null;
      expect(real.readFileSync(ledger, "utf8").endsWith("\n" + foreign.slice(0, 10))).toBe(true);
      real.appendFileSync(ledger, foreign.slice(10) + "\n");
      moveRows(fd, 0, oldText.length, ledger, 0, true);
      expect(parsedIds()).toEqual(["foreign-resumed", "late-resumed"]);
    } finally {
      real.closeSync(fd);
    }
  });

  test("when another writer closes the open late row with LF and starts a foreign row, retry neither splits nor duplicates", () => {
    const late = row("late-closed");
    const foreign = row("foreign-after-lf");
    const oldText = `${late}\n`;
    real.writeFileSync(oldFile, oldText);
    real.writeFileSync(ledger, `\n${late}`);

    let fstatCalls = 0;
    onFstat = () => {
      fstatCalls += 1;
      if (fstatCalls === 2) {
        real.appendFileSync(ledger, `\n${foreign.slice(0, 14)}`);
      }
    };

    const fd = real.openSync(oldFile, "r");
    try {
      expect(() => moveRows(fd, 0, oldText.length, ledger, 0, true)).toThrow();
      onFstat = null;
      expect(real.readFileSync(ledger, "utf8").endsWith("\n" + foreign.slice(0, 14))).toBe(true);
      real.appendFileSync(ledger, foreign.slice(14) + "\n");
      moveRows(fd, 0, oldText.length, ledger, 0, true);
      expect(parsedIds()).toEqual(["late-closed", "foreign-after-lf"]);
    } finally {
      real.closeSync(fd);
    }
  });

  test("if another writer glues text right between the EOF check and the trailing LF write, retry rescues the late row", () => {
    const late = row("late-race");
    const foreign = row("foreign-race");
    const oldText = `${late}\n`;
    real.writeFileSync(oldFile, oldText);
    real.writeFileSync(ledger, `\n${late}`);

    let injected = false;
    onWrite = (fd, data, offset, length, position) => {
      const buf = bytesOf(data, offset, length);
      if (!injected && buf.length === 1 && buf[0] === 0x0a) {
        injected = true;
        // Glues onto `late` in the microsecond before writeSync("\n") lands.
        real.appendFileSync(ledger, `${foreign}\n`);
        return real.writeSync(fd, buf, 0, 1, position ?? null);
      }
      return undefined;
    };

    const fd = real.openSync(oldFile, "r");
    try {
      expect(() => moveRows(fd, 0, oldText.length, ledger, 0, true)).toThrow();
      onWrite = null;
      moveRows(fd, 0, oldText.length, ledger, 0, true);
      expect(parsedIds()).toEqual(["late-race"]);
    } finally {
      real.closeSync(fd);
    }
  });
});

describe("issue #10175 gap 2: never truncate another writer's shared prefix after a throwing write", () => {
  test("partial write storing LF + error does not truncate a foreign row starting with the same JSON prefix", () => {
    const late = row("r0009", "late-body");
    const foreign = row("r0012", "foreign-body");
    const sharedPrefix = '{"requestId":"r00';
    const oldText = `${late}\n`;
    real.writeFileSync(oldFile, oldText);
    real.writeFileSync(ledger, "");

    let truncated = false;
    onTruncate = () => { truncated = true; };

    let writeCalls = 0;
    onWrite = (fd, data, offset, length, position) => {
      writeCalls += 1;
      const buf = bytesOf(data, offset, length);
      if (writeCalls === 1) {
        // Store only the leading LF, then throw ENOSPC while another program writes the shared JSON prefix.
        real.writeSync(fd, buf, 0, 1, position ?? null);
        real.appendFileSync(ledger, sharedPrefix);
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
      // Disk still has no room for the repair LF.
      return 0;
    };

    const fd = real.openSync(oldFile, "r");
    try {
      expect(() => moveRows(fd, 0, oldText.length, ledger, 0, false)).toThrow("no space left on device");
      expect(truncated).toBe(false);
      expect(real.readFileSync(ledger, "utf8")).toBe(`\n${sharedPrefix}`);

      onWrite = null;
      onTruncate = null;
      real.appendFileSync(ledger, foreign.slice(sharedPrefix.length) + "\n");
      moveRows(fd, 0, oldText.length, ledger, 0, true);
      expect(parsedIds()).toEqual(["r0012", "r0009"]);
    } finally {
      real.closeSync(fd);
    }
  });

  test("partial write storing one whole row + LF + error does not truncate a foreign prefix after it", () => {
    const late1 = row("r0010", "first");
    const late2 = row("r0011", "second");
    const foreign = row("r0019", "other");
    const sharedPrefix = '{"requestId":"r001';
    const oldText = `${late1}\n${late2}\n`;
    real.writeFileSync(oldFile, oldText);
    real.writeFileSync(ledger, "");

    let truncated = false;
    onTruncate = () => { truncated = true; };

    let writeCalls = 0;
    onWrite = (fd, data, offset, length, position) => {
      writeCalls += 1;
      const buf = bytesOf(data, offset, length);
      if (writeCalls === 1) {
        const stored = 1 + late1.length + 1;
        real.writeSync(fd, buf, 0, stored, position ?? null);
        real.appendFileSync(ledger, sharedPrefix);
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    };

    const fd = real.openSync(oldFile, "r");
    try {
      expect(() => moveRows(fd, 0, oldText.length, ledger, 0, false)).toThrow("no space left on device");
      expect(truncated).toBe(false);
      expect(real.readFileSync(ledger, "utf8")).toBe(`\n${late1}\n${sharedPrefix}`);

      onWrite = null;
      onTruncate = null;
      real.appendFileSync(ledger, foreign.slice(sharedPrefix.length) + "\n");
      moveRows(fd, 0, oldText.length, ledger, 0, true);
      expect(parsedIds()).toEqual(["r0010", "r0019", "r0011"]);
    } finally {
      real.closeSync(fd);
    }
  });
});
