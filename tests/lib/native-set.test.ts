import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as nativeSet from "../../src/lib/native-set";
import {
  NATIVE_SET_MANIFEST_PATH, NativeIntegrityError, hostNativeTarget, parseNativeSetManifest, reportNativeSetAtStartup, runningNativeSet,
  verifyNativeSet, type NativeSetManifest, type NativeSetSource,
} from "../../src/lib/native-set";
import { OCX_CORE_ABI_VERSION, loadOcxCoreBridge } from "../../src/lib/ocx-wasm-bridge";
import { acquireServerBackgroundLifecycle } from "../../src/server/background-lifecycle";
import type { OcxConfig } from "../../src/types";
import { CORE_PATH, FIXTURE_BUILD, artifactFor, manifestFor, nativeSetFixture, putFile } from "../helpers/native-set-fixture";
import { repoRoot } from "../helpers/repo-root";
import { buildWasiTestModule } from "../helpers/wasi-test-module";

/** Two modules that load, speak the same ABI and have the same length. Only the answer tells them apart. */
const moduleOf = (build: string): Uint8Array => buildWasiTestModule({
  responseJson: JSON.stringify({ ok: true, abiVersion: OCX_CORE_ABI_VERSION, data: { build } }),
});
const THIS_BUILD = moduleOf("this");
const OTHER_BUILD = moduleOf("else");
const answeredBy = (bridge: { dispatchRawJson(raw: string): string }): unknown =>
  (JSON.parse(bridge.dispatchRawJson("{}")) as { data?: { build?: unknown } }).data?.build;

const coreSet = (bytes: Uint8Array = THIS_BUILD, source: Partial<NativeSetSource> = {}) =>
  nativeSetFixture({ manifest: manifestFor([artifactFor(THIS_BUILD)]), files: { [CORE_PATH]: bytes }, source });

let warn: ReturnType<typeof spyOn> | undefined;
const captureWarnings = (): string[] => {
  const lines: string[] = [];
  warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); });
  return lines;
};
afterEach(() => { warn?.mockRestore(); warn = undefined; });

function strictFailure(source: NativeSetSource): NativeIntegrityError {
  try { loadOcxCoreBridge({ nativeSet: source, requireWasm: true }); } catch (error) {
    expect(error).toBeInstanceOf(NativeIntegrityError);
    return error as NativeIntegrityError;
  }
  throw new Error("the module loaded");
}

