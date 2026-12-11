import { describe, expect, test } from "bun:test";
import { computeVersionSkew } from "../../src/cli/version-skew";
import {
  desktopBundleCli,
  withDesktopSkewRemedy,
  type DesktopSkewContext,
} from "../../src/cli/desktop-runtime-skew";

const WIN = {
  ocx: "E:\\APP\\opencodex\\ocx.exe",
  desktop: "E:\\APP\\opencodex\\opencodex-desktop.exe",
  platform: "win32" as const,
};
const OCX = '& "E:\\APP\\opencodex\\ocx.exe"';
const NPM_BUN = "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@bitkyc08\\opencodex\\node_modules\\bun\\bin\\bun.exe";
const NPM_CLI = "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@bitkyc08\\opencodex\\src\\cli\\index.ts";

function state(overrides: Record<string, unknown> = {}) {
  return {
    kind: "state" as const,
    revision: 3,
    needsRepair: false,
    state: { version: 2 as const, codexHome: "C:\\c", opencodexHome: "C:\\o", backend: "scheduler" as const, bunPath: NPM_BUN, cliPath: NPM_CLI, ...overrides },
  };
}

function ctx(overrides: Partial<DesktopSkewContext> = {}): DesktopSkewContext {
  return {
    bundle: WIN,
    liveSource: "runtime",
    ownership: { kind: "none", revision: 3 },
    service: state(),
    supervision: { kind: "none" },
    ...overrides,
  };
}

const cliNewer = () => computeVersionSkew("2.100.5", "2.100.3");

