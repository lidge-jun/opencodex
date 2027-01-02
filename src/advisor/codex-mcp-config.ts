import { clientWriteRefusal } from "../features/kill-switches";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { defaultCodexHome } from "../codex/home";
import { findAdvisorTableBlocks } from "../codex/injected-marker";
import { readBoundedCodexConfig } from "../codex/inject/bounded-config-reader";
import {
  assertConfigWriteDestination,
  configWriteLockFailureMessage,
  ConfigWriteContentChanged,
  publishConfigWrite,
  withConfigWriteLock,
} from "../codex/config-write-lock";
import { settleCodexChangeBeforeEdit } from "../codex/change-record";
import { encodeBasicString } from "../codex/prompt-layers/encoding";
import { dominantEol } from "../codex/prompt-layers/toml-edit";
import { parseTomlWithWideIntegers, rootAssignmentKey, rootSourceLines } from "../codex/toml-source-lines";
import { atomicWriteFileNoFollowUnclaimed } from "../config/atomic-write";
import { isPlainObject } from "../lib/plain-data";

type Toml = Record<string, unknown>;
type Registration = { command: string; args: string[]; env: Record<string, string> };
type ManagedRegistration = Registration & { cwd: string };
type ManagedRecord = { configPath: string; entry: string };
type EditResult = ({ ok: true } | { ok: false; error: string }) & { changed: boolean };
type RecordedEdit = EditResult & { record?: ManagedRecord };

export const CODEX_ADVISOR_MARKER = "# ocx-managed:advisor-codex-mcp:v1";
const MAX_CONFIG_BYTES = 1024 * 1024;

export function codexAdvisorPaths(home: string, env: NodeJS.ProcessEnv, explicitHome: boolean) {
  const customHome = env.CODEX_HOME?.trim();
  const rootDir = customHome === "~"
    ? resolve(home)
    : customHome?.match(/^~[/\\]/)
      ? resolve(home, customHome.slice(2))
      : customHome ? resolve(customHome) : explicitHome ? join(home, ".codex") : defaultCodexHome({ env });
  return { rootDir, mcpConfigPath: join(rootDir, "config.toml"), sharedWithRouting: false };
}

function readConfig(path: string): string | null {
  return readBoundedCodexConfig(path, { strictUtf8: true });
}

function parse(content: string): Toml {
  try {
    return parseTomlWithWideIntegers(content.replace(/^\ufeff/, ""));
  } catch {
    throw new Error("Codex config.toml could not be parsed safely. Review the registration with codex mcp get opencodex-advisor.");
  }
}

function table(value: unknown): Toml | undefined {
  return isPlainObject(value) ? value : undefined;
}

function serverEntry(doc: Toml, name: string) {
  const servers = table(doc.mcp_servers);
  if (!servers && Object.hasOwn(doc, "mcp_servers")) {
    throw new Error("Codex config.toml requires mcp_servers to be a table of named servers.");
  }
  return servers && Object.hasOwn(servers, name) ? servers[name] : undefined;
}

export function inspectCodexAdvisorRegistration(configPath: string, name: string, owner: string): {
  mounted: boolean;
  unreadable: boolean;
  registrationOwner?: "opencodex" | "operator";
  record?: ManagedRecord;
} {
  try {
    const content = readConfig(configPath);
    if (content === null) return { mounted: false, unreadable: false };
    const entry = serverEntry(parse(content), name);
    if (!table(entry)) return { mounted: false, unreadable: entry !== undefined };
    const managed = ownedBlock(content, realpathSync.native(configPath), owner, name, entry);
    return managed
      ? { mounted: true, unreadable: false, registrationOwner: "opencodex", record: managed.record }
      : { mounted: true, unreadable: false, registrationOwner: "operator" };
  } catch {
    return { mounted: false, unreadable: true };
  }
}

function unrelatedConfig(doc: Toml, name: string): Toml {
  const result = { ...doc };
  const servers = table(doc.mcp_servers);
  if (servers) {
    const remaining = { ...servers };
    delete remaining[name];
    if (Object.keys(remaining).length) result.mcp_servers = remaining;
    else delete result.mcp_servers;
  }
  return result;
}

function digest(configPath: string, owner: string, separator: string, body: string): string {
  return createHash("sha256").update(JSON.stringify([configPath, owner, separator, body])).digest("hex");
}

function ownedBlock(content: string, configPath: string, owner: string, name: string, entry: unknown) {
  const blocks = findAdvisorTableBlocks(content);
  if (blocks.length !== 1) return undefined;
  const { start, end, bodyStart, bodyEnd, separator, digest: hash } = blocks[0]!;
  const body = content.slice(bodyStart, bodyEnd);
  if (hash !== digest(configPath, owner, separator ? "1" : "0", body)) return undefined;
  if (!isDeepStrictEqual(serverEntry(parse(body), name), entry)) return undefined;
  const prefix = content.slice(0, start);
  return {
    record: { configPath, entry: hash },
    start,
    end,
    separator,
    // At EOF undo the extra line break needed to append to an unterminated line.
    removalStart: separator && end === content.length && prefix.endsWith("\n")
      ? start - (prefix.endsWith("\r\n") ? 2 : 1) : start,
  };
}

