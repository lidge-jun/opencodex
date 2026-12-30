/**
 * Shared executable identity fingerprinting, numeric version parsing, and identity-keyed version
 * probe caching for local ACP CLIs. Unreadable probes are never cached so repaired installs recover
 * immediately; optional pre-cache hooks run before cache hits for dynamic conflict checks.
 */
import { realpathSync, statSync } from "node:fs";

export interface AcpExecutable {
  path: string;
  identity: string;
}

/** Resolve canonical path and file identity `(realpath, dev, ino, size, mtimeNs, ctimeNs)`. */
export function readAcpExecutable(binary: string): AcpExecutable | undefined {
  try {
    const path = realpathSync(binary);
    const stat = statSync(path, { bigint: true });
    if (!stat.isFile()) return undefined;
    return {
      path,
      identity: [path, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("\0"),
    };
  } catch {
    return undefined;
  }
}

/** Extract a numeric version token (e.g. `v2026.12.01`, `1.0.116`) from bounded `--version` text. */
export function parseNumericVersionToken(output: string, maxLength = 4096): string | undefined {
  if (output.length > maxLength) return undefined;
  for (const rawToken of output.split(/\s+/)) {
    const token = rawToken.replace(/^[^A-Za-z0-9.]+|[^A-Za-z0-9.]+$/g, "");
    const version = token.startsWith("v") ? token.slice(1) : token;
    const parts = version.split(".");
    const major = parts[0];
    const minor = parts[1];
    if (major && minor && /^\d+$/.test(major) && /^\d+$/.test(minor)) {
      return version;
    }
  }
  return undefined;
}

export interface AcpVersionProbeCache<TVerdict> {
  probe(params: {
    binary: string;
    run: (resolvedPath: string) => Promise<string | undefined>;
    onMissing: () => TVerdict;
    onChanged: () => TVerdict;
    onUnreadable: () => TVerdict;
    /** Runs before any cache lookup (e.g. live conflict checks against co-installed binaries). */
    beforeCache?: (executable: AcpExecutable) => TVerdict | undefined;
    /** Evaluate raw `--version` stdout; return `{ verdict, cache }` (`cache: false` skips caching). */
    evaluate: (output: string) => { verdict: TVerdict; cache: boolean };
  }): Promise<TVerdict>;
  clear(): void;
}

/** Create an identity-keyed `--version` cache that never caches unreadable or transient verdicts. */
export function createAcpVersionProbeCache<TVerdict>(): AcpVersionProbeCache<TVerdict> {
  const cache = new Map<string, { identity: string; verdict: TVerdict }>();
  return {
    async probe(params): Promise<TVerdict> {
      const executable = readAcpExecutable(params.binary);
      if (!executable) return params.onMissing();
      const preCheck = params.beforeCache?.(executable);
      if (preCheck !== undefined) return preCheck;
      const cached = cache.get(executable.path);
      if (cached?.identity === executable.identity) return cached.verdict;

      const output = await params.run(executable.path);
      if (readAcpExecutable(params.binary)?.identity !== executable.identity) {
        return params.onChanged();
      }
      if (output === undefined) return params.onUnreadable();

      const evaluated = params.evaluate(output);
      if (evaluated.cache) {
        cache.set(executable.path, { identity: executable.identity, verdict: evaluated.verdict });
      }
      return evaluated.verdict;
    },
    clear(): void {
      cache.clear();
    },
  };
}
