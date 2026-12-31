import { spyOn } from "bun:test";
import { win32 } from "node:path";
import * as fs from "node:fs";

export function withVirtualPrefix(
  prefix: string,
  dirs: ReadonlyMap<string, readonly string[]>,
  options: {
    readonly symlinks?: ReadonlySet<string>;
    readonly hardlinks?: ReadonlySet<string>;
    readonly sizes?: ReadonlyMap<string, bigint>;
    readonly dirInodes?: ReadonlyMap<string, bigint>;
    readonly onStat?: (path: string) => void;
    readonly onReaddir?: (path: string) => void;
  } = {},
) {
  const realStat = fs.lstatSync;
  const realRead = fs.readdirSync;
  const files = new Set<string>();
  for (const [dir, entries] of dirs) {
    for (const name of entries) {
      const full = win32.join(dir, name);
      if (!dirs.has(full)) files.add(full);
    }
  }
  let nextIno = 1000n;
  const inodes = new Map<string, bigint>();
  const inodeFor = (p: string) => {
    const override = options.dirInodes?.get(p);
    if (override !== undefined) return override;
    let id = inodes.get(p);
    if (id === undefined) { id = nextIno++; inodes.set(p, id); }
    return id;
  };
  const stat = spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, statOpts?: { bigint?: boolean }) => {
    const key = String(name);
    if (key !== prefix && !key.startsWith(prefix + "\\")) return realStat(name, statOpts as { bigint: true });
    options.onStat?.(key);
    const isSymlink = options.symlinks?.has(key) ?? false;
    const isDir = !isSymlink && dirs.has(key);
    const isFile = !isSymlink && !isDir && files.has(key);
    if (!isSymlink && !isDir && !isFile) {
      throw Object.assign(new Error(`ENOENT: ${key}`), { code: "ENOENT" });
    }
    const scalar = (value: bigint) => statOpts?.bigint ? value : Number(value);
    const size = isFile ? (options.sizes?.get(key) ?? 32n) : 0n;
    const nlink = isFile && options.hardlinks?.has(key) ? 2n : 1n;
    return {
      dev: scalar(42n),
      ino: scalar(inodeFor(key)),
      size: scalar(size),
      nlink: scalar(nlink),
      isDirectory: () => isDir,
      isFile: () => isFile,
      isSymbolicLink: () => isSymlink,
    } as fs.BigIntStats;
  }) as typeof fs.lstatSync);
  const read = spyOn(fs, "readdirSync").mockImplementation(((name: fs.PathLike, ...args: unknown[]) => {
    const key = String(name);
    if (key === prefix || key.startsWith(prefix + "\\")) {
      options.onReaddir?.(key);
      const list = dirs.get(key);
      if (!list) throw Object.assign(new Error(`ENOENT: ${key}`), { code: "ENOENT" });
      return [...list];
    }
    return Reflect.apply(realRead, fs, [name, ...args]);
  }) as typeof fs.readdirSync);
  return () => { read.mockRestore(); stat.mockRestore(); };
}

export function baseSharedPrefix(prefix: string, opencodexFileCount = 5500): Map<string, readonly string[]> {
  const opencodexFiles = Array.from({ length: opencodexFileCount }, (_, i) => `chunk-${String(i).padStart(4, "0")}.js`);
  return new Map<string, readonly string[]>([
    [prefix, ["codex", "codex.cmd", "codex.ps1", "ocx", "ocx.cmd", "ocx.ps1", "node_modules"]],
    [win32.join(prefix, "node_modules"), [".package-lock.json", "@bitkyc08", "@openai", "unrelated"]],
    [win32.join(prefix, "node_modules", "@openai"), ["codex", "codex-win32-x64", "other-tool"]],
    [win32.join(prefix, "node_modules", "@openai", "codex"), ["package.json", "bin"]],
    [win32.join(prefix, "node_modules", "@openai", "codex", "bin"), ["codex.js"]],
    [win32.join(prefix, "node_modules", "@openai", "codex-win32-x64"), ["package.json", "vendor"]],
    [win32.join(prefix, "node_modules", "@openai", "codex-win32-x64", "vendor"), ["codex.exe"]],
    [win32.join(prefix, "node_modules", "@openai", "other-tool"), ["package.json", "extra"]],
    [win32.join(prefix, "node_modules", "@openai", "other-tool", "extra"), Array.from({ length: 1000 }, (_, i) => `x${i}.js`)],
    [win32.join(prefix, "node_modules", "@bitkyc08"), ["opencodex"]],
    [win32.join(prefix, "node_modules", "@bitkyc08", "opencodex"), ["package.json", "dist"]],
    [win32.join(prefix, "node_modules", "@bitkyc08", "opencodex", "dist"), opencodexFiles],
    [win32.join(prefix, "node_modules", "unrelated"), ["package.json", "lib"]],
    [win32.join(prefix, "node_modules", "unrelated", "lib"), ["index.js"]],
  ]);
}
