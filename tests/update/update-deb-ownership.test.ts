import { expect, test } from "bun:test";
import { DPKG_QUERY, debPackageOwning, debUpdateHint } from "../../src/update/deb-ownership";
import { buildOrchestratedPlan } from "../../src/update/orchestrated-plan";
import { observeOrchestratedPlan, type OrchestratedPlanDeps } from "../../src/update/orchestrated-entry";
import { checkForUpdate } from "../../src/update/job";
import { STANDALONE_UPDATE_HINT } from "../../src/update/index";

// The desktop app's .deb installs the CLI at /usr/bin/ocx. Such an install is updated by the next .deb.
function io(stdout: string, status: number | null = 0, extra: Record<string, unknown> = {}) {
  const calls: string[][] = [];
  return {
    calls,
    io: {
      platform: "linux" as const, exists: (path: string) => path === DPKG_QUERY, realpath: (path: string) => path,
      query: (args: string[]) => { calls.push(args); return { status, stdout }; }, ...extra,
    },
  };
}

test("an executable owned by one installed package names that package, queried without a shell", () => {
  const owned = io("open-codex: /usr/bin/ocx\n");
  expect(debPackageOwning("/usr/bin/ocx", owned.io)).toBe("open-codex");
  expect(owned.calls).toEqual([["-S", "--", "/usr/bin/ocx"]]);
  expect(debPackageOwning("/usr/bin/ocx", io("open-codex:amd64: /usr/bin/ocx\n").io)).toBe("open-codex");
  const linked = io("open-codex: /usr/lib/OpenCodex/ocx\n", 0, { realpath: () => "/usr/lib/OpenCodex/ocx" });
  expect(debPackageOwning("/usr/bin/ocx", linked.io)).toBe("open-codex");
  expect(linked.calls).toEqual([["-S", "--", "/usr/bin/ocx", "/usr/lib/OpenCodex/ocx"]]);
});

test("anything else is not a Debian install: unowned, shared, diverted, other platforms, no trusted dpkg-query, failures", () => {
  expect(debPackageOwning("/usr/bin/ocx", io("", 1).io)).toBeNull();
  expect(debPackageOwning("/usr/bin/ocx", io("pkg-a, pkg-b: /usr/bin/ocx\n").io)).toBeNull();
  expect(debPackageOwning("/usr/bin/ocx", io("diversion by other from: /usr/bin/ocx\n").io)).toBeNull();
  expect(debPackageOwning("/usr/bin/ocx", io("open-codex: /usr/bin/ocx-other\n").io)).toBeNull();
  expect(debPackageOwning("/usr/bin/ocx", io("a: /usr/bin/ocx\nb: /usr/bin/ocx\n").io)).toBeNull();
  expect(debPackageOwning("/usr/bin/ocx", io("open-codex: /usr/bin/ocx\n", 0, { platform: "darwin" }).io)).toBeNull();
  expect(debPackageOwning("/usr/bin/ocx", io("open-codex: /usr/bin/ocx\n", 0, { exists: () => false }).io)).toBeNull();
  expect(debPackageOwning("/usr/bin/ocx", io("", 0, { query: () => null }).io)).toBeNull();
  expect(debPackageOwning("/usr/bin/ocx", io("", 0, { query: () => { throw new Error("timeout"); } }).io)).toBeNull();
  expect(debPackageOwning("relative/ocx", io("open-codex: relative/ocx\n").io)).toBeNull();
});

test("ocx update names the package command, which needs root, and never runs it", () => {
  expect(debUpdateHint("open-codex", null)).toBe("This ocx is installed by the Debian package open-codex, so update it through that package: download OpenCodex-<version>-linux-amd64.deb from the OpenCodex release page and run sudo apt install ./OpenCodex-<version>-linux-amd64.deb");
  const check = (debPackage: string | null) => checkForUpdate("latest", {
    currentVersion: () => "2.100.13", detectInstall: () => "standalone", detectInstallOwnership: () => ({ installer: "standalone" }),
    latestVersion: () => { throw new Error("a standalone check must not query the registry"); }, debPackage: () => debPackage,
  });
  expect(check("open-codex")).toMatchObject({ installer: "standalone", canUpdate: false, reason: "standalone_install", command: debUpdateHint("open-codex", null) });
  expect(check(null).command).toBe(STANDALONE_UPDATE_HINT);
});

test("a Debian install plans as deb-managed instead of installer-unknown", async () => {
  expect(buildOrchestratedPlan({ currentVersion: "2.100.13", targetVersion: null, installer: "deb", runtimeOwner: "none", cliRoot: "/usr/bin/ocx",
    identity: { kind: "absent" }, ownershipPermits: true, updateInFlight: false })).toMatchObject({ installer: "deb", canApply: false, reason: "deb-managed" });
  let targetInstaller = "";
  const deps: OrchestratedPlanDeps = {
    install: () => ({ installer: "standalone", cliRoot: "/usr/bin/ocx", desktopPath: false, debPackage: "open-codex" }),
    currentVersion: () => "2.100.13", identity: async () => ({ kind: "absent" }), ownership: () => ({ runtimeOwner: "none", permits: true }),
    target: (_selector, installer) => { targetInstaller = installer; return null; }, inFlight: () => false,
  };
  expect(await observeOrchestratedPlan({ ok: true, mode: "plan" }, deps)).toMatchObject({ installer: "deb", reason: "deb-managed", canApply: false });
  expect(targetInstaller).toBe("deb");
  expect((await observeOrchestratedPlan({ ok: true, mode: "plan" }, { ...deps, install: () => ({ installer: "standalone", cliRoot: "/usr/bin/ocx", desktopPath: false, debPackage: null }) })).reason)
    .toBe("installer-unknown");
});
