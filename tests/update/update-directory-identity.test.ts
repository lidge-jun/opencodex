/**
 * The Codex home ownership record names two directories by identity, and a state restore is refused
 * unless both are still the ones ocx-child recorded: a u64 volume and a 16-byte file id.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { inspectWindowsInstallationFiles } from "../../src/codex/windows-installation-files";
import { ownerRecordIdentities, readDirectoryIdentities, sameDirectoryIdentity, withoutVerbatimPrefix } from "../../src/update/directory-identity.mjs";
import { restoreState } from "../../src/update/state-restore.mjs";
import { createStateSnapshot } from "../../src/update/state-snapshot.mjs";
import { repoPath } from "../helpers/repo-root";

// A restore on Windows starts PowerShell and several ACL tools.
setDefaultTimeout(60_000);

type Identity = { volume: bigint; fileId: string };
const LINK = "lnk_0123456789abcdef", KEY = "child-link-key", OWNER = "owner-1";
const ID_A = "0102030405060708090a0b0c0d0e0f10", ID_B = "1112131415161718191a1b1c1d1e1f20";
const SYSTEM = "C:\\Windows\\System32";

let root: string, home: string, codexHome: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-directory-identity-")));
  home = join(root, "ocx"); codexHome = join(root, "codex");
  for (const dir of [join(home, "child"), codexHome]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "config.json"), "{}\n", { mode: 0o600 });
  writeFileSync(join(home, "child/link-key"), KEY + "\n", { mode: 0o600 });
  writeFileSync(join(home, "child/codex-home-owner-id"), OWNER + "\n", { mode: 0o600 });
  writeState("before");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const statePath = () => join(home, "child/state.json");
const writeState = (note: string) => writeFileSync(statePath(),
  JSON.stringify({ linkId: LINK, tokenFingerprint: createHash("sha256").update(KEY).digest("hex"), note }), { mode: 0o600 });
const bytesOf = (fileId: string) => JSON.stringify([...Buffer.from(fileId, "hex")]);
const identityJson = (volume: string, fileId: string) => '{ "volume": ' + volume + ', "fileId": ' + fileId + " }";

/** The record as serde writes it: numbers as plain digits, whatever JavaScript could hold. */
const ownerRecord = (opencodex: string, codex: string) => [
  "{", '  "schema": "ocx-child-codex-home-owner/2",', '  "ownerId": ' + JSON.stringify(OWNER) + ",",
  '  "opencodexHome": ' + JSON.stringify(home) + ",", '  "opencodexHomeIdentity": ' + opencodex + ",",
  '  "codexHome": ' + JSON.stringify(codexHome) + ",", '  "codexHomeIdentity": ' + codex + ",",
  '  "phase": "attached",', '  "linkId": ' + JSON.stringify(LINK), "}", "",
].join("\n");

/** Snapshot a home with this record, change the state as a new version would, then restore. */
function restoreWith(record: string, readIdentities?: (paths: string[]) => Identity[]) {
  writeFileSync(join(codexHome, ".ocx-child-owner.json"), record, { mode: 0o600 });
  const roots = { "codex-home": codexHome, "user-home": root };
  const snapshot = createStateSnapshot({ home, roots });
  writeState("after");
  return restoreState({ home, roots, snapshotDir: snapshot.path, deps: readIdentities ? { readDirectoryIdentities: readIdentities } : {} });
}
const note = () => JSON.parse(readFileSync(statePath(), "utf8")).note;

/** What GetFileInformationByHandleEx(FileIdInfo) fills in, as the PowerShell query prints it. */
const fileIdInfo = ({ volume, fileId }: Identity) => {
  const info = Buffer.alloc(24);
  info.writeBigUInt64LE(volume); info.write(fileId, 8, "hex");
  return info.toString("hex").toUpperCase().match(/../g)!.join("-");
};
type Probe = { status: number | null; stdout?: string; error?: Error };
const windowsReader = (answer: (paths: string[]) => Probe, calls: { file: string; args: string[]; options: any }[] = []) => (paths: string[]) =>
  readDirectoryIdentities(paths, {
    platform: "win32", systemDirectory: () => SYSTEM,
    spawnProbe: (file: string, args: string[], options: any) => { calls.push({ file, args, options }); return answer(paths); },
  }) as Identity[];

