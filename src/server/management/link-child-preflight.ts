import { SSH_MAX_OUTPUT_BYTES, boundHint, sshFailureHint } from "../../link/ssh-runner";

// Home enrollment reads one Child command before it may restart that Child: `ocx config show
// --json`, for the effective `port`, `runtimeRole` and (ephemeral) `ephemeralChild` fields.
export const CHILD_PREFLIGHT_MAX_OUTPUT_BYTES = SSH_MAX_OUTPUT_BYTES;

export const CHILD_CONFIG_TOO_LARGE_MESSAGE = "The Child configuration is too large for the Remote Link preflight.";

/** The operator-facing hint for a Child whose config output exceeded even the raised cap. */
export const CHILD_CONFIG_TOO_LARGE_HINT =
  `ocx config show --json on the Child exceeded ${CHILD_PREFLIGHT_MAX_OUTPUT_BYTES} bytes; trim the Child's saved configuration and retry`;

export function childConfigFailureHint(result: { code: number; stderr: string }): string {
  if (result.code !== 0) return sshFailureHint(result.stderr) ?? `ocx config show --json exited ${result.code} on the Child`;
  return "ocx config show --json on the Child did not print a configuration with a valid port";
}

/** Why a full Child cannot be enrolled as it stands, and the Child command that fixes it. */
export function childRoleRefusalHint(runtimeRole: unknown): string {
  return runtimeRole === "client"
    ? "Still linked (runtimeRole client). Home: ocx link operations --json. Child: ocx connect status --json, then ocx disconnect --expect-link <id> and ocx restart."
    : `The Child is a Hub (config runtimeRole ${runtimeRole === "hub" ? "hub" : "unknown"}). On the Child run: ocx hub disable, then retry.`;
}

const RELEASE_VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,64})?(?:\+[0-9A-Za-z.-]{1,64})?$/;

export function childHealthVersion(health: unknown): string | null {
  if (!health || typeof health !== "object" || Array.isArray(health)) return null;
  const version = (health as Record<string, unknown>).version;
  return typeof version === "string" && RELEASE_VERSION.test(version) ? version : null;
}

/**
 * Two builds of one release are the same release: build metadata does not take part in the
 * comparison, so an install never refuses itself over how it was built.
 */
export function sameChildRelease(running: string, installed: string): boolean {
  const release = (version: string) => version.split("+", 1)[0];
  return release(running) === release(installed);
}

const CHILD_RUNTIME_MISMATCH_FALLBACK_HINT = "The Child's running OpenCodex is not its installed ocx. On the Child run: ocx service restart (or ocx restart), then retry.";

/**
 * A Child proxy that is not the installed ocx is usually one another install left running (a
 * service from an older global install). Its restart after enrollment fails, so this is refused
 * before the Home issues a key (#9359). Kept under the 160 code point cap: versions too long to
 * fit beside the command are left out rather than letting a bound cut the command off.
 */
export function childRuntimeMismatchHint(running: string, installed: string): string {
  const hint = `The Child runs OpenCodex ${running} but its installed ocx is ${installed}. On the Child run: ocx service restart (or ocx restart), then retry.`;
  return Array.from(hint).length <= 160 ? hint : CHILD_RUNTIME_MISMATCH_FALLBACK_HINT;
}

export function childHealthRefusalHint(health: unknown, port: number): string {
  const body = health && typeof health === "object" && !Array.isArray(health) ? health as Record<string, unknown> : null;
  if (!body || body.service !== "opencodex") {
    return `No OpenCodex answered /healthz on the Child's port ${port}. On the Child run: ocx start (or ocx service start).`;
  }
  if (body.port !== port) {
    const seen = typeof body.port === "number" ? String(body.port) : "another port";
    return `The Child's runtime answers as port ${seen} but its config port is ${port}. On the Child run: ocx restart.`;
  }
  if (body.role === "client") {
    return `The Child still serves a client runtime (/healthz role client on port ${port}). On the Child run: ocx restart.`;
  }
  if (body.role !== undefined && body.role !== "standalone") {
    return `The Child serves a Hub runtime (/healthz role hub on port ${port}). On the Child run: ocx hub disable, then ocx restart.`;
  }
  return `The Child's runtime advertises no restart capability v1 on port ${port}. Update OpenCodex on the Child, then run: ocx restart.`;
}


/** `ocx config validate --json` prints one small object; this bounds a misbehaving Child. */
export const CHILD_CONFIG_VALIDATE_MAX_OUTPUT_BYTES = 16 * 1024;

/** The validation reason a full `ocx` Child gives for its own saved configuration, or undefined. */
export function childConfigValidationHint(result: { code: number; stdout: string }): string | undefined {
  if (result.code === 0) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(result.stdout); } catch { return undefined; }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const { ok, error } = parsed as { ok?: unknown; error?: unknown };
  if (ok !== false || typeof error !== "string") return undefined;
  return boundHint(`Child config is invalid: ${error}`);
}

/**
 * The hint for an unreadable Child configuration: the Child's own validation reason when `config
 * show` failed and `config validate` can name it, otherwise `childConfigFailureHint`. The
 * extra command runs only on this failure path and is read-only on the Child.
 */
export async function childConfigFailureReason(
  configured: { code: number; stderr: string },
  validate: () => Promise<{ code: number; stdout: string }>,
): Promise<string> {
  if (configured.code !== 0) {
    try {
      const reason = childConfigValidationHint(await validate());
      if (reason) return reason;
    } catch {
      // A timeout or transport failure here must not mask the config show reason.
    }
  }
  return childConfigFailureHint(configured);
}