describe("Desktop runtime skew remedy (#8938)", () => {
  test("a Windows scheduler service on the npm runtime is moved onto this app's runtime", () => {
    const skew = withDesktopSkewRemedy(cliNewer(), ctx());
    expect(skew.relation).toBe("cli-newer");
    expect(skew.remedy).toBe(OCX + " service install");
    expect(skew.warning).toContain(OCX + " service install");
    expect(skew.warning).toContain("falls back to the package runtime");
    expect(skew.warning).toContain("next sign-in");
  });

  test("elsewhere an npm-runtime service names the exact-version update of that package, then its restart", () => {
    const skew = withDesktopSkewRemedy(cliNewer(), ctx({
      bundle: { ocx: "/usr/bin/ocx", desktop: "/usr/bin/opencodex-desktop", platform: "linux" },
      service: state({ backend: undefined }),
    }));
    expect(skew.relation).toBe("cli-newer");
    expect(skew.remedy).toBe("OCX_NO_DESKTOP_HANDOFF=1 opencodex update --yes --json --version 2.100.5");
    expect(skew.warning).toContain("2.100.5");
    expect(skew.warning).toContain("2.100.3");
    expect(skew.warning).toContain("opencodex update --yes --json --version 2.100.5");
    expect(skew.warning).toContain('unless its result shows both "applied":true and "healthy":true');
    // macOS and Linux hand service verbs to the Desktop's ocx, including the service repair a
    // successful update runs; both the update and the restart have to stay with the package.
    expect(skew.warning).toContain("with: OCX_NO_DESKTOP_HANDOFF=1 opencodex update --yes --json --version 2.100.5 (");
    expect(skew.warning).toContain("run: OCX_NO_DESKTOP_HANDOFF=1 opencodex service restart)");
    // Windows hands off by PATH only, where `opencodex` is never the Desktop's command.
    const native = withDesktopSkewRemedy(cliNewer(), ctx({ service: state({ backend: "native" }) }));
    expect(native.remedy).toBe("opencodex update --yes --json --version 2.100.5");
    expect(native.warning).toContain("run: opencodex service restart)");
    expect(native.warning).not.toContain("OCX_NO_DESKTOP_HANDOFF");
    expect(skew.warning).toContain("next sign-in");
    // The shell's refusal detail says it did not attach; the warning also sits beside an offered takeover.
    expect(skew.warning).not.toContain("did not attach");
    expect(skew.warning).not.toContain("service install");
  });

  test("a native (WinSW) npm service gets the same package remedy", () => {
    const skew = withDesktopSkewRemedy(cliNewer(), ctx({ service: state({ backend: "native" }) }));
    expect(skew.remedy).toBe("opencodex update --yes --json --version 2.100.5");
  });

  test("a service already on this app's runtime only needs a restart", () => {
    const skew = withDesktopSkewRemedy(cliNewer(), ctx({ service: state({ bunPath: "e:\\app\\OPENCODEX\\ocx.exe", cliPath: null }) }));
    expect(skew.remedy).toBe(OCX + " service restart");
    expect(skew.warning).toContain(OCX + " service restart");
    // The call operator is PowerShell syntax; cmd.exe rejects it.
    expect(skew.warning.endsWith(" Run that command in PowerShell.")).toBe(true);
    const posix = withDesktopSkewRemedy(cliNewer(), ctx({
      bundle: { ocx: "/usr/bin/ocx", desktop: "/usr/bin/opencodex-desktop", platform: "linux" },
      service: state({ bunPath: "/usr/bin/ocx", cliPath: null }),
    }));
    expect(posix.warning).not.toContain("PowerShell");
  });

  test("a service on some other standalone executable has no command this app can name", () => {
    const plain = cliNewer();
    expect(withDesktopSkewRemedy(plain, ctx({ service: state({ bunPath: "D:\\tools\\ocx.exe", cliPath: null }) }))).toBe(plain);
  });

  test("no service: stop the runtime and let this app start its own", () => {
    const skew = withDesktopSkewRemedy(cliNewer(), ctx({ service: { kind: "none", revision: 0, needsRepair: false } }));
    expect(skew.remedy).toBe(OCX + " stop");
    expect(skew.warning).toContain("Retry");
  });

  test("a runtime another process of this installation supervises means quitting that app; another installation's is not this app's", () => {
    const supervised = withDesktopSkewRemedy(cliNewer(), ctx({
      supervision: { kind: "desktop", runtimePid: 7, supervisorPid: 6, app: "e:\\app\\opencodex\\OpenCodex-Desktop.exe", proxy: WIN.ocx },
    }));
    // ocx stop would lose a race with that app's restart backoff.
    expect(supervised.remedy).toBe("Quit");
    expect(supervised.warning).toContain("Choose Quit in that app's tray menu");
    expect(supervised.warning).toContain("Retry");
    expect(supervised.warning).not.toContain(OCX + " stop");
    const plain = cliNewer();
    // Another installation's Desktop supervises it: nothing this app can run fixes that.
    expect(withDesktopSkewRemedy(plain, ctx({
      supervision: { kind: "desktop", runtimePid: 7, supervisorPid: 6, app: "C:\\Other\\opencodex-desktop.exe", proxy: "C:\\Other\\ocx.exe" },
    }))).toBe(plain);
  });

  test("a desktop-owned record names stop only when no service is registered", () => {
    const owned = { kind: "owned" as const, revision: 4, ownership: { owner: "desktop", installId: "i", consentGeneration: 1 } };
    const plain = cliNewer();
    // The service verbs refuse a foreign owner and the package updater refuses a Desktop-owned runtime.
    expect(withDesktopSkewRemedy(plain, ctx({ ownership: owned }))).toBe(plain);
    expect(withDesktopSkewRemedy(plain, ctx({ ownership: owned, service: state({ bunPath: WIN.ocx, cliPath: null }) }))).toBe(plain);
    expect(withDesktopSkewRemedy(plain, ctx({ ownership: owned, service: { kind: "none", revision: 0, needsRepair: false } })).remedy)
      .toBe(OCX + " stop");
  });

  test("unknown supervision names no command for an older runtime, but a newer one still asks for an app update", () => {
    const plain = cliNewer();
    for (const supervision of [undefined, { kind: "unknown" as const, reason: "probe-failed", desktopSeen: false }, { kind: "unsupported" as const }]) {
      expect(withDesktopSkewRemedy(plain, ctx({ supervision }))).toBe(plain);
      expect(withDesktopSkewRemedy(computeVersionSkew("2.100.3", "2.100.5"), ctx({ supervision })).remedy).toBe("Check for Updates…");
    }
  });

  test("a newer runtime asks for a Desktop update", () => {
    const skew = withDesktopSkewRemedy(computeVersionSkew("2.100.3", "2.100.5"), ctx());
    expect(skew.relation).toBe("proxy-newer");
    expect(skew.remedy).toBe("Check for Updates…");
    expect(skew.warning).toContain("Check for Updates… in the OpenCodex tray menu");
    expect(skew.warning).toContain(OCX + " update --desktop");
    const mac = withDesktopSkewRemedy(computeVersionSkew("2.100.3", "2.100.5"), ctx({
      bundle: { ocx: "/Applications/OpenCodex.app/Contents/MacOS/ocx", desktop: "/Applications/OpenCodex.app/Contents/MacOS/opencodex-desktop", platform: "darwin" },
    }));
    expect(mac.remedy).toBe("Check for Updates…");
    expect(mac.warning).not.toContain("update --desktop");
  });

  test("POSIX bundles quote the command for a shell", () => {
    const skew = withDesktopSkewRemedy(cliNewer(), ctx({
      bundle: { ocx: "/opt/Open Codex/ocx", desktop: "/opt/Open Codex/opencodex-desktop", platform: "linux" },
      service: { kind: "none", revision: 0, needsRepair: false },
    }));
    expect(skew.remedy).toBe("'/opt/Open Codex/ocx' stop");
  });

  test("nothing changes without a confirmed, actionable difference", () => {
    for (const plain of [
      computeVersionSkew("2.100.5", "2.100.5"),
      computeVersionSkew("2.100.5", undefined),
      computeVersionSkew("2.100.5", "0.0.0"),
      computeVersionSkew("2.100.5", "dev-build"),
    ]) {
      expect(withDesktopSkewRemedy(plain, ctx())).toBe(plain);
    }
    const plain = cliNewer();
    // Not a Desktop bundle, unknown ownership, unknown install state, or a proxy this home's record does not attest.
    expect(withDesktopSkewRemedy(plain, ctx({ bundle: null }))).toBe(plain);
    expect(withDesktopSkewRemedy(plain, ctx({ ownership: { kind: "unknown", reason: "unreadable" } }))).toBe(plain);
    expect(withDesktopSkewRemedy(plain, ctx({ service: { kind: "unknown", reason: "unreadable" } }))).toBe(plain);
    expect(withDesktopSkewRemedy(plain, ctx({ liveSource: "config" }))).toBe(plain);
    expect(withDesktopSkewRemedy(plain, ctx({ liveSource: undefined }))).toBe(plain);
  });
});