describe("recorded identities", () => {
  test.each([
    ["18446744073709551613", 18446744073709551613n, [18446744073709551612n, 18446744073709551615n, 18446744073709549568n]],
    // JSON.parse turns this one into 9007199254740992, which is another volume.
    ["9007199254740993", 9007199254740993n, [9007199254740992n, 9007199254740994n]],
  ])("volume %s matches itself and none of its neighbours", (text, volume, others) => {
    const observed = (codex: bigint) => () => [{ volume, fileId: ID_A }, { volume: codex, fileId: ID_B }];
    const record = ownerRecord(identityJson(text, bytesOf(ID_A)), identityJson(text, bytesOf(ID_B)));
    for (const other of others) {
      expect(() => restoreWith(record, observed(other))).toThrow(/does not match its ownership record/);
      expect(note()).toBe("after");
      writeState("before");
    }
    expect(restoreWith(record, observed(volume)).ok).toBe(true);
    expect(note()).toBe("before");
  });

  test("the upper 64 bits of a file id decide as well", () => {
    const upper = "0102030405060708" + "00000000000000ff";
    const record = ownerRecord(identityJson("7", bytesOf(upper)), identityJson("7", bytesOf(ID_B)));
    for (const other of ["0102030405060708" + "0000000000000000", "0102030405060708" + "00000000000000fe", "0102030405060708" + "01000000000000ff"]) {
      expect(() => restoreWith(record, () => [{ volume: 7n, fileId: other }, { volume: 7n, fileId: ID_B }])).toThrow(/does not match/);
      writeState("before");
    }
    expect(restoreWith(record, () => [{ volume: 7n, fileId: upper }, { volume: 7n, fileId: ID_B }]).ok).toBe(true);
  });

  test.each([
    ["a volume above u64", "18446744073709551616", bytesOf(ID_A)], ["a negative volume", "-1", bytesOf(ID_A)],
    ["a fraction", "7.0", bytesOf(ID_A)], ["an exponent", "7e0", bytesOf(ID_A)], ["a string volume", '"7"', bytesOf(ID_A)],
    ["a string that looks like a marked number", '"n7"', bytesOf(ID_A)], ["a null volume", "null", bytesOf(ID_A)],
    ["fifteen bytes", "7", JSON.stringify(Array(15).fill(1))], ["a byte above 255", "7", JSON.stringify([256, ...Array(15).fill(1)])],
    ["string bytes", "7", JSON.stringify(Array(16).fill("1"))], ["no byte list", "7", "null"],
  ])("%s is no identity", (_name, volume, fileId) => {
    const recorded = ownerRecordIdentities(Buffer.from(ownerRecord(identityJson(volume, fileId), identityJson("7", bytesOf(ID_B)))));
    expect(recorded).toEqual({ opencodexHome: null, codexHome: { volume: 7n, fileId: ID_B } });
    expect(sameDirectoryIdentity(recorded.opencodexHome, { volume: 7n, fileId: ID_A })).toBe(false);
    expect(() => restoreWith(ownerRecord(identityJson(volume, fileId), identityJson("7", bytesOf(ID_B))),
      () => [{ volume: 7n, fileId: ID_A }, { volume: 7n, fileId: ID_B }])).toThrow(/identity does not match its ownership record/);
  });

  test("digits and escapes inside strings are left alone", () => {
    const record = ownerRecord('{ "note": "volume\\": 9007199254740993, \\\\", "\\u0076olume": 9007199254740993, "fileId": ' + bytesOf(ID_A) + ' }', "null");
    expect(ownerRecordIdentities(Buffer.from(record))).toEqual({ opencodexHome: { volume: 9007199254740993n, fileId: ID_A }, codexHome: null });
  });

  test("a verbatim Windows path is compared by its ordinary spelling", () => {
    expect(withoutVerbatimPrefix("\\\\?\\C:\\Users\\me\\.codex")).toBe("C:\\Users\\me\\.codex");
    expect(withoutVerbatimPrefix("\\\\?\\UNC\\server\\share\\.codex")).toBe("\\\\server\\share\\.codex");
    expect(withoutVerbatimPrefix("/home/me/.codex")).toBe("/home/me/.codex");
  });
});

