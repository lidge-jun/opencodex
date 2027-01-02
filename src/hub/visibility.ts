import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isMissingPathError } from "../config/atomic-write";
import { isWindowsReparsePoint, nativeReparseProbeApplies } from "../lib/private-sqlite-path";
import {
  HUB_SKILL_ENTRYPOINT,
  HubSkillPathError,
  assertNoSymlinkInChain,
  parseSkillFrontmatter,
  readRegularFileNoFollow,
} from "./skills";

export const VISIBILITY_CLIENT_IDS = [
  "claude", "codex", "cursor", "gemini-cli", "opencode",
  "grok", "openclaw", "hermes", "kimi", "commandcode",
] as const;

export type VisibilityClientId = (typeof VISIBILITY_CLIENT_IDS)[number];

const CLIENT_ALIASES: Readonly<Record<string, VisibilityClientId>> = Object.freeze({
  claude: "claude", "claude-code": "claude",
  codex: "codex", "codex-cli": "codex",
  cursor: "cursor",
  "gemini-cli": "gemini-cli", gemini: "gemini-cli",
  opencode: "opencode", grok: "grok", openclaw: "openclaw",
  hermes: "hermes", kimi: "kimi", commandcode: "commandcode",
});

export type SkillScope = "project" | "user";
export type SkillVisibilityStatus = "visible" | "shadowed" | "case-collision" | "rejected-symlink";

export interface ClientSkillSearchRootSpec {
  readonly scope: SkillScope;
  readonly relativePath: string;
  readonly shared: boolean;
}

export interface ClientSkillSearchRoot extends ClientSkillSearchRootSpec {
  readonly clientId: VisibilityClientId;
  readonly precedenceIndex: number;
  readonly baseDir: string;
  readonly resolvedDir: string;
}

const rootSpec = (scope: SkillScope, relativePath: string, shared: boolean): ClientSkillSearchRootSpec =>
  Object.freeze({ scope, relativePath, shared });

export const CLIENT_SKILL_VISIBILITY_SPECS: Readonly<Record<VisibilityClientId, readonly ClientSkillSearchRootSpec[]>> =
  Object.freeze({
    claude: Object.freeze([rootSpec("project", ".claude/skills", true), rootSpec("user", ".claude/skills", true)]),
    codex: Object.freeze([
      rootSpec("project", ".agents/skills", true),
      rootSpec("user", ".agents/skills", true),
      rootSpec("user", ".codex/skills", false),
    ]),
    cursor: Object.freeze([
      rootSpec("project", ".cursor/skills", false),
      rootSpec("project", ".agents/skills", true),
      rootSpec("project", ".claude/skills", true),
      rootSpec("user", ".cursor/skills", false),
      rootSpec("user", ".agents/skills", true),
    ]),
    "gemini-cli": Object.freeze([
      rootSpec("project", ".gemini/skills", false),
      rootSpec("project", ".agents/skills", true),
      rootSpec("user", ".gemini/skills", false),
      rootSpec("user", ".agents/skills", true),
    ]),
    opencode: Object.freeze([
      rootSpec("project", ".opencode/skills", false),
      rootSpec("project", ".claude/skills", true),
      rootSpec("project", ".agents/skills", true),
      rootSpec("user", ".config/opencode/skills", false),
      rootSpec("user", ".claude/skills", true),
      rootSpec("user", ".agents/skills", true),
    ]),
    grok: Object.freeze([rootSpec("project", ".grok/skills", false), rootSpec("user", ".grok/skills", false)]),
    openclaw: Object.freeze([rootSpec("user", ".openclaw/skills", false)]),
    hermes: Object.freeze([rootSpec("user", ".hermes/skills", false)]),
    kimi: Object.freeze([rootSpec("user", ".kimi-code/skills", false)]),
    commandcode: Object.freeze([
      rootSpec("project", ".commandcode/skills", false),
      rootSpec("project", ".agents/skills", true),
      rootSpec("user", ".commandcode/skills", false),
    ]),
  });

