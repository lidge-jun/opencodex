/**
 * Replant: the update an ephemeral ocx-child takes (D10). An ocx-child's --version is the 2.98.0 protocol constant, so a
 * build is told apart by the SHA-256 of its managed binary, never by a version. The Home plants its own build for the
 * Child's platform over the link's pinned SSH channel, through the same size and digest checks as the first plant
 * (POSIX_PLANT_SCRIPT in remote-plant.ts), and restarts the relay through the new binary.
 *
 * POSIX only. Only the managed copy at ~/.cache/opencodex/bin/ocx-child is ever replaced; a copy at ~/.local/bin, which
 * the gated scripts select first, makes the probe answer unmanaged and nothing is sent. Remote text is reduced to
 * closed markers and exit codes here and is never stored or echoed.
 */
import { PLANT_HASH_TOOL_UNAVAILABLE_MARKER } from "./remote-plant";

export const REPLANT_PROBE_TIMEOUT_MS = 30_000;
/** Upload of at most 32 MiB, digest, --version, the identity sync, swap, restart and, on failure, the rollback restart. */
export const REPLANT_TIMEOUT_MS = 240_000;

/** Exit codes of POSIX_REPLANT_SCRIPT. Anything else (1, 125, a signal) changed nothing the script could not restore. */
export const REPLANT_EXIT = Object.freeze({ ok: 0, failed: 1, hashTool: 3, rolledBack: 4, identityChanged: 5, relayDown: 6, changed: 7 });

const MANAGED_PATHS = "\"$HOME/.cache\" \"$HOME/.cache/opencodex\" \"$HOME/.cache/opencodex/bin\" \"$HOME/.cache/opencodex/bin/ocx-child\"";
const SHA_OF = (target: string, variable: string, otherwise: string): string[] => [
  "if command -v sha256sum >/dev/null 2>&1; then " + variable + "=$(sha256sum \"" + target + "\" | awk '{print tolower($1)}')",
  "elif command -v shasum >/dev/null 2>&1; then " + variable + "=$(shasum -a 256 \"" + target + "\" | awk '{print tolower($1)}')",
  "elif command -v openssl >/dev/null 2>&1; then " + variable + "=$(openssl dgst -sha256 \"" + target + "\" | awk '{print tolower($NF)}')",
  "else " + otherwise + "; fi",
];
/**
 * relay_serves BIN: BIN's status --json reports a running relay of link $link, and on Linux that relay's executable is
 * $dest itself (a relay still running a replaced binary shows "<path> (deleted)"). Elsewhere running and the link suffice.
 */
const RELAY_SERVES = [
  "relay_serves() {",
  "  out=$(\"$1\" status --json 2>/dev/null | tr -d ' \\n\\r\\t') || return 1",
  "  case \"$out\" in *'\"running\":true'*) ;; *) return 1;; esac",
  "  case \"$out\" in *\"\\\"linkId\\\":\\\"$link\\\"\"*) ;; *) return 1;; esac",
  "  pid=$(printf '%s' \"$out\" | sed -n 's/.*\"pid\":\\([0-9][0-9]*\\).*/\\1/p')",
  "  if [ -n \"$pid\" ] && [ -r \"/proc/$pid/exe\" ]; then [ \"$(readlink \"/proc/$pid/exe\" 2>/dev/null)\" = \"$(cd \"$(dirname \"$dest\")\" 2>/dev/null && pwd -P)/ocx-child\" ] || return 1; fi",
  "  return 0",
  "}",
];

/** Read-only: the machine, then the managed binary's SHA-256 and whether a relay of the link serves from it. Exit 0. */
export const POSIX_REPLANT_PROBE_SCRIPT = [
  "case \"$(uname -s 2>/dev/null)\" in Windows*|MSYS*|MINGW*|CYGWIN*) exit 125;; esac",
  "link=$1",
  "dest=\"$HOME/.cache/opencodex/bin/ocx-child\"",
  ...RELAY_SERVES,
  "printf 'ocx-replant:uname:%s:%s\\n' \"$(uname -s 2>/dev/null)\" \"$(uname -m 2>/dev/null)\"",
  "for p in " + MANAGED_PATHS + "; do",
  "  if [ -L \"$p\" ]; then printf 'ocx-replant:unmanaged\\n'; exit 0; fi",
  "done",
  // The gated scripts run this copy before the managed one, so replacing the managed one would change nothing.
  "if [ -x \"$HOME/.local/bin/ocx-child\" ]; then printf 'ocx-replant:unmanaged\\n'; exit 0; fi",
  "if [ ! -f \"$dest\" ]; then printf 'ocx-replant:missing\\n'; exit 0; fi",
  ...SHA_OF("$dest", "sha", "printf 'ocx-replant:no-hash\\n'; exit 0"),
  "printf 'ocx-replant:sha256:%s\\n' \"$sha\"",
  "if [ -x \"$dest\" ] && relay_serves \"$dest\"; then printf 'ocx-replant:relay:serving\\n'; else printf 'ocx-replant:relay:down\\n'; fi",
  "exit 0",
].join("\n");

/**
 * Arguments: size, SHA-256 of the new build, the link id, and the SHA-256 the probe read. See REPLANT_EXIT.
 * The new build passes its own --version before anything changes. Right before the swap the running binary proves the
 * link with sync --expect-link (under its lifecycle lock), and the managed binary must still be the one probed with no
 * ~/.local/bin copy in front of it. The previous binary is kept beside it until a relay of this link serves from the new
 * one; if none does, the previous binary is put back and restarted.
 */