describe("the core module is approved by digest and build", () => {
  test("the packaged module of this build loads without a configured path", () => {
    const bridge = loadOcxCoreBridge({ nativeSet: coreSet().source });
    expect(bridge.backend).toBe("wasm-wasi");
    expect(answeredBy(bridge)).toBe("this");
  });

  test("a working module from another build is refused although its ABI and size match", () => {
    expect(OTHER_BUILD.byteLength).toBe(THIS_BUILD.byteLength);
    const own = nativeSetFixture({ manifest: manifestFor([artifactFor(OTHER_BUILD)]), files: { [CORE_PATH]: OTHER_BUILD } });
    expect(answeredBy(loadOcxCoreBridge({ nativeSet: own.source, requireWasm: true }))).toBe("else");

    const lines = captureWarnings();
    const { root, source } = coreSet(OTHER_BUILD);
    const bridge = loadOcxCoreBridge({ nativeSet: source });
    expect(bridge.backend).toBe("ts-fallback");
    expect(bridge.fallbackReason).toBe("native_set_sha256_mismatch");
    expect(bridge.circuitPeek(undefined, undefined, 0).ok).toBe(true);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!.replace("[native-set] ", ""))).toEqual({
      event: "native_artifact_refused", code: "sha256_mismatch", id: "core-wasm", need: "required",
      expected: artifactFor(THIS_BUILD).sha256, actual: artifactFor(OTHER_BUILD).sha256, action: "typescript_fallback",
    });
    expect(lines[0]).not.toContain(root);
    expect(strictFailure(source).failure.code).toBe("sha256_mismatch");
  });

  test("bytes and paths from outside the package need this build's digest too", () => {
    captureWarnings();
    const { source } = coreSet();
    const elsewhere = nativeSetFixture({ manifest: null, files: { "ours.wasm": THIS_BUILD, "theirs.wasm": OTHER_BUILD } }).root;
    expect(loadOcxCoreBridge({ nativeSet: source, wasmBytes: OTHER_BUILD }).fallbackReason).toBe("native_set_sha256_mismatch");
    expect(loadOcxCoreBridge({ nativeSet: source, wasmPath: join(elsewhere, "theirs.wasm") }).fallbackReason).toBe("native_set_sha256_mismatch");
    expect(loadOcxCoreBridge({ nativeSet: source, wasmBytes: THIS_BUILD }).backend).toBe("wasm-wasi");
    expect(loadOcxCoreBridge({ nativeSet: source, wasmPath: join(elsewhere, "ours.wasm") }).backend).toBe("wasm-wasi");
    const unlisted = nativeSetFixture({ manifest: null }).source;
    expect(loadOcxCoreBridge({ nativeSet: unlisted, wasmBytes: THIS_BUILD }).fallbackReason).toBe("native_set_manifest_missing");
  });

  test("a manifest and module that match each other but belong to another build are refused", () => {
    captureWarnings();
    for (const [other, code] of [[{ version: "9.8.6" }, "version_mismatch"], [{ commit: "b".repeat(40) }, "commit_mismatch"]] as const) {
      const { source } = nativeSetFixture({ manifest: manifestFor([artifactFor(OTHER_BUILD)], other), files: { [CORE_PATH]: OTHER_BUILD } });
      expect(loadOcxCoreBridge({ nativeSet: source }).fallbackReason).toBe(`native_set_${code}`);
      expect(strictFailure(source).failure).toMatchObject({ code, id: null, need: "required" });
      expect(verifyNativeSet(source, "strict")).toMatchObject({ ok: false, failure: { code } });
    }
    // A source checkout does not know its commit. The version still has to match.
    const { source } = coreSet(THIS_BUILD, { build: { version: FIXTURE_BUILD.version, commit: null } });
    expect(loadOcxCoreBridge({ nativeSet: source }).backend).toBe("wasm-wasi");
  });

  test("a different ABI number is refused before the module is compiled", () => {
    const { source } = nativeSetFixture({
      manifest: manifestFor([artifactFor(THIS_BUILD, { abi: OCX_CORE_ABI_VERSION + 1 })]), files: { [CORE_PATH]: THIS_BUILD },
    });
    const failure = { code: "abi_mismatch", expected: OCX_CORE_ABI_VERSION, actual: OCX_CORE_ABI_VERSION + 1 };
    expect(strictFailure(source).failure).toMatchObject(failure);
    // The check at startup and before an update has to agree with the load.
    expect(verifyNativeSet(source, "strict")).toMatchObject({ ok: false, failure });
    expect(verifyNativeSet(source, "fallback")).toMatchObject({ ok: true, packaged: true, verified: [], failures: [failure] });
  });

  test("a missing and a truncated module are refused", () => {
    captureWarnings();
    const unlisted = nativeSetFixture({ manifest: manifestFor([artifactFor(THIS_BUILD, { id: "other" })]), files: { [CORE_PATH]: THIS_BUILD } });
    expect(strictFailure(unlisted.source).failure.code).toBe("entry_missing");
    const { root, source } = coreSet();
    const file = join(root, ...CORE_PATH.split("/"));
    truncateSync(file, THIS_BUILD.byteLength - 1);
    expect(loadOcxCoreBridge({ nativeSet: source }).fallbackReason).toBe("native_set_size_mismatch");
    expect(strictFailure(source).failure).toMatchObject({ code: "size_mismatch", expected: THIS_BUILD.byteLength, actual: THIS_BUILD.byteLength - 1 });
    rmSync(file);
    expect(loadOcxCoreBridge({ nativeSet: source }).fallbackReason).toBe("native_set_artifact_missing");
    expect(strictFailure(source).failure.code).toBe("artifact_missing");
  });

  test("the module file is read once and the checked buffer is what runs", () => {
    for (const configured of [false, true]) {
      const { root, source } = coreSet();
      const file = join(root, ...CORE_PATH.split("/"));
      const reads: string[] = [];
      const bridge = loadOcxCoreBridge({
        requireWasm: true,
        ...(configured ? { wasmPath: file } : {}),
        nativeSet: {
          ...source,
          readFile: path => {
            const bytes = new Uint8Array(readFileSync(path));
            reads.push(path);
            // Another build replaces the file right after the read. A second read would run it.
            if (path === file) writeFileSync(file, OTHER_BUILD);
            return bytes;
          },
        },
      });
      expect(reads.filter(path => path === file)).toHaveLength(1);
      expect(new Uint8Array(readFileSync(file))).toEqual(OTHER_BUILD);
      expect(answeredBy(bridge)).toBe("this");
      // The replacement works as a module, so only the digest keeps it out of the next load.
      expect(strictFailure(source).failure.code).toBe("sha256_mismatch");
    }
  });
});

