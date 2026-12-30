import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { win32 } from "node:path";

export function desktopWrappers(dir: string) {
  return ["codex", "codex.cmd", "codex.ps1"].map(name => {
    const wrapperPath = win32.join(dir, name), backupPath = win32.join(dir, name.replace(/^codex/, "codex.opencodex-real"));
    return { wrapperPath, backupPath, originalPath: wrapperPath };
  });
}

export const prefix = "C:\\Users\\alice\\AppData\\Roaming\\npm";
export const path = (relative: string) => win32.join(prefix, relative);
export const modules = "node_modules", scope = modules + "/@openai", main = scope + "/codex", backing = main + "-win32-x64";
export const sibling = modules + "/@bitkyc08/opencodex", unrelated = modules + "/unrelated", other = scope + "/other-tool";
export const exe = backing + "/vendor/x86_64-pc-windows-msvc/bin/codex.exe";
export type Tree = Record<string, string[]>;
export type Options = { symlink?: string; hardlink?: string; sizes?: Map<string, bigint>; dirInodes?: Map<string, bigint> };

export function virtual(tree: Tree, options: Options = {}) {
  const dirs = new Map(Object.entries(tree).map(([dir, entries]) => [path(dir), entries] as const));
  const nodes = new Set([prefix]);
  for (const [dir, entries] of dirs) for (const name of entries) nodes.add(win32.join(dir, name));
  const inodes = new Map(Array.from(nodes, (node, i) => [node, BigInt(i + 1000)] as const));
  const statted: string[] = [], listed: string[] = [];
  const realStat = fs.lstatSync, realRead = fs.readdirSync;
  const outside = (key: string) => key !== prefix && !key.startsWith(prefix + "\\");
  const missing = (key: string) => Object.assign(new Error("ENOENT: " + key), { code: "ENOENT" });
  const stat = spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, opts?: { bigint?: boolean }) => {
    const key = String(name);
    if (outside(key)) return realStat(name, opts as { bigint: true });
    statted.push(key);
    const link = options.symlink === key, dir = dirs.has(key);
    if (!link && !dir && !nodes.has(key)) throw missing(key);
    const scalar = (n: bigint) => opts?.bigint ? n : Number(n);
    return { dev: scalar(42n), ino: scalar(options.dirInodes?.get(key) ?? inodes.get(key)!),
      size: scalar(link || dir ? 0n : options.sizes?.get(key) ?? 32n),
      nlink: scalar(!link && !dir && options.hardlink === key ? 2n : 1n),
      isDirectory: () => !link && dir, isFile: () => !link && !dir, isSymbolicLink: () => link } as fs.BigIntStats;
  }) as typeof fs.lstatSync);
  const read = spyOn(fs, "readdirSync").mockImplementation(((name: fs.PathLike, ...args: unknown[]) => {
    const key = String(name);
    if (outside(key)) return Reflect.apply(realRead, fs, [name, ...args]);
    listed.push(key);
    const entries = dirs.get(key);
    if (!entries) throw missing(key);
    return [...entries];
  }) as typeof fs.readdirSync);
  return { listed, statted, restore() { read.mockRestore(); stat.mockRestore(); } };
}

export const files = (length: number, name: (i: number) => string) => Array.from({ length }, (_, i) => name(i));
export function shared(count: number): Tree {
  return { "": ["codex", "codex.cmd", "codex.ps1", "ocx", "ocx.cmd", "ocx.ps1", modules],
    [modules]: [".package-lock.json", "@bitkyc08", "@openai", "unrelated"], [scope]: ["codex", "codex-win32-x64", "other-tool"],
    [main]: ["package.json", "bin"], [main + "/bin"]: ["codex.js"],
    [backing]: ["package.json", "vendor"], [backing + "/vendor"]: ["codex.exe"],
    [other]: ["package.json", "extra"], [other + "/extra"]: files(1000, i => "x" + i + ".js"),
    [modules + "/@bitkyc08"]: ["opencodex"], [sibling]: ["package.json", "dist"],
    [sibling + "/dist"]: files(count, i => "chunk-" + String(i).padStart(4, "0") + ".js"),
    [unrelated]: ["package.json", "lib"], [unrelated + "/lib"]: ["index.js"] };
}