export const POSIX_REPLANT_SCRIPT = [
  "case \"$(uname -s 2>/dev/null)\" in Windows*|MSYS*|MINGW*|CYGWIN*) exit 125;; esac",
  "umask 077",
  "expected_bytes=$1",
  "expected_sha=$2",
  "link=$3",
  "previous_sha=$4",
  "dest=\"$HOME/.cache/opencodex/bin/ocx-child\"",
  "prev=\"$HOME/.cache/opencodex/bin/.ocx-child.prev\"",
  ...RELAY_SERVES,
  "for p in " + MANAGED_PATHS + " \"$prev\"; do",
  "  if [ -L \"$p\" ]; then printf 'Refusing symlink in managed plant path: %s\\n' \"$p\" >&2; exit 1; fi",
  "done",
  "if [ ! -f \"$dest\" ]; then printf 'No managed ocx-child to replace\\n' >&2; exit 1; fi",
  "tmp=\"$HOME/.cache/opencodex/bin/.ocx-child.tmp.$$\"",
  "trap 'rm -f \"$tmp\"' EXIT HUP INT TERM",
  "cat > \"$tmp\" || exit 1",
  "actual_bytes=$(wc -c < \"$tmp\" | awk '{print $1}') || exit 1",
  "if [ \"$actual_bytes\" != \"$expected_bytes\" ]; then printf 'Replacement size mismatch\\n' >&2; exit 1; fi",
  ...SHA_OF("$tmp", "actual_sha", "printf '" + PLANT_HASH_TOOL_UNAVAILABLE_MARKER + "\\n' >&2; exit 3"),
  "if [ \"$actual_sha\" != \"$expected_sha\" ]; then printf 'Replacement SHA-256 mismatch\\n' >&2; exit 1; fi",
  "chmod 0700 \"$tmp\" || exit 1",
  "if ! \"$tmp\" --version >/dev/null 2>&1; then printf 'Replacement ocx-child failed --version verification\\n' >&2; exit 1; fi",
  "if [ -x \"$HOME/.local/bin/ocx-child\" ]; then exit 7; fi",
  ...SHA_OF("$dest", "current_sha", "exit 3"),
  "if [ \"$current_sha\" != \"$previous_sha\" ]; then exit 7; fi",
  "if ! \"$dest\" sync --expect-link \"$link\" --json >/dev/null 2>&1; then exit 5; fi",
  "cp -p \"$dest\" \"$prev\" || exit 1",
  "mv -f \"$tmp\" \"$dest\" || { rm -f \"$prev\"; exit 1; }",
  "trap - EXIT HUP INT TERM",
  "if \"$dest\" restart >/dev/null 2>&1 && relay_serves \"$dest\"; then rm -f \"$prev\"; exit 0; fi",
  "mv -f \"$prev\" \"$dest\" || exit 6",
  "if \"$dest\" restart >/dev/null 2>&1 && relay_serves \"$dest\"; then exit 4; fi",
  "exit 6",
].join("\n");

const SHA256 = /^[0-9a-f]{64}$/;
const LINK_ID = /^lnk_[0-9a-f]{16}$/;
const ARCH = /^[A-Za-z0-9_.-]{1,32}:[A-Za-z0-9_.-]{1,32}$/;

export function remoteReplantProbeArgv(linkId: string): string[] {
  if (!LINK_ID.test(linkId)) throw new Error("invalid link id for ocx-child replant");
  return ["sh", "-c", POSIX_REPLANT_PROBE_SCRIPT, "ocx-replant-probe", linkId];
}

export function remoteReplantArgv(input: { bytes: number; sha256: string; linkId: string; previousSha256: string }): string[] {
  if (!Number.isSafeInteger(input.bytes) || input.bytes <= 0 || input.bytes > 32 * 1024 * 1024) throw new Error("invalid expectedBytes for ocx-child replant");
  if (!SHA256.test(input.sha256) || !SHA256.test(input.previousSha256)) throw new Error("invalid SHA-256 for ocx-child replant");
  if (!LINK_ID.test(input.linkId)) throw new Error("invalid link id for ocx-child replant");
  return ["sh", "-c", POSIX_REPLANT_SCRIPT, "ocx-replant", String(input.bytes), input.sha256, input.linkId, input.previousSha256];
}

export type ReplantProbe =
  | { state: "present"; rawArch: string; sha256: string; serving: boolean }
  | { state: "unmanaged" | "missing" | "no-hash"; rawArch: string };

/** Exactly one machine line and one verdict (a present binary also one relay line); login-shell noise is ignored. */
export function parseReplantProbe(stdout: string): ReplantProbe | null {
  const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith("ocx-replant:"));
  const take = (prefix: string) => lines.filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length));
  const arches = take("ocx-replant:uname:"), relays = take("ocx-replant:relay:");
  const verdicts = lines.filter(line => !line.startsWith("ocx-replant:uname:") && !line.startsWith("ocx-replant:relay:"));
  if (arches.length !== 1 || !ARCH.test(arches[0]!) || verdicts.length !== 1) return null;
  const rawArch = arches[0]!;
  const verdict = verdicts[0]!.slice("ocx-replant:".length);
  if (verdict === "unmanaged" || verdict === "missing" || verdict === "no-hash") return relays.length === 0 ? { state: verdict, rawArch } : null;
  if (!verdict.startsWith("sha256:") || !SHA256.test(verdict.slice("sha256:".length))) return null;
  if (relays.length !== 1 || (relays[0] !== "serving" && relays[0] !== "down")) return null;
  return { state: "present", rawArch, sha256: verdict.slice("sha256:".length), serving: relays[0] === "serving" };
}