describe("the native set at startup", () => {
  const program = new TextEncoder().encode("program for one target");
  const acp = artifactFor(program, { id: "ocx-acp", path: "native/bin/ocx-acp", target: "linux-x64", need: "optional" });
  const both = (source: Partial<NativeSetSource> = {}, manifest = manifestFor([artifactFor(THIS_BUILD), acp])) =>
    nativeSetFixture({ manifest, files: { [CORE_PATH]: THIS_BUILD, [acp.path]: program }, source });

  test("an optional program for another CPU or operating system is disabled on its own", () => {
    expect(verifyNativeSet(both().source, "strict")).toEqual({ ok: true, packaged: true, verified: ["core-wasm", "ocx-acp"], failures: [] });
    for (const target of ["linux-arm64", "darwin-x64"]) {
      const { source } = both({ target });
      const failure = { code: "target_mismatch", id: "ocx-acp", need: "optional", expected: target, actual: "linux-x64" } as const;
      expect(verifyNativeSet(source, "strict")).toEqual({ ok: true, packaged: true, verified: ["core-wasm"], failures: [failure] });
      expect(loadOcxCoreBridge({ nativeSet: source }).backend).toBe("wasm-wasi");
      const lines: string[] = [];
      reportNativeSetAtStartup(source, line => lines.push(line));
      expect(lines.map(line => JSON.parse(line.replace("[native-set] ", "")).action)).toEqual(["capability_disabled"]);
    }
  });

  test("a required program for another target fails the set in strict mode only", () => {
    const { source } = both({ target: "linux-arm64" }, manifestFor([artifactFor(THIS_BUILD), { ...acp, need: "required" }]));
    expect(verifyNativeSet(source, "strict")).toMatchObject({ ok: false, failure: { code: "target_mismatch", id: "ocx-acp", need: "required" } });
    expect(verifyNativeSet(source, "fallback")).toMatchObject({ ok: true, verified: ["core-wasm"] });
  });

  test("a damaged optional program leaves the core module in use", () => {
    const { root, source } = both();
    putFile(root, acp.path, new TextEncoder().encode("PROGRAM for one target"));
    expect(verifyNativeSet(source, "strict")).toMatchObject({ ok: true, verified: ["core-wasm"], failures: [{ code: "sha256_mismatch", id: "ocx-acp" }] });
    rmSync(join(root, ...acp.path.split("/")));
    expect(verifyNativeSet(source, "strict")).toMatchObject({ ok: true, verified: ["core-wasm"], failures: [{ code: "artifact_missing", id: "ocx-acp" }] });
  });

  test("the host picks its own file when an artifact ships for several targets, whatever its name", () => {
    const arm = new TextEncoder().encode("the arm64 program");
    const host = (target: string, bytes: Uint8Array) => artifactFor(bytes, { id: "ocx-host", path: `native/bin/ocx-host-${target}`, target });
    const entries = [host("linux-x64", program), host("linux-arm64", arm)];
    const { source } = nativeSetFixture({
      manifest: manifestFor([artifactFor(THIS_BUILD), ...entries]),
      files: { [CORE_PATH]: THIS_BUILD, [entries[1]!.path]: arm }, source: { target: "linux-arm64" },
    });
    expect(verifyNativeSet(source, "strict")).toEqual({ ok: true, packaged: true, verified: ["core-wasm", "ocx-host"], failures: [] });
    expect(hostNativeTarget("win32", "x64")).toBe("windows-x64");
  });

  test("a manifest cannot pass by leaving the core module out or calling it optional", () => {
    for (const artifacts of [[acp], [artifactFor(THIS_BUILD, { need: "optional" }), acp]]) {
      const { source } = both({}, manifestFor(artifacts));
      expect(verifyNativeSet(source, "strict")).toMatchObject({ ok: false, failure: { code: "entry_missing", id: "core-wasm", need: "required" } });
      expect(verifyNativeSet(source, "fallback")).toMatchObject({ ok: true, verified: ["ocx-acp"], failures: [{ code: "entry_missing", id: "core-wasm" }] });
      expect(strictFailure(source).failure.code).toBe("entry_missing");
      expect(() => loadOcxCoreBridge({ nativeSet: source, wasmBytes: THIS_BUILD, requireWasm: true })).toThrow("native_set_entry_missing");
    }
  });

  test.skipIf(process.platform === "win32")("a file installed as a link is accepted by its digest alone", () => {
    const cache = nativeSetFixture({ manifest: null, files: { "ours.wasm": THIS_BUILD, "theirs.wasm": OTHER_BUILD } }).root;
    for (const [name, code] of [["ours.wasm", null], ["theirs.wasm", "sha256_mismatch"]] as const) {
      const { root, source } = coreSet();
      const file = join(root, ...CORE_PATH.split("/"));
      rmSync(file);
      symlinkSync(join(cache, name), file);
      const report = verifyNativeSet(source, "strict");
      if (code === null) expect(report).toMatchObject({ ok: true, verified: ["core-wasm"] });
      else expect(report).toMatchObject({ ok: false, failure: { code } });
    }
  });

  test("a source checkout is silent, and a released package without its manifest is not", () => {
    const { source } = nativeSetFixture({ manifest: null });
    const lines: string[] = [];
    expect(reportNativeSetAtStartup(source, line => lines.push(line))).toEqual({ ok: true, packaged: false, verified: [], failures: [] });
    expect(lines).toEqual([]);
    const released = { ...source, build: FIXTURE_BUILD };
    expect(reportNativeSetAtStartup(released, line => lines.push(line))).toMatchObject({ ok: true, failures: [{ code: "manifest_missing" }] });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"action":"native_set_disabled"');
    expect(verifyNativeSet(source, "strict")).toMatchObject({ ok: false, failure: { code: "manifest_missing" } });
  });

  test("a standalone binary has no native set and opens no file to look for one", () => {
    expect(runningNativeSet(false).root).toBe(repoRoot());
    const reads: string[] = [];
    const source = { ...runningNativeSet(true), readFile: (path: string) => { reads.push(path); return THIS_BUILD; } };
    expect(source.root).toBeNull();
    expect(reportNativeSetAtStartup(source, () => {})).toEqual({ ok: true, packaged: false, verified: [], failures: [] });
    expect(loadOcxCoreBridge({ nativeSet: source }).fallbackReason).toBe("wasm_path_not_configured");
    expect(verifyNativeSet(source, "strict")).toMatchObject({ ok: false, failure: { code: "manifest_missing" } });
    expect(reads).toEqual([]);
  });

  test("starting a server's background work checks the set", async () => {
    const report = spyOn(nativeSet, "reportNativeSetAtStartup").mockImplementation(() => ({ ok: true, packaged: false, verified: [], failures: [] }));
    try {
      const lease = acquireServerBackgroundLifecycle(() => {}, { port: 0, providers: {} } as unknown as OcxConfig);
      await lease.release();
      expect(report).toHaveBeenCalledTimes(1);
    } finally { report.mockRestore(); }
  });
});

