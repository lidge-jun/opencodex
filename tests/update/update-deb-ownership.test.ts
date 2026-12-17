import { expect, test } from "bun:test";
import { DEB_CLI_PATH, DPKG_QUERY, debChildUpdateHint, debPackageOwning, debUpdateHint } from "../../src/update/deb-ownership";
import { CHILD_DEB_CLI_PATH, classifyChildUpdatePlan, parseChildUpdatePlan } from "../../src/link/child-update-contract";
import { buildOrchestratedPlan } from "../../src/update/orchestrated-plan";
import { checkForUpdate } from "../../src/update/job";
import { STANDALONE_UPDATE_HINT } from "../../src/update/index";

// The desktop app's .deb installs the CLI at /usr/bin/ocx. Such an install is updated by the next .deb.
type Answer = { status: number | null; stdout: string } | null;
function io(answers: Record<string, Answer>, extra: Record<string, unknown> = {}) {
  const calls: string[][] = [];
  return {
    calls,
    io: {
      platform: "linux" as const, exists: (path: string) => path === DPKG_QUERY, realpath: (path: string) => path,
      query: (args: string[]) => { calls.push(args); return answers[args.at(-1)!] ?? { status: 1, stdout: "" }; }, ...extra,
    },
  };
}
const owned = (line: string): Answer => ({ status: 0, stdout: line });

test("an executable owned by one installed package names that package, each path queried alone without a shell", () => {
  const direct = io({ "/usr/bin/ocx": owned("open-codex: /usr/bin/ocx\n") });
  expect(debPackageOwning("/usr/bin/ocx", direct.io)).toBe("open-codex");
  expect(direct.calls).toEqual([["-S", "--", "/usr/bin/ocx"]]);
  expect(debPackageOwning("/usr/bin/ocx", io({ "/usr/bin/ocx": owned("open-codex:amd64: /usr/bin/ocx\n") }).io)).toBe("open-codex");
  // An unowned symlink (dpkg-query exits 1 for it) to an owned file still counts.
  const linked = io({ "/usr/lib/OpenCodex/ocx": owned("open-codex: /usr/lib/OpenCodex/ocx\n") }, { realpath: () => "/usr/lib/OpenCodex/ocx" });
  expect(debPackageOwning("/usr/bin/ocx", linked.io)).toBe("open-codex");
  expect(linked.calls).toEqual([["-S", "--", "/usr/bin/ocx"], ["-S", "--", "/usr/lib/OpenCodex/ocx"]]);
});

test("anything ambiguous or unproven is not a Debian install", () => {
  const no = (answers: Record<string, Answer>, extra: Record<string, unknown> = {}) => expect(debPackageOwning("/usr/bin/ocx", io(answers, extra).io)).toBeNull();
  no({});
  no({ "/usr/bin/ocx": owned("pkg-a, pkg-b: /usr/bin/ocx\n") });
  no({ "/usr/bin/ocx": owned("diversion by other from: /usr/bin/ocx\ndiversion by other to: /usr/bin/ocx.real\nopen-codex: /usr/bin/ocx\n") });
  no({ "/usr/bin/ocx": owned("open-codex: /usr/bin/ocx-other\n") });
  no({ "/usr/bin/ocx": owned("a: /usr/bin/ocx\nb: /usr/bin/ocx\n") });
  no({ "/usr/bin/ocx": owned("open-codex: /usr/bin/ocx\n"), "/opt/x/ocx": owned("other: /opt/x/ocx\n") }, { realpath: () => "/opt/x/ocx" });
  no({ "/usr/bin/ocx": owned("open-codex: /usr/bin/ocx\n") }, { platform: "darwin" });
  no({ "/usr/bin/ocx": owned("open-codex: /usr/bin/ocx\n") }, { exists: () => false });
  no({ "/usr/bin/ocx": null });
  // Exit 2 is a failed query, not an unowned path: the other path's owner alone does not count.
  no({ "/usr/bin/ocx": { status: 2, stdout: "" }, "/usr/lib/OpenCodex/ocx": owned("open-codex: /usr/lib/OpenCodex/ocx\n") }, { realpath: () => "/usr/lib/OpenCodex/ocx" });
  no({}, { query: () => { throw new Error("timeout"); } });
  expect(debPackageOwning("relative/ocx", io({ "relative/ocx": owned("open-codex: relative/ocx\n") }).io)).toBeNull();
});

test("ocx update and the dashboard check name the package update, which needs root, and run nothing", () => {
  expect(debUpdateHint("open-codex", "x64")).toBe("This ocx is installed by the Debian package open-codex, so update it through that package, which needs root. Download the newest OpenCodex-VERSION-linux-amd64.deb from the OpenCodex release page and run sudo apt install ./OpenCodex-VERSION-linux-amd64.deb, with VERSION replaced by the release you downloaded.");
  expect(debUpdateHint("open-codex", "arm64")).toContain("publishes Debian packages for x86-64 only");
  const check = (debPackage: string | null) => checkForUpdate("latest", {
    currentVersion: () => "2.100.13", detectInstall: () => "standalone", detectInstallOwnership: () => ({ installer: "standalone" }),
    latestVersion: () => { throw new Error("a standalone check must not query the registry"); }, debPackage: () => debPackage,
  });
  expect(check("open-codex")).toMatchObject({ installer: "standalone", canUpdate: false, reason: "standalone_install", command: debUpdateHint("open-codex") });
  expect(check(null).command).toBe(STANDALONE_UPDATE_HINT);
});

test("a Home reads a Child CLI at /usr/bin/ocx with an unknown installer as the Debian package's, on the unchanged wire", () => {
  expect(CHILD_DEB_CLI_PATH).toBe(DEB_CLI_PATH);
  const plan = (cliRoot: string) => {
    const built = buildOrchestratedPlan({ currentVersion: "2.100.13", targetVersion: null, installer: "unknown", runtimeOwner: "none", cliRoot,
      identity: { kind: "absent" }, ownershipPermits: true, updateInFlight: false });
    const parsed = parseChildUpdatePlan(JSON.stringify(built));
    if (!parsed.ok) throw new Error(parsed.reason);
    return classifyChildUpdatePlan(parsed.value, { homeVersion: "2.100.14", desktopUpdateRequest: false, entry: "binary" });
  };
  expect(plan("/usr/bin/ocx")).toMatchObject({ installKind: "standalone", updateRoute: "owner-action", updateReason: "deb-managed" });
  expect(plan("/usr/local/lib/ocx-package")).toMatchObject({ installKind: "unknown", updateRoute: "owner-action", updateReason: "installer-unknown" });
  expect(plan("/usr/local/bin/ocx")).toMatchObject({ installKind: "standalone", updateRoute: "owner-action", updateReason: "standalone-binary" });
  expect(debChildUpdateHint("2.100.14")).toContain("sudo apt install ./OpenCodex-2.100.14-linux-amd64.deb");
  // A Home stores at most 256 characters of a hint; the command must survive whole for any version.
  expect(debChildUpdateHint("2.100.14-preview.123").length).toBeLessThanOrEqual(256);
  const longest = `${"9".repeat(60)}.0.0-${"a".repeat(62)}`;
  expect(debChildUpdateHint(longest).slice(0, 256)).toContain(`sudo apt install ./OpenCodex-${longest}-linux-amd64.deb`);
});