export interface DiscoveredSkillEntry {
  readonly skillName: string;
  readonly rootDir: string;
  readonly skillDir: string;
  readonly scope: SkillScope;
  readonly shared: boolean;
  readonly precedenceIndex: number;
  readonly frontmatterName?: string | null;
  readonly description?: string | null;
  readonly isSymlink?: boolean;
}

export interface EffectiveSkillVisibility {
  readonly clientId: VisibilityClientId;
  readonly skillName: string;
  readonly effectiveKey: string;
  readonly status: SkillVisibilityStatus;
  readonly scope: SkillScope;
  readonly shared: boolean;
  readonly precedenceIndex: number;
  readonly rootDir: string;
  readonly skillDir: string;
  readonly frontmatterName: string | null;
  readonly description: string | null;
  readonly shadowedBy: {
    readonly rootDir: string;
    readonly skillDir: string;
    readonly skillName: string;
    readonly scope: SkillScope;
    readonly precedenceIndex: number;
  } | null;
  readonly crossClientBleed: readonly VisibilityClientId[];
}

export interface ClientSkillVisibilitySummary {
  readonly clientId: VisibilityClientId;
  readonly searchRoots: readonly ClientSkillSearchRoot[];
  readonly skills: readonly EffectiveSkillVisibility[];
  readonly visibleSkills: readonly EffectiveSkillVisibility[];
  readonly shadowedSkills: readonly EffectiveSkillVisibility[];
  readonly collisionSkills: readonly EffectiveSkillVisibility[];
}

export interface SkillVisibilityReport {
  readonly clients: Readonly<Record<VisibilityClientId, ClientSkillVisibilitySummary>>;
  readonly clientOrder: readonly VisibilityClientId[];
}

export interface SkillVisibilityOptions {
  readonly projectDir?: string | null;
  readonly userHomeDir?: string | null;
  readonly clients?: readonly string[];
  readonly customRootsByClient?: Readonly<Partial<Record<VisibilityClientId, readonly ClientSkillSearchRootSpec[]>>>;
  readonly discoveredByRoot?: Readonly<Record<string, readonly Omit<DiscoveredSkillEntry, "precedenceIndex" | "scope" | "shared" | "rootDir">[]>>;
  readonly caseInsensitive?: boolean;
}

export interface AgentsOverrideSearchOptions {
  readonly stopDir?: string | null;
  readonly projectRoot?: string | null;
  readonly userHomeDir?: string | null;
  readonly caseInsensitive?: boolean;
  readonly ignoreEmptyOverride?: boolean;
  readonly existingFiles?: readonly string[];
}

export interface AgentsOverrideShadowResult {
  readonly shadowed: boolean;
  readonly shadowedByPath: string | null;
  readonly scope: "same-dir" | "ancestor" | null;
  readonly searchedDirs: readonly string[];
}

const AGENTS_FILENAME = "AGENTS.md";
const AGENTS_OVERRIDE_FILENAME = "AGENTS.override.md";
const NATIVE_REPARSE_PROBE = nativeReparseProbeApplies(process.platform, process.arch);

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const defaultCaseInsensitive = (): boolean => process.platform === "win32" || process.platform === "darwin";

function isReparseEntrySafe(targetPath: string): boolean {
  if (!NATIVE_REPARSE_PROBE) return false;
  try { return isWindowsReparsePoint(targetPath); } catch { return true; }
}

function normalizeRootKey(dirPath: string, caseInsensitive: boolean): string {
  const normalized = resolve(dirPath).replaceAll("\\", "/").replace(/\/+$/, "");
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

function isAncestorDir(ancestorDir: string, descendantDir: string, caseInsensitive: boolean): boolean {
  const normA = normalizeRootKey(ancestorDir, caseInsensitive);
  const normD = normalizeRootKey(descendantDir, caseInsensitive);
  if (normA === normD) return true;
  const rel = relative(normA, normD);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel);
}

export function normalizeVisibilityClientId(clientId: string): VisibilityClientId | null {
  return CLIENT_ALIASES[clientId.trim().toLowerCase()] ?? null;
}