function makeBlock(name: string, registration: ManagedRegistration, eol: string, configPath: string, owner: string, separator: string) {
  // Windows paths and shell-looking argv remain individual TOML strings.
  const string = (value: string) => {
    if (/[\x00-\x1f\x7f]/.test(value)) throw new Error("Advisor launcher values contain unsupported control characters");
    return encodeBasicString(value);
  };
  const env = Object.entries(registration.env).map(([key, value]) => `${string(key)} = ${string(value)}`);
  const body = [
    `[mcp_servers.${string(name)}]`,
    `command = ${string(registration.command)}`,
    `args = [${registration.args.map(string).join(", ")}]`,
    `cwd = ${string(registration.cwd)}`,
    `env = { ${env.join(", ")} }`,
    "",
  ].join(eol);
  const entry = digest(configPath, owner, separator, body);
  return { record: { configPath, entry }, text: `${CODEX_ADVISOR_MARKER} ${separator} ${entry}${eol}${body}${CODEX_ADVISOR_MARKER} end${eol}` };
}

export function syncCodexAdvisorRegistration(
  configPath: string, name: string, owner: string, launcher?: Registration, cleanupDigest?: string,
): EditResult {
  // A registration receipt is private to the ownership ledger. Keep the existing
  // result shape for callers that only need the edit outcome.
  const { record: _record, ...result } = syncCodexAdvisorRegistrationWithRecord(
    configPath, name, owner, launcher, cleanupDigest,
  );
  return result;
}

export function syncCodexAdvisorRegistrationWithRecord(
  configPath: string, name: string, owner: string, launcher?: Registration, cleanupDigest?: string,
): RecordedEdit {
  let published = false;
  let publishedRecord: ManagedRecord | undefined;
  try {
    const locked = withConfigWriteLock(configPath, (held): RecordedEdit => {
      const canonical = assertConfigWriteDestination(configPath, held);
      const unsettled = settleCodexChangeBeforeEdit(held);
      const original = readConfig(canonical);
      const content = original ?? "";
      const before = parse(content);
      const current = serverEntry(before, name);
      const owned = current === undefined ? undefined : ownedBlock(content, canonical, owner, name, current);
      // A queued cleanup belongs to one specific publication, even if a symlink was
      // redirected or another managed registration has since taken its place.
      if (cleanupDigest !== undefined) {
        if (current !== undefined && !table(current)) throw new Error("Invalid Codex Advisor registration.");
        if (configPath !== canonical || owned?.record.entry !== cleanupDigest) return { ok: true, changed: false };
      }
      // Dotfiles-managed configs may live outside the client home. Bind the edit
      // to the canonical file, but launch the helper in the canonical Codex home.
      const registration = launcher && { ...launcher, cwd: realpathSync.native(dirname(configPath)) };
      if (!registration && !owned) return { ok: true, changed: false };
      if (registration && current !== undefined && !owned) {
        return isDeepStrictEqual(current, registration) || isDeepStrictEqual(current, launcher)
          ? { ok: true, changed: false }
          : { ok: false, changed: false, error: "Codex already has an operator-owned opencodex-advisor registration. Review it with codex mcp get opencodex-advisor." };
      }
      if (registration && owned && isDeepStrictEqual(current, registration)) {
        return { ok: true, changed: false, record: owned.record };
      }

      // A root inline table is closed in TOML. Adding a separate child header
      // would redefine it, and expanding it would rewrite operator-owned text.
      if (registration && table(before.mcp_servers)) {
        const { lines, rootEnd } = rootSourceLines(content);
        if (lines.slice(0, rootEnd).some(line => line.structural && rootAssignmentKey(line.text) === "mcp_servers")) {
          return { ok: false, changed: false, error: "Codex Advisor cannot add a server to an inline mcp_servers table. Use [mcp_servers] table syntax to enable managed registration." };
        }
      }

      const eol = dominantEol(content);
      const alreadyTerminated = content === "" || content === "\ufeff" || content.endsWith("\n");
      const separator = owned?.separator ?? !alreadyTerminated;
      const block = registration && makeBlock(name, registration, eol, canonical, owner, separator ? "1" : "0");
      const next = block
        ? content.slice(0, owned?.start ?? content.length)
          + (!owned && separator ? eol : "")
          + block.text
          + (owned ? content.slice(owned.end) : "")
        : content.slice(0, owned!.removalStart) + content.slice(owned!.end);
      if (Buffer.byteLength(next) > MAX_CONFIG_BYTES) throw new Error("Codex config.toml would exceed its safe size");
      const after = parse(next);
      if (!isDeepStrictEqual(unrelatedConfig(before, name), unrelatedConfig(after, name))
        || !isDeepStrictEqual(serverEntry(after, name), registration)) {
        throw new Error("The Codex Advisor edit would affect unrelated configuration");
      }
      const off = registration ? clientWriteRefusal() : null;
      if (unsettled ?? off) return { ok: false, changed: false, error: (unsettled ?? off)! };
      publishConfigWrite(configPath, held, (destination, hooks) => atomicWriteFileNoFollowUnclaimed(destination, next, {
        ...hooks,
        validateBeforeRename: (path) => {
          hooks.validateBeforeRename?.(path);
          if (readConfig(path) !== original) throw new ConfigWriteContentChanged();
        },
        afterRename: (path) => {
          published = true;
          publishedRecord = block?.record;
          hooks.afterRename?.(path);
        },
      }));
      if (readConfig(canonical) !== next) {
        throw new Error("Readback differs from the requested Advisor configuration");
      }
      return { ok: true, changed: true, ...(block && { record: block.record }) };
    });
    if (!locked.ok) {
      if (!launcher && locked.error === "missing-parent") return { ok: true, changed: false };
      return { ok: false, changed: false, error: configWriteLockFailureMessage(locked) };
    }
    return locked.value;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, changed: published, ...(publishedRecord && { record: publishedRecord }),
      error: published ? `Codex config.toml was written, but verification failed. ${message}` : message };
  }
}
