// Bun has already loaded project settings by the time our entrypoint runs. Confirm an
// explicit 1 against the OS environment without reading any other values, so a project .env
// cannot lift a restriction the operator saved.
function inheritedAllow(key: string): boolean {
  if (process.env[key] !== "1") return false;
  try {
    const { dlopen, read } = require("bun:ffi") as typeof import("bun:ffi");
    if (process.platform === "win32") {
      const kernel = dlopen("kernel32.dll", {
        GetEnvironmentVariableW: { args: ["buffer", "buffer", "u32"], returns: "u32" },
      });
      try {
        const value = new Uint16Array(2);
        const length = kernel.symbols.GetEnvironmentVariableW(Buffer.from(key + "\0", "utf16le"), value, value.length);
        return length === 1 && value[0] === 0x31;
      } finally {
        kernel.close();
      }
    }
    if (process.platform !== "linux" && process.platform !== "darwin") return false;
    const open = (path: string) => dlopen(path, { getenv: { args: ["buffer"], returns: "ptr" } });
    let libc: ReturnType<typeof open>;
    try {
      libc = open(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6");
    } catch {
      if (process.platform !== "linux") return false;
      libc = open(process.arch === "x64" ? "/lib/ld-musl-x86_64.so.1" : "/lib/ld-musl-aarch64.so.1");
    }
    try {
      const value = libc.symbols.getenv(Buffer.from(key + "\0"));
      return !!value && read.u8(value, 0) === 0x31 && read.u8(value, 1) === 0;
    } finally {
      libc.close();
    }
  } catch {
    // An unavailable native reader cannot establish an explicit choice.
    return false;
  }
}

export function acpDelegationOverride(key: string): boolean | undefined {
  return process.env[key] === "0" ? false : inheritedAllow(key) ? true : undefined;
}

/**
 * Process-level override of the provider row's `restrictToLocalInteractive` setting:
 * `false` for `OCX_AGY_ACP_DELEGATION=0` (restrict), `true` for an inherited `1` (allow), and
 * `undefined` for any other value, which leaves the decision to the saved setting.
 */
export const AGY_ACP_DELEGATION = acpDelegationOverride("OCX_AGY_ACP_DELEGATION");
export const VIBE_ACP_DELEGATION = acpDelegationOverride("OCX_VIBE_ACP_DELEGATION");