export function resolveSkillSearchRootsForClient(
  clientId: string,
  options: {
    readonly projectDir?: string | null;
    readonly userHomeDir?: string | null;
    readonly customSpecs?: readonly ClientSkillSearchRootSpec[];
  } = {},
): ClientSkillSearchRoot[] {
  const canonical = normalizeVisibilityClientId(clientId);
  if (!canonical) return [];
  const specs = options.customSpecs ?? CLIENT_SKILL_VISIBILITY_SPECS[canonical];
  const resolved: ClientSkillSearchRoot[] = [];
  let precedenceIndex = 0;
  for (const spec of specs) {
    const rawBase = spec.scope === "project"
      ? options.projectDir
      : (options.userHomeDir === undefined ? homedir() : options.userHomeDir);
    if (!rawBase) continue;
    const baseDir = resolve(rawBase);
    resolved.push({ ...spec, clientId: canonical, precedenceIndex, baseDir, resolvedDir: resolve(baseDir, spec.relativePath) });
    precedenceIndex += 1;
  }
  return resolved;
}

function scanSkillRootFromFs(root: ClientSkillSearchRoot): DiscoveredSkillEntry[] {
  // SECURITY: Verify every intermediate component from baseDir through resolvedDir has no symlinks.
  try {
    assertNoSymlinkInChain(root.baseDir, root.resolvedDir);
  } catch (error) {
    if (error instanceof HubSkillPathError) return [];
    throw error;
  }
  let rootStat;
  try { rootStat = lstatSync(root.resolvedDir); }
  catch (error) { if (isMissingPathError(error)) return []; throw error; }
  if (rootStat.isSymbolicLink() || isReparseEntrySafe(root.resolvedDir) || !rootStat.isDirectory()) return [];

  const discovered: DiscoveredSkillEntry[] = [];
  for (const name of readdirSync(root.resolvedDir).sort(compareCodeUnits)) {
    if (name.startsWith(".")) continue;
    const skillDir = join(root.resolvedDir, name);
    let entryStat;
    try { entryStat = lstatSync(skillDir); }
    catch (error) { if (isMissingPathError(error)) continue; throw error; }
    if (entryStat.isSymbolicLink() || isReparseEntrySafe(skillDir)) {
      discovered.push({
        skillName: name, rootDir: root.resolvedDir, skillDir, scope: root.scope,
        shared: root.shared, precedenceIndex: root.precedenceIndex, frontmatterName: null, description: null, isSymlink: true,
      });
      continue;
    }
    if (!entryStat.isDirectory()) continue;
    let frontmatterName: string | null = null;
    let description: string | null = null;
    let entrypointSymlink = false;
    const skillMdPath = join(skillDir, HUB_SKILL_ENTRYPOINT);
    try {
      const mdStat = lstatSync(skillMdPath);
      if (mdStat.isSymbolicLink() || isReparseEntrySafe(skillMdPath)) {
        entrypointSymlink = true;
      } else if (mdStat.isFile()) {
        const { bytes } = readRegularFileNoFollow(skillMdPath);
        const parsed = parseSkillFrontmatter(Buffer.from(bytes).toString("utf8"));
        frontmatterName = parsed.fields.name ?? null;
        description = parsed.fields.description ?? null;
      }
    } catch (error) {
      if (error instanceof HubSkillPathError && error.code === "SYMLINK_REJECTED") entrypointSymlink = true;
      else if (!isMissingPathError(error)) throw error;
    }
    discovered.push({
      skillName: name, rootDir: root.resolvedDir, skillDir, scope: root.scope, shared: root.shared,
      precedenceIndex: root.precedenceIndex, frontmatterName, description, isSymlink: entrypointSymlink,
    });
  }
  return discovered;
}

function collectEntriesForRoot(root: ClientSkillSearchRoot, options: SkillVisibilityOptions): DiscoveredSkillEntry[] {
  if (options.discoveredByRoot === undefined) return scanSkillRootFromFs(root);
  const manual = options.discoveredByRoot[root.resolvedDir];
  if (!manual) return [];
  return [...manual].sort((a, b) => compareCodeUnits(a.skillName, b.skillName)).map(entry => ({
    skillName: entry.skillName, rootDir: root.resolvedDir, skillDir: entry.skillDir,
    scope: root.scope, shared: root.shared, precedenceIndex: root.precedenceIndex,
    frontmatterName: entry.frontmatterName ?? null, description: entry.description ?? null, isSymlink: entry.isSymlink ?? false,
  }));
}