describe("the native set manifest", () => {
  const core = artifactFor(THIS_BUILD);
  const tool = artifactFor(OTHER_BUILD, { id: "tool", path: "native/bin/tool", target: "linux-x64", need: "optional" });
  const accepts = (manifest: unknown): boolean => parseNativeSetManifest(JSON.stringify(manifest)) !== null;

  test("fields that this release does not know are ignored", () => {
    const manifest: NativeSetManifest = manifestFor([core, tool, { ...tool, path: "native/bin/tool-arm64", target: "linux-arm64" }]);
    expect(parseNativeSetManifest(JSON.stringify({ ...manifest, note: 1, artifacts: manifest.artifacts.map(item => ({ ...item, note: 1 })) }))).toEqual(manifest);
  });

  test("incomplete, ambiguous and escaping manifests are refused", () => {
    expect(accepts(manifestFor([core]))).toBe(true);
    const bad: Array<[string, unknown]> = [
      ["schema", { ...manifestFor([core]), schemaVersion: 2 }],
      ["version", manifestFor([core], { version: "next" })],
      ["commit", manifestFor([core], { commit: "abc" })],
      ["no artifacts", manifestFor([])],
      ["same path", manifestFor([core, { ...tool, path: "native/OCX_core.wasm" }])],
      ["same id without targets", manifestFor([core, { ...core, path: "native/second.wasm" }])],
      ["same id and target", manifestFor([tool, { ...tool, path: "native/bin/tool2" }])],
      ["same id, one without target", manifestFor([tool, { ...tool, path: "native/bin/tool2", target: undefined }])],
      ["same id, two needs", manifestFor([tool, { ...tool, path: "native/bin/tool2", target: "linux-arm64", need: "required" }])],
      ...["../ocx_core.wasm", "native/../../x", "/native/x", "native", "native/", "native\\x", "native/a:b", "src/x", NATIVE_SET_MANIFEST_PATH]
        .map((path): [string, unknown] => [path, manifestFor([{ ...core, path }])]),
      ...([{ sha256: core.sha256.toUpperCase() }, { sha256: "" }, { size: 0 }, { size: 1.5 }, { size: 65 * 1024 * 1024 }, { abi: 0 }, { id: "" }, { target: "linux" }, { need: "later" }] as Array<Record<string, unknown>>)
        .map((change): [string, unknown] => [JSON.stringify(change), { ...manifestFor([]), artifacts: [{ ...core, ...change }] }]),
    ];
    for (const [name, manifest] of bad) expect(accepts(manifest), name).toBe(false);
    for (const text of ["", "null", "[]", "{"]) {
      const { source } = nativeSetFixture({ manifest: text });
      expect(verifyNativeSet(source, "strict"), text).toMatchObject({ ok: false, failure: { code: "manifest_invalid" } });
    }
  });
});
