import { afterEach, describe, expect, test } from "bun:test";

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readBoundedToken } from "../../docker/bootstrap-token";
import { verifyCompatibilitySnapshot } from "../../docker/verify-compatibility";
import type { CompatibilityVersionManifest } from "../../scripts/generate-compatibility-version";
import type { SerializedCatalog } from "../../src/server/catalog-download";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

function input(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe("container token bootstrap", () => {
  test("accepts one trimmed token split across input chunks", async () => {
    await expect(readBoundedToken(input("  compose-", "token\n"))).resolves.toBe("compose-token");
  });

  test("accepts a maximum-size token followed by a shell newline", async () => {
    const token = "x".repeat(4096);
    await expect(readBoundedToken(input(token, "\n"))).resolves.toBe(token);
  });

  test("rejects empty, multiline, and oversized input", async () => {
    await expect(readBoundedToken(input(" \n"))).rejects.toThrow("token input is empty");
    await expect(readBoundedToken(input("first\nsecond\n"))).rejects.toThrow("exactly one line");
    await expect(readBoundedToken(input("first\n\n"))).rejects.toThrow("exactly one line");
    await expect(readBoundedToken(input("\nfirst\n"))).rejects.toThrow("exactly one line");
    await expect(readBoundedToken(input("x".repeat(4097), "\n"))).rejects.toThrow("exceeds 4096 bytes");
  });
});

describe("container deployment contract", () => {
  test("persists separate OCX and Codex homes under the read-only root", () => {
    const compose = Bun.YAML.parse(readFileSync(repoPath("compose.yaml"), "utf8")) as {
      services: { hub: {
        environment: Record<string, string>; volumes: string[]; read_only: boolean;
        security_opt: string[]; cap_drop: string[];
      } };
      volumes: Record<string, unknown>;
    };
    const hub = compose.services.hub;
    expect(hub.environment?.CODEX_HOME).toBe("/home/bun/.codex");
    expect(hub.read_only).toBe(true);
    expect(hub.volumes).toContain("ocx-state:/home/bun/.opencodex");
    expect(hub.volumes).toContain("codex-state:/home/bun/.codex");
    expect(Object.hasOwn(compose.volumes, "ocx-state")).toBe(true);
    expect(Object.hasOwn(compose.volumes, "codex-state")).toBe(true);
    expect(hub.security_opt).toContain("no-new-privileges:true");
    expect(hub.cap_drop).toContain("ALL");

    const runtime = readFileSync(repoPath("Dockerfile"), "utf8").split(" AS runtime")[1]!;
    expect(runtime).toContain("OPENCODEX_HOME=/home/bun/.opencodex");
    expect(runtime).toContain("CODEX_HOME=/home/bun/.codex");
    expect(runtime).toContain("OCX_SERVICE=1");
    expect(runtime).toContain("install -d -m 0700 -o bun -g bun /home/bun/.opencodex /home/bun/.codex");
    expect(runtime).toContain('VOLUME ["/home/bun/.opencodex", "/home/bun/.codex"]');
    expect(runtime).toContain("USER bun");
  });

  test("publishes only the data port with loopback and explicit bind overrides", () => {
    const compose = Bun.YAML.parse(readFileSync(repoPath("compose.yaml"), "utf8")) as {
      services: { hub: { ports: string[] } };
    };
    expect(compose.services.hub.ports).toEqual([
      "${OPENCODEX_BIND_ADDRESS:-127.0.0.1}:${OPENCODEX_PORT:-10100}:10100",
    ]);
  });

  test("builds the manifest in a build-only stage and keeps Git out of every image layer", () => {
    const ignored = readFileSync(repoPath(".dockerignore"), "utf8").split(/\r?\n/);
    expect(ignored[0]).toBe("**");
    // The host-prepared manifest stays a supported input, so this exception must not go away.
    expect(ignored).toContain("!src/generated/compatibility-version.json");
    expect(ignored).not.toContain("src/generated/compatibility-version.json");
    // Exactly the two files `git ls-files` reads. A broader exception would put 1.3 GB of
    // objects in every local build context, which is why this asserts the block verbatim.
    expect(ignored.slice(ignored.indexOf("!.git/"), ignored.indexOf("!.git/") + 4)).toEqual([
      "!.git/", ".git/**", "!.git/index", "!.git/HEAD",
    ]);
    for (const wider of ["!.git", "!.git/**", "!.git/objects/**", "!.git/refs/**"]) {
      expect(ignored).not.toContain(wider);
    }
    expect(ignored.slice(ignored.indexOf("!scripts/"), ignored.indexOf("!scripts/") + 3)).toEqual([
      "!scripts/", "scripts/**", "!scripts/model-metadata.source.json",
    ]);
    expect(ignored).not.toContain("!scripts/**");

    const dockerfile = readFileSync(repoPath("Dockerfile"), "utf8");
    const manifestStage = dockerfile.split(" AS build")[0]!;
    const runtime = dockerfile.split(" AS runtime")[1]!;
    // The context is still inspected through a read-only bind mount before any COPY can
    // dereference a source symlink, and still before the build stage copies src.
    expect(dockerfile).toContain("RUN --mount=type=bind,target=/build-context");
    expect(dockerfile.indexOf("RUN --mount=type=bind")).toBeLessThan(dockerfile.indexOf("COPY --chown=bun:bun src ./src"));
    // Both inputs, and no third one: a missing manifest must fail the build rather than
    // fall through to a placeholder.
    expect(manifestStage).toContain("bun /tmp/generate-compatibility-version.ts /build-context");
    expect(manifestStage).toContain("bun /tmp/verify-compatibility.ts /build-context");
    expect(manifestStage).toContain("exit 1");
    // Git is installed for the inventory read and confined to the build-only stage.
    expect(manifestStage).toContain("apt-get install -qq --no-install-recommends git");
    expect(dockerfile.split(" AS build")[1]).not.toContain("apt-get install");
    expect(runtime).not.toContain("apt-get install");
    // Nothing copies Git into an image layer.
    for (const line of dockerfile.split(/\r?\n/).filter(row => row.trimStart().startsWith("COPY "))) {
      expect(line).not.toContain(".git");
    }
    expect(dockerfile).toContain("COPY --from=manifest --chown=bun:bun /manifest/src/generated/compatibility-version.json ./src/generated/compatibility-version.json");
    expect(dockerfile).toContain("COPY --chown=bun:bun scripts/model-metadata.source.json ./scripts/model-metadata.source.json");
    expect(runtime).toContain("COPY --from=build --chown=bun:bun /home/bun/app/scripts/model-metadata.source.json ./scripts/model-metadata.source.json");
    // The manifest now rides in on the build stage's src tree; the copied-runtime checks
    // that prove the snapshot matches it are unchanged.
    expect(runtime).toContain("COPY --from=build --chown=bun:bun /home/bun/app/src ./src");
    expect(runtime).toContain('RUN ["bun", "docker/verify-compatibility.ts"]');
    expect(runtime).toContain("readOpenCodexCompatibilityVersion() ?? ''");
    expect(runtime).toContain("throw new Error('Missing or invalid generated compatibility manifest')");
  });
});

const snapshotDirs: string[] = [];
const manifestPath = "src/generated/compatibility-version.json";
const snapshotPaths = ["package.json", "bun.lock", "scripts/model-metadata.source.json",
  "data/providers/registry.v1.json", "data/providers/registry.schema.json", "data/providers/capability-map.json", "src/main.ts"];
// Independent SHA-256 test vector for the bytes "abc", not computed by the verifier.
const abcDigest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

afterEach(() => {
  for (const dir of snapshotDirs.splice(0)) removeTreeWithRetry(dir);
});

function catalogHomeFixture(codexDirectory = "codex-state") {
  const root = mkdtempSync(join(tmpdir(), "ocx-container-catalog-"));
  snapshotDirs.push(root);
  const ocxHome = join(root, "ocx-state");
  const codexHome = join(root, codexDirectory);
  mkdirSync(ocxHome, { mode: 0o700 });
  mkdirSync(codexHome, { mode: 0o700 });
  const ocxAuth = '{"fixture":"ocx-oauth-store"}';
  const codexAuth = '{"fixture":"native-codex-store"}';
  writeFileSync(join(ocxHome, "auth.json"), ocxAuth, { mode: 0o600 });
  writeFileSync(join(codexHome, "auth.json"), codexAuth, { mode: 0o600 });
  const moduleUrl = pathToFileURL(repoPath("src/server/catalog-download.ts")).href;
  const script = `
    const { serializePersistedCatalog } = await import(${JSON.stringify(moduleUrl)});
    process.stdout.write(JSON.stringify(await serializePersistedCatalog()));
  `;
  const read = (): SerializedCatalog => {
    // A fresh process keeps import-time home constants out of the parent test runner.
    const result = spawnSync(process.execPath, ["--eval", script], {
      cwd: repoPath(),
      env: { ...process.env, HOME: root, USERPROFILE: root,
        OPENCODEX_HOME: ocxHome, CODEX_HOME: codexHome },
      encoding: "utf8",
      timeout: 15000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(readFileSync(join(ocxHome, "auth.json"), "utf8")).toBe(ocxAuth);
    expect(readFileSync(join(codexHome, "auth.json"), "utf8")).toBe(codexAuth);
    return JSON.parse(result.stdout);
  };
  return { root, ocxHome, codexHome, read };
}

function fixtureCatalog(slug: string) {
  return { models: [{ slug, display_name: "Fixture", description: "fixture", priority: 1,
    visibility: "list", base_instructions: "Fixture", input_modalities: ["text"] }] };
}

describe("container catalog home selection", () => {
  test("reads only the Codex-home catalog across fresh processes without changing auth stores", () => {
    const fixture = catalogHomeFixture();
    const catalog = fixtureCatalog("fixture/codex-home");
    expect(fixture.read().body).toBeNull();
    writeFileSync(join(fixture.ocxHome, "opencodex-catalog.json"), JSON.stringify(fixtureCatalog("fixture/ocx-home")), { mode: 0o600 });
    expect(fixture.read().body).toBeNull();
    writeFileSync(join(fixture.codexHome, "opencodex-catalog.json"), JSON.stringify(catalog), { mode: 0o600 });
    const serialized = fixture.read();
    expect(JSON.parse(serialized.body!)).toEqual(catalog);
    expect(serialized.bytes).toBe(Buffer.byteLength(JSON.stringify(catalog), "utf8"));
    expect(serialized.etag).toMatch(/^"[0-9a-f]{64}"$/);
    // This proves a disk reread, not Docker volume initialization or container recreation.
    expect(fixture.read()).toEqual(serialized);
  }, 60000);

  test("uses a custom Codex home containing spaces", () => {
    const fixture = catalogHomeFixture("custom codex state");
    const catalog = fixtureCatalog("fixture/custom-home");
    writeFileSync(join(fixture.codexHome, "opencodex-catalog.json"), JSON.stringify(catalog), { mode: 0o600 });
    expect(JSON.parse(fixture.read().body!)).toEqual(catalog);
  }, 60000);

  for (const selection of ["relative", "absolute"] as const) {
    test(`honors a ${selection} catalog override without falling back when it is absent`, () => {
      const fixture = catalogHomeFixture();
      const selectedPath = selection === "relative"
        ? join(fixture.codexHome, "catalogs", "custom.json")
        : join(fixture.root, "external catalog.json");
      mkdirSync(dirname(selectedPath), { recursive: true, mode: 0o700 });
      const configuredPath = selection === "relative" ? "catalogs/custom.json" : selectedPath;
      writeFileSync(join(fixture.codexHome, "config.toml"), `model_catalog_json = ${JSON.stringify(configuredPath)}\n`, { mode: 0o600 });
      writeFileSync(join(fixture.codexHome, "opencodex-catalog.json"), JSON.stringify(fixtureCatalog("fixture/default")), { mode: 0o600 });
      const catalog = fixtureCatalog(`fixture/${selection}`);
      writeFileSync(selectedPath, JSON.stringify(catalog), { mode: 0o600 });
      expect(JSON.parse(fixture.read().body!)).toEqual(catalog);
      unlinkSync(selectedPath);
      expect(fixture.read().body).toBeNull();
    }, 60000);
  }

  test("returns no catalog for malformed selected JSON without modifying auth stores", () => {
    const fixture = catalogHomeFixture();
    writeFileSync(join(fixture.codexHome, "opencodex-catalog.json"), "not JSON", { mode: 0o600 });
    expect(fixture.read().body).toBeNull();
  }, 60000);
});

function compatibilitySnapshot() {
  const root = mkdtempSync(join(tmpdir(), "ocx-container-identity-"));
  snapshotDirs.push(root);
  for (const path of snapshotPaths) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "abc");
  }
  mkdirSync(join(root, "src/generated"));
  const manifest: CompatibilityVersionManifest = {
    schemaVersion: 1,
    assertionDslVersion: "1.0.0",
    evidenceSchemaVersion: "1.0.0",
    bunRuntimeVersion: "1.4.0",
    files: snapshotPaths.map(path => ({ path, sha256: abcDigest })),
  };
  const save = () => writeFileSync(join(root, manifestPath), JSON.stringify(manifest));
  save();
  return { root, manifest, save };
}

describe("container compatibility snapshot validation", () => {
  test("accepts matching bytes and the complete source set without Git metadata", () => {
    const { root } = compatibilitySnapshot();
    expect(existsSync(join(root, ".git"))).toBe(false);
    expect(() => verifyCompatibilitySnapshot(root)).not.toThrow();
  });

  for (const path of snapshotPaths) {
    test(`rejects stale bytes in ${path}`, () => {
      const { root } = compatibilitySnapshot();
      writeFileSync(join(root, path), "abd"); // Same length; metadata checks are insufficient.
      expect(() => verifyCompatibilitySnapshot(root)).toThrow("hash mismatch");
    });

    test(`rejects a missing copied file: ${path}`, () => {
      const { root } = compatibilitySnapshot();
      unlinkSync(join(root, path));
      expect(() => verifyCompatibilitySnapshot(root)).toThrow();
    });
  }

  for (const path of snapshotPaths.slice(0, 3)) {
    test(`requires the root manifest entry: ${path}`, () => {
      const { root, manifest, save } = compatibilitySnapshot();
      manifest.files = manifest.files.filter(row => row.path !== path);
      save();
      expect(() => verifyCompatibilitySnapshot(root)).toThrow("Missing required manifest entry");
    });
  }

  for (const path of ["src/untracked.ts", "src/generated/untracked.json"]) {
    test(`rejects an extra source file: ${path}`, () => {
      const { root } = compatibilitySnapshot();
      writeFileSync(join(root, path), "abc");
      expect(() => verifyCompatibilitySnapshot(root)).toThrow("Source file absent from compatibility manifest");
    });
  }

  test("rejects a source entry missing from the manifest while other sources remain", () => {
    const { root, manifest, save } = compatibilitySnapshot();
    writeFileSync(join(root, "src/second.ts"), "abc");
    manifest.files = manifest.files.filter(row => row.path !== "src/main.ts");
    manifest.files.push({ path: "src/second.ts", sha256: abcDigest });
    save();
    expect(() => verifyCompatibilitySnapshot(root)).toThrow("Source file absent from compatibility manifest");
  });

  test("rejects an empty source inventory", () => {
    const { root, manifest, save } = compatibilitySnapshot();
    manifest.files = manifest.files.filter(row => !row.path.startsWith("src/"));
    save();
    expect(() => verifyCompatibilitySnapshot(root)).toThrow("contains no source files");
  });

  test("rejects duplicate manifest entries", () => {
    const { root, manifest, save } = compatibilitySnapshot();
    manifest.files.push({ path: "src/main.ts", sha256: abcDigest });
    save();
    expect(() => verifyCompatibilitySnapshot(root)).toThrow("Duplicate compatibility manifest entry");
  });

  for (const path of ["../outside", "/src/main.ts", "src/../package.json", "src//main.ts", "src/./main.ts", "src\\main.ts", "src/", "src/zero\0.ts", "docker/bootstrap-token.ts", manifestPath]) {
    test(`rejects an unsafe or out-of-authority path: ${JSON.stringify(path)}`, () => {
      const { root, manifest, save } = compatibilitySnapshot();
      manifest.files.push({ path, sha256: abcDigest });
      save();
      expect(() => verifyCompatibilitySnapshot(root)).toThrow("Invalid compatibility manifest path");
    });
  }

  for (const raw of ["not json", "null", "{}", JSON.stringify({ schemaVersion: 1, files: [] })]) {
    test(`rejects a malformed manifest: ${raw}`, () => {
      const { root } = compatibilitySnapshot();
      writeFileSync(join(root, manifestPath), raw);
      expect(() => verifyCompatibilitySnapshot(root)).toThrow();
    });
  }

  test("rejects an invalid hash", () => {
    const { root, manifest, save } = compatibilitySnapshot();
    manifest.files[0]!.sha256 = "not-a-sha256";
    save();
    expect(() => verifyCompatibilitySnapshot(root)).toThrow("Invalid compatibility manifest entry");
  });

  test("rejects a missing manifest", () => {
    const { root } = compatibilitySnapshot();
    unlinkSync(join(root, manifestPath));
    expect(() => verifyCompatibilitySnapshot(root)).toThrow();
  });

  for (const path of ["package.json", manifestPath]) {
    test(`rejects a directory in place of a required file: ${path}`, () => {
      const { root } = compatibilitySnapshot();
      unlinkSync(join(root, path));
      mkdirSync(join(root, path));
      expect(() => verifyCompatibilitySnapshot(root)).toThrow("Non-regular compatibility input");
    });
  }

  for (const path of ["src", "src/generated", "scripts"]) {
    test(`rejects a linked input directory: ${path}`, () => {
      const { root } = compatibilitySnapshot();
      const target = join(root, "linked-target");
      renameSync(join(root, path), target);
      symlinkSync(target, join(root, path), process.platform === "win32" ? "junction" : "dir");
      expect(() => verifyCompatibilitySnapshot(root)).toThrow("Symlink");
    });
  }

  test("rejects an unlisted linked source directory before following it", () => {
    const { root } = compatibilitySnapshot();
    symlinkSync(join(root, "scripts"), join(root, "src/extra"), process.platform === "win32" ? "junction" : "dir");
    expect(() => verifyCompatibilitySnapshot(root)).toThrow("Symlink");
  });

  // File symlinks require Developer Mode/admin on Windows; junction cases above run everywhere.
  for (const path of [...snapshotPaths, manifestPath]) {
    test.skipIf(process.platform === "win32")(`rejects a linked file: ${path}`, () => {
      const { root } = compatibilitySnapshot();
      const target = join(root, "linked-target");
      renameSync(join(root, path), target);
      symlinkSync(target, join(root, path), "file");
      expect(() => verifyCompatibilitySnapshot(root)).toThrow("Symlink");
    });
  }
});