describe("the Windows FILE_ID_INFO query", () => {
  const first = { volume: 18446744073709551613n, fileId: ID_A }, second = { volume: 9007199254740993n, fileId: ID_B };
  const answer = (...identities: Identity[]) => () => ({ status: 0, stdout: identities.map(fileIdInfo).join("\r\n") + "\r\n" });
  const record = () => ownerRecord(identityJson("18446744073709551613", bytesOf(ID_A)), identityJson("9007199254740993", bytesOf(ID_B)));

  test("asks the trusted PowerShell once for both directories and accepts the recorded ones", () => {
    const calls: { file: string; args: string[]; options: any }[] = [];
    expect(restoreWith(record(), windowsReader(answer(first, second), calls)).ok).toBe(true);
    expect(note()).toBe("before");
    expect(calls).toHaveLength(1);
    const { file, args, options } = calls[0]!;
    expect(file).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(args.slice(0, -1)).toEqual(["-NoProfile", "-NoLogo", "-NonInteractive", "-Command"]);
    // FileIdInfo is information class 18 and fills 24 bytes.
    expect(args.at(-1)).toContain("GetFileInformationByHandleEx($handle,18,$id,24)");
    expect(options).toMatchObject({ timeout: 30_000, windowsHide: true });
    expect(Object.keys(options.env).map(name => name.toLowerCase())).not.toContain("psmodulepath");
  });

  test("passes paths through unchanged whatever characters they hold", () => {
    const calls: { file: string; args: string[]; options: any }[] = [];
    const paths = ["C:\\Users\\O'Brien $(x)\\.opencodex", "D:\\사용자\\.codex"];
    expect(windowsReader(answer(first, second), calls)(paths)).toEqual([first, second]);
    const sent = [...calls[0]!.args.at(-1)!.matchAll(/'([A-Za-z0-9+/]{8,}={0,2})'/g)].map(match => Buffer.from(match[1]!, "base64").toString("utf8"));
    expect(sent).toEqual(paths.map(path => "\\\\?\\" + path));
  });

  test.each([
    ["another volume", { ...first, volume: first.volume - 1n }, second],
    // The 32-bit serial and 64-bit index that stat reports for the same directory.
    ["the truncated answer of stat", { volume: first.volume & 0xffffffffn, fileId: ID_A.slice(0, 16) + "0".repeat(16) }, second],
    ["another Codex home", first, { ...second, fileId: ID_B.slice(0, 30) + "21" }],
    ["the two directories in the other order", second, first],
  ])("refuses %s and leaves the state alone", (_name, opencodex, codex) => {
    expect(() => restoreWith(record(), windowsReader(answer(opencodex, codex)))).toThrow(/does not match its ownership record/);
    expect(note()).toBe("after");
  });

  test.each([
    ["a failed query", { status: 1, stdout: "" }], ["a timeout", { status: null, error: new Error("ETIMEDOUT") }],
    ["no output", { status: 0, stdout: "" }], ["one answer for two directories", { status: 0, stdout: fileIdInfo(first) }],
    ["a third answer", { status: 0, stdout: [first, second, second].map(fileIdInfo).join("\n") }],
    ["a short answer", { status: 0, stdout: [fileIdInfo(first), fileIdInfo(second).slice(3)].join("\n") }],
    ["other text", { status: 0, stdout: "warning\n" + fileIdInfo(second) }],
    ["a file system without file ids", { status: 0, stdout: [{ volume: 1n, fileId: "0".repeat(32) }, second].map(fileIdInfo).join("\n") }],
    ["an invalid file id", { status: 0, stdout: [first, { volume: 1n, fileId: "f".repeat(32) }].map(fileIdInfo).join("\n") }],
  ] as [string, Probe][])("refuses after %s and leaves the state alone", (_name, result) => {
    expect(() => restoreWith(record(), windowsReader(() => result))).toThrow(/identity could not be read/);
    expect(note()).toBe("after");
  });
});