function winnerRef(winner: EffectiveSkillVisibility): NonNullable<EffectiveSkillVisibility["shadowedBy"]> {
  return {
    rootDir: winner.rootDir, skillDir: winner.skillDir, skillName: winner.skillName,
    scope: winner.scope, precedenceIndex: winner.precedenceIndex,
  };
}

export function calculateClientSkillVisibility(options: SkillVisibilityOptions = {}): SkillVisibilityReport {
  const caseInsensitive = options.caseInsensitive ?? defaultCaseInsensitive();
  const requestedClients: VisibilityClientId[] = options.clients
    ? [...new Set(options.clients.map(normalizeVisibilityClientId).filter((id): id is VisibilityClientId => id !== null))]
    : [...VISIBILITY_CLIENT_IDS];

  const rootsByClient = new Map<VisibilityClientId, ClientSkillSearchRoot[]>();
  const clientsPerRootKey = new Map<string, Set<VisibilityClientId>>();
  for (const clientId of requestedClients) {
    const roots = resolveSkillSearchRootsForClient(clientId, {
      projectDir: options.projectDir, userHomeDir: options.userHomeDir, customSpecs: options.customRootsByClient?.[clientId],
    });
    rootsByClient.set(clientId, roots);
    for (const root of roots) {
      const key = normalizeRootKey(root.resolvedDir, caseInsensitive);
      let holders = clientsPerRootKey.get(key);
      if (!holders) { holders = new Set<VisibilityClientId>(); clientsPerRootKey.set(key, holders); }
      holders.add(clientId);
    }
  }

  const summaries = {} as Record<VisibilityClientId, ClientSkillVisibilitySummary>;
  for (const clientId of requestedClients) {
    const roots = rootsByClient.get(clientId) ?? [];
    const winnersByExact = new Map<string, EffectiveSkillVisibility>();
    const winnersByFolded = new Map<string, EffectiveSkillVisibility>();
    const allSkills: EffectiveSkillVisibility[] = [];

    for (const root of roots) {
      const rootKey = normalizeRootKey(root.resolvedDir, caseInsensitive);
      const sharedWith = [...(clientsPerRootKey.get(rootKey) ?? [])].filter(o => o !== clientId).sort(compareCodeUnits);
      for (const entry of collectEntriesForRoot(root, options)) {
        const effectiveKey = entry.frontmatterName?.trim() || entry.skillName;
        const foldedKey = effectiveKey.normalize("NFC").toLowerCase();
        let status: SkillVisibilityStatus = "visible";
        let shadowedBy: EffectiveSkillVisibility["shadowedBy"] = null;
        if (entry.isSymlink) {
          status = "rejected-symlink";
        } else {
          const exactWinner = winnersByExact.get(effectiveKey);
          const foldedWinner = winnersByFolded.get(foldedKey);
          if (exactWinner !== undefined) { status = "shadowed"; shadowedBy = winnerRef(exactWinner); }
          else if (foldedWinner !== undefined && foldedWinner.effectiveKey !== effectiveKey) {
            status = "case-collision";
            shadowedBy = winnerRef(foldedWinner);
          }
        }
        const record: EffectiveSkillVisibility = {
          clientId, skillName: entry.skillName, effectiveKey, status, scope: entry.scope,
          shared: entry.shared, precedenceIndex: entry.precedenceIndex, rootDir: entry.rootDir,
          skillDir: entry.skillDir, frontmatterName: entry.frontmatterName ?? null,
          description: entry.description ?? null, shadowedBy, crossClientBleed: sharedWith,
        };
        if (status === "visible") { winnersByExact.set(effectiveKey, record); winnersByFolded.set(foldedKey, record); }
        allSkills.push(record);
      }
    }

    summaries[clientId] = {
      clientId, searchRoots: roots, skills: allSkills,
      visibleSkills: allSkills.filter(s => s.status === "visible"),
      shadowedSkills: allSkills.filter(s => s.status === "shadowed"),
      collisionSkills: allSkills.filter(s => s.status === "case-collision"),
    };
  }
  return { clients: summaries, clientOrder: requestedClients };
}

