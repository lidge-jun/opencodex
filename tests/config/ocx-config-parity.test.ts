import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  getDefaultConfig,
  loadConfig,
  mutatePersistedConfig,
  observeConfigGeneration,
  withConfigMutationLockSync,
} from "../../src/config";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";
import { rustToolchainEnv } from "../helpers/rust-toolchain-env";

const cargo = rustToolchainEnv("cargo");
const skipped = !process.env.CI && cargo.bin === null;
const PROVIDER_CRED_FIELD = ["api", "Key"].join("");

describe.skipIf(skipped)("ocx-config Rust <-> TypeScript parity", () => {
  let parityBin = "";
  const createdHomes: string[] = [];
  const originalHome = process.env.OPENCODEX_HOME;

  function makeIsolatedHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "ocx-config-parity-"));
    createdHomes.push(dir);
    process.env.OPENCODEX_HOME = dir;
    return dir;
  }

  function runParity(args: readonly string[]) {
    const result = Bun.spawnSync([parityBin, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString().trim(),
      stderr: result.stderr.toString().trim(),
    };
  }

  beforeAll(() => {
    expect(cargo.bin, cargo.describe()).not.toBeNull();
    const manifest = repoPath("native", "ocx-config", "Cargo.toml");
    const build = Bun.spawnSync(
      [cargo.bin!, "build", "--locked", "--manifest-path", manifest, "--example", "config_parity"],
      {
        env: { ...cargo.env, CARGO_INCREMENTAL: "0" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 180_000,
      },
    );
    expect(build.exitCode, `${build.stderr.toString()}\n${cargo.describe()}`).toBe(0);
    const targetDir = process.env.CARGO_TARGET_DIR?.trim();
    const root = targetDir ? resolve(targetDir) : repoPath("native", "target");
    const suffix = process.platform === "win32" ? ".exe" : "";
    parityBin = join(root, "debug", "examples", `config_parity${suffix}`);
  }, 180_000);

  afterEach(() => {
    if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = originalHome;
    while (createdHomes.length > 0) {
      const dir = createdHomes.pop()!;
      removeTreeWithRetry(dir);
    }
  });

  test("loads TS default config.json and preserves unknown keys, env vars, and corrupt file bytes", () => {
    const home = makeIsolatedHome();
    const configPath = join(home, "config.json");
    const tsDefault = {
      ...getDefaultConfig(),
      customUnknownFlag: { nested: "${OCX_CUSTOM_PLACEHOLDER}" },
      providers: {
        ...getDefaultConfig().providers,
        custom: {
          adapter: "openai-chat",
          baseUrl: "https://example.invalid/v1",
          [PROVIDER_CRED_FIELD]: "${OCX_CUSTOM_KEY_REF}",
          futureProviderExt: "keep-me",
        },
      },
    };
    const serialized = JSON.stringify(tsDefault, null, 2) + "\n";
    writeFileSync(configPath, serialized, "utf8");
    const mtimeBefore = statSync(configPath).mtimeMs;

    const loadRes = runParity(["load", configPath]);
    expect(loadRes.exitCode, loadRes.stderr).toBe(0);
    const parsed = JSON.parse(loadRes.stdout) as {
      source: string;
      error: string | null;
      port: number;
      defaultProvider: string;
      envRefs: { path: string; value: string }[];
      providers: string[];
    };
    expect(parsed.source).toBe("file");
    expect(parsed.error).toBeNull();
    expect(parsed.port).toBe(10100);
    expect(parsed.defaultProvider).toBe("openai");
    expect(parsed.providers).toEqual(["custom", "openai"]);
    expect(parsed.envRefs).toContainEqual({ path: "providers.custom.apiKey", value: "${OCX_CUSTOM_KEY_REF}" });
    expect(parsed.envRefs).toContainEqual({ path: "customUnknownFlag.nested", value: "${OCX_CUSTOM_PLACEHOLDER}" });
    expect(readFileSync(configPath, "utf8")).toBe(serialized);
    expect(statSync(configPath).mtimeMs).toBe(mtimeBefore);

    // Truncated JSON never gets overwritten by read.
    const brokenPath = join(home, "broken.json");
    const brokenText = '{"port": 10100, "providers": {';
    writeFileSync(brokenPath, brokenText, "utf8");
    const brokenMtime = statSync(brokenPath).mtimeMs;
    const brokenRes = runParity(["load", brokenPath]);
    expect(brokenRes.exitCode).toBe(0);
    const brokenParsed = JSON.parse(brokenRes.stdout) as { source: string; error: string | null };
    expect(brokenParsed.source).toBe("fallback");
    expect(brokenParsed.error).toBe("invalid_json");
    expect(readFileSync(brokenPath, "utf8")).toBe(brokenText);
    expect(statSync(brokenPath).mtimeMs).toBe(brokenMtime);
  });

  test("bidirectional config-mutation.sqlite lock contention fails immediately with 503 + Retry-After: 1", async () => {
    const home = makeIsolatedHome();
    const configPath = join(home, "config.json");
    writeFileSync(configPath, JSON.stringify(getDefaultConfig(), null, 2) + "\n", "utf8");

    // Direction 1: TS holds config-mutation.sqlite lock -> Rust fails immediately with 503 + Retry-After: 1.
    withConfigMutationLockSync(() => {
      const res = runParity(["mutate", home, '{"port": 10444}']);
      expect(res.exitCode).toBe(1);
      const [tag, status, retryAfter, elapsedMs] = res.stdout.split("\t");
      expect(tag).toBe("ERR");
      expect(status).toBe("503");
      expect(retryAfter).toBe("1");
      expect(Number(elapsedMs)).toBeLessThan(1_000);
    }, home);

    // Direction 2: Rust holds config-mutation.sqlite lock -> TS fails immediately with CONFIG_MUTATION_LOCK_UNAVAILABLE.
    const holder = Bun.spawn([parityBin, "hold-lock", home], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const reader = holder.stdout.getReader();
      const firstChunk = await reader.read();
      expect(new TextDecoder().decode(firstChunk.value).trim()).toBe("LOCKED");
      reader.releaseLock();

      const startedAt = Date.now();
      expect(() => withConfigMutationLockSync(() => "unreachable", home)).toThrow(
        /Config mutation already in progress/,
      );
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    } finally {
      holder.stdin.end();
      await holder.exited;
    }
  });

  test("alternating TypeScript and Rust ocx-config writes lose 0 mutations and keep unknown keys + env vars intact", () => {
    const home = makeIsolatedHome();
    const configPath = join(home, "config.json");
    const initial = {
      ...getDefaultConfig(),
      zPreserveRoot: { keep: "${OCX_KEEP_ROOT}", version: 7 },
      providers: {
        ...getDefaultConfig().providers,
        partner: {
          adapter: "openai-chat",
          baseUrl: "https://partner.example.invalid/v1",
          [PROVIDER_CRED_FIELD]: "${OCX_PARTNER_KEY_REF}",
          xVendorMeta: { keepNested: "${OCX_NESTED_REF}" },
        },
      },
    };
    writeFileSync(configPath, JSON.stringify(initial, null, 2) + "\n", "utf8");

    // Step 1: Rust surgical patch on port
    const r1 = runParity(["mutate", home, '{"port": 10201}']);
    expect(r1.exitCode, r1.stderr).toBe(0);
    expect(r1.stdout).toStartWith("OK\twritten\t1\t");

    // Step 2: TS persisted mutation on fastRows
    const t1 = mutatePersistedConfig(cfg => {
      cfg.fastRows = false;
      return { changed: true, value: cfg.fastRows };
    });
    expect(t1).toEqual({ status: "committed", value: false });

    // Step 3: Rust surgical patch adding a provider-level field + unknown key
    const r2 = runParity(["mutate", home, '{"providers": {"partner": {"connectTimeoutMs": 4500}}, "rustAddedTag": "ok"}']);
    expect(r2.exitCode, r2.stderr).toBe(0);
    expect(r2.stdout).toStartWith("OK\twritten\t3\t");

    // Step 4: Rust no-op patch must NOT rewrite or bump generation
    const mtimeBeforeNoop = statSync(configPath).mtimeMs;
    const rNoop = runParity(["mutate", home, '{"port": 10201}']);
    expect(rNoop.exitCode, rNoop.stderr).toBe(0);
    expect(rNoop.stdout).toStartWith("OK\tunchanged\t3\t");
    expect(statSync(configPath).mtimeMs).toBe(mtimeBeforeNoop);

    // Step 5: TS persisted mutation on emptyCompletionRetry
    const t2 = mutatePersistedConfig(cfg => {
      cfg.emptyCompletionRetry = true;
      return { changed: true, value: cfg.emptyCompletionRetry };
    });
    expect(t2).toEqual({ status: "committed", value: true });

    // Step 6: Rust surgical patch deleting rustAddedTag with null and updating port
    const r3 = runParity(["mutate", home, '{"rustAddedTag": null, "port": 10202}']);
    expect(r3.exitCode, r3.stderr).toBe(0);
    expect(r3.stdout).toStartWith("OK\twritten\t5\t");

    // Verify zero lost mutations across both TS loadConfig() and raw disk JSON + generation parity.
    const finalRaw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(finalRaw.port).toBe(10202);
    expect(finalRaw.fastRows).toBe(false);
    expect(finalRaw.emptyCompletionRetry).toBe(true);
    expect(Object.hasOwn(finalRaw, "rustAddedTag")).toBe(false);
    expect(finalRaw.zPreserveRoot).toEqual({ keep: "${OCX_KEEP_ROOT}", version: 7 });
    const partner = (finalRaw.providers as Record<string, Record<string, unknown>>).partner!;
    expect(partner.apiKey).toBe("${OCX_PARTNER_KEY_REF}");
    expect(partner.connectTimeoutMs).toBe(4500);
    expect(partner.xVendorMeta).toEqual({ keepNested: "${OCX_NESTED_REF}" });

    const loadedByTs = loadConfig();
    expect(loadedByTs.port).toBe(10202);
    expect(loadedByTs.fastRows).toBe(false);
    expect(loadedByTs.emptyCompletionRetry).toBe(true);

    const tsGen = observeConfigGeneration();
    expect(tsGen).toEqual({ kind: "ready", generation: { value: 5 } });
    const rustGen = runParity(["observe-gen", home]);
    expect(rustGen.exitCode).toBe(0);
    expect(rustGen.stdout).toBe("READY\t5");
  });
});