describe("desktopBundleCli", () => {
  const exists = (paths: string[]) => (path: string) => paths.includes(path);
  test("only an installation the headless updater recognizes is a Desktop bundle", () => {
    expect(desktopBundleCli({ platform: "win32", standalone: true, execPath: WIN.ocx, exists: exists([WIN.desktop]) }))
      .toEqual(WIN);
    expect(desktopBundleCli({ platform: "win32", standalone: false, execPath: WIN.ocx, exists: exists([WIN.desktop]) })).toBeNull();
    expect(desktopBundleCli({ platform: "win32", standalone: true, execPath: WIN.ocx, exists: exists([]) })).toBeNull();
    const app = "/Applications/OpenCodex.app/Contents/MacOS";
    const mac = {
      platform: "darwin" as const, standalone: true, execPath: app + "/ocx", realpath: (path: string) => path,
      exists: exists([app + "/opencodex-desktop"]),
      bundleInfo: () => ({ id: "com.opencodex.desktop", version: "2.100.5", executable: "opencodex-desktop" }),
    };
    // The bundle layout is resolved with the host's path module, so it is checked on POSIX hosts.
    if (process.platform !== "win32") {
      expect(desktopBundleCli(mac))
        .toEqual({ ocx: app + "/ocx", desktop: app + "/opencodex-desktop", platform: "darwin" });
    }
    expect(desktopBundleCli({ ...mac, bundleInfo: () => ({ id: "com.example.other", version: "1", executable: "opencodex-desktop" }) })).toBeNull();
    const deb = {
      platform: "linux" as const, standalone: true, execPath: "/usr/bin/ocx", realpath: (path: string) => path, arch: "x64",
      exists: exists(["/usr/bin/opencodex-desktop"]), debOwner: () => "open-codex", debVersion: () => "2.100.5", env: {},
    };
    expect(desktopBundleCli(deb)).toEqual({ ocx: "/usr/bin/ocx", desktop: "/usr/bin/opencodex-desktop", platform: "linux" });
    // An AppImage has no stable ocx path, and a plain Bun is not a bundle.
    expect(desktopBundleCli({ ...deb, env: { APPIMAGE: "/home/u/OpenCodex.AppImage", APPDIR: "/tmp/.mount" }, execPath: "/tmp/.mount/usr/bin/ocx" })).toBeNull();
    expect(desktopBundleCli({ ...deb, execPath: "/usr/bin/bun" })).toBeNull();
  });
});