describe.skipIf(process.platform === "win32")("POSIX identities", () => {
  const recorded = (path: string) => {
    const { dev, ino } = statSync(path, { bigint: true }), fileId = Buffer.alloc(16);
    fileId.writeBigUInt64LE(BigInt.asUintN(64, ino));
    return { volume: BigInt.asUintN(64, dev), fileId: fileId.toString("hex") };
  };
  const json = ({ volume, fileId }: Identity) => identityJson(String(volume), bytesOf(fileId));

  test("device and inode of the real directories are accepted, and any difference is refused", () => {
    const ocx = recorded(home), codex = recorded(codexHome);
    for (const wrong of [{ ...codex, volume: codex.volume + 1n }, ocx, { ...codex, fileId: codex.fileId.slice(0, 30) + "01" }]) {
      expect(() => restoreWith(ownerRecord(json(ocx), json(wrong)))).toThrow(/does not match its ownership record/);
      expect(note()).toBe("after");
      writeState("before");
    }
    expect(restoreWith(ownerRecord(json(ocx), json(codex))).ok).toBe(true);
    expect(note()).toBe("before");
  });

  test("fields above 2^63 stay unsigned, and a file is not a directory", () => {
    const stat = (() => ({ dev: -2n, ino: -3n, isDirectory: () => true })) as unknown as typeof statSync;
    expect(readDirectoryIdentities(["/x"], { platform: "linux", stat })).toEqual([{ volume: 18446744073709551614n, fileId: "fdffffffffffffff" + "0".repeat(16) }]);
    expect(() => readDirectoryIdentities([join(home, "config.json")])).toThrow("expected a directory");
    expect(() => readDirectoryIdentities([join(home, "missing")])).toThrow();
  });
});

describe.skipIf(process.platform !== "win32")("on Windows itself", () => {
  /** The same structure read through FFI, without this module or PowerShell. */
  const native = async (...paths: string[]): Promise<Identity[]> => {
    const result = await inspectWindowsInstallationFiles(paths.map(path => ({ path, maxBytes: 0, metadataOnly: true, directory: true })));
    if (result.kind !== "observed") throw new Error("native observation refused: " + result.reason);
    return result.files.map(file => ({ volume: BigInt("0x" + file.identity.volumeSerial), fileId: file.identity.fileId }));
  };
  const json = ({ volume, fileId }: Identity) => identityJson(String(volume), bytesOf(fileId));

  test.skipIf(process.arch !== "x64")("Bun and plain Node read the FILE_ID_INFO of the real directories", async () => {
    const odd = join(root, "사용자 O'Brien $(x)");
    mkdirSync(odd);
    const paths = [home, codexHome, odd], expected = await native(...paths);
    expect(readDirectoryIdentities(paths)).toEqual(expected);
    const script = "import { readDirectoryIdentities } from " + JSON.stringify(pathToFileURL(repoPath("src/update/directory-identity.mjs")).href) + ";"
      + "if (process.versions.bun) process.exit(3);"
      + "console.log(JSON.stringify(readDirectoryIdentities(" + JSON.stringify(paths) + ").map(value => [String(value.volume), value.fileId])));";
    const run = spawnSync("node.exe", ["--input-type=module", "-e", script], { encoding: "utf8", windowsHide: true });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(expected.map(value => [String(value.volume), value.fileId]));
  });

  test.skipIf(process.arch !== "x64")("a restore accepts the recorded directories and refuses changed ones", async () => {
    const [ocx, codex] = await native(home, codexHome) as [Identity, Identity];
    for (const wrong of [{ ...codex, volume: codex.volume ^ 1n }, { ...codex, fileId: ocx.fileId }]) {
      expect(() => restoreWith(ownerRecord(json(ocx), json(wrong)))).toThrow(/does not match its ownership record/);
      expect(note()).toBe("after");
      writeState("before");
    }
    expect(restoreWith(ownerRecord(json(ocx), json(codex))).ok).toBe(true);
    expect(note()).toBe("before");
  });

  test("a file, a missing path and a junction have no directory identity", () => {
    const junction = join(root, "junction");
    symlinkSync(codexHome, junction, "junction");
    for (const path of [join(home, "config.json"), join(home, "missing"), junction]) expect(() => readDirectoryIdentities([path])).toThrow(/query failed/);
  });
});