function isUnreadableDirError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "ENOTDIR";
}

function findOverrideInDirectory(
  dirPath: string,
  caseInsensitive: boolean,
  ignoreEmptyOverride: boolean,
  existingFiles?: readonly string[],
): string | null {
  const targetName = caseInsensitive ? AGENTS_OVERRIDE_FILENAME.toLowerCase() : AGENTS_OVERRIDE_FILENAME;
  if (existingFiles !== undefined) {
    const normDir = normalizeRootKey(dirPath, caseInsensitive);
    for (const candidate of existingFiles) {
      const candBase = basename(candidate);
      const matched = caseInsensitive ? candBase.toLowerCase() === targetName : candBase === targetName;
      if (matched && normalizeRootKey(dirname(candidate), caseInsensitive) === normDir) return candidate;
    }
    return null;
  }

  let names: string[];
  try { names = readdirSync(dirPath).sort(compareCodeUnits); }
  catch (error) { if (isUnreadableDirError(error)) return null; throw error; }

  for (const name of names) {
    if ((caseInsensitive ? name.toLowerCase() : name) !== targetName) continue;
    const fullPath = join(dirPath, name);
    try {
      const stat = lstatSync(fullPath);
      if (stat.isDirectory()) continue;
      const effectiveStat = stat.isSymbolicLink() ? lstatSync(realpathSync.native(fullPath)) : stat;
      if (!effectiveStat.isFile() || (ignoreEmptyOverride && effectiveStat.size === 0)) continue;
      return fullPath;
    } catch { continue; }
  }
  return null;
}

export function detectAgentsOverrideShadow(
  targetPath: string,
  options: AgentsOverrideSearchOptions = {},
): AgentsOverrideShadowResult {
  const caseInsensitive = options.caseInsensitive ?? defaultCaseInsensitive();
  const base = basename(targetPath);
  const isAgentsMd = caseInsensitive ? base.toLowerCase() === AGENTS_FILENAME.toLowerCase() : base === AGENTS_FILENAME;
  if (!isAgentsMd) return { shadowed: false, shadowedByPath: null, scope: null, searchedDirs: [] };

  const ignoreEmptyOverride = options.ignoreEmptyOverride ?? false;
  const startDir = resolve(dirname(targetPath));
  const stopBoundary = options.stopDir ?? options.projectRoot ?? null;
  const candidateStop = stopBoundary ? resolve(stopBoundary) : null;
  const resolvedStop = candidateStop !== null && isAncestorDir(candidateStop, startDir, caseInsensitive) ? candidateStop : null;
  const resolvedHome = options.userHomeDir !== undefined
    ? (options.userHomeDir ? resolve(options.userHomeDir) : null)
    : resolve(homedir());

  const searchedDirs: string[] = [];
  let cursor = startDir;
  for (let depth = 0; depth < 128; depth += 1) {
    searchedDirs.push(cursor);
    const hit = findOverrideInDirectory(cursor, caseInsensitive, ignoreEmptyOverride, options.existingFiles);
    if (hit !== null) {
      return { shadowed: true, shadowedByPath: hit, scope: depth === 0 ? "same-dir" : "ancestor", searchedDirs };
    }
    const cursorKey = normalizeRootKey(cursor, caseInsensitive);
    if (resolvedStop !== null && cursorKey === normalizeRootKey(resolvedStop, caseInsensitive)) break;
    if (resolvedStop === null && options.existingFiles === undefined && existsSync(join(cursor, ".git"))) break;
    if (resolvedStop === null && resolvedHome !== null && cursorKey === normalizeRootKey(resolvedHome, caseInsensitive)) break;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return { shadowed: false, shadowedByPath: null, scope: null, searchedDirs };
}
