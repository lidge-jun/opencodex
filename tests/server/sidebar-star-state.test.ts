import { escapeDbusAddressValue, ghEnvironment } from "../../src/github/gh-environment";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  spawnGh,
  getStarStatus,
  invalidateStarStatusCache,
  probeStarState,
  resolveTrustedGhExecutable,
  starRepository,
  STAR_REPO,
  type StarDeps,
} from "../../src/github/star-state";

describe("trusted gh resolution", () => {
  test("does not search a caller-controlled POSIX PATH", () => {
    const visited: string[] = [];
    const resolved = resolveTrustedGhExecutable("linux", { PATH: "/workspace/untrusted:/tmp/bin" }, candidate => {
      visited.push(candidate);
      return candidate === "/usr/bin/gh";
    });

    expect(resolved).toBe("/usr/bin/gh");
    expect(visited).not.toContain("/workspace/untrusted/gh");
    expect(visited).not.toContain("/tmp/bin/gh");
  });

  test("ignores canonical-shaped hostile Windows environment roots", () => {
    const visited: string[] = [];
    const resolved = resolveTrustedGhExecutable("win32", {
      PATH: "D:\\workspace\\bin",
      ProgramFiles: "D:\\Program Files",
      ProgramW6432: "D:\\Program Files",
      "ProgramFiles(x86)": "D:\\Program Files (x86)",
      USERPROFILE: "D:\\Users\\operator",
      LOCALAPPDATA: "D:\\Users\\operator\\AppData\\Local",
    }, candidate => {
      visited.push(candidate);
      return candidate.startsWith("D:\\");
    });

    expect(resolved).toBeNull();
    expect(visited).toEqual([
      "C:\\Program Files\\GitHub CLI\\gh.exe",
      "C:\\Program Files (x86)\\GitHub CLI\\gh.exe",
    ]);

    expect(resolveTrustedGhExecutable("win32", {}, candidate =>
      candidate === "C:\\Program Files (x86)\\GitHub CLI\\gh.exe",
    )).toBe("C:\\Program Files (x86)\\GitHub CLI\\gh.exe");
  });
});

type GhCall = { args: string[]; timeoutMs: number };

const GH_HOSTNAME = "github.com";

/**
 * Fake `gh` runner. `script` maps a command shape to its result so a test can say
 * "auth is fine but the star read 404s" without spawning a process.
 */
function ghDeps(
  script: (args: string[]) => { status: number | null } | null,
  clock: { now: number } = { now: 1_000 },
): StarDeps & { calls: GhCall[] } {
  const calls: GhCall[] = [];
  return {
    calls,
    async runGh(args, timeoutMs) {
      calls.push({ args, timeoutMs });
      const result = script(args);
      if (!result) return null;
      return { status: result.status };
    },
    nowMs: () => clock.now,
  };
}

const isAuthCall = (args: string[]) => args[0] === "auth";

afterEach(() => {
  invalidateStarStatusCache();
});

describe("probeStarState", () => {
  test("reports unauthenticated and never asks about the star when gh is logged out", async () => {
    const deps = ghDeps(args => (isAuthCall(args) ? { status: 1 } : { status: 0 }));
    expect(await probeStarState(deps)).toBe("unauthenticated");
    // A star read on a logged-out CLI would 401 and be indistinguishable from "not starred".
    expect(deps.calls).toHaveLength(1);
    expect(deps.calls[0].args).toEqual(["auth", "status", "--hostname", GH_HOSTNAME]);
  });

  test("reports unauthenticated when gh is not installed at all", async () => {
    const deps = ghDeps(() => null);
    expect(await probeStarState(deps)).toBe("unauthenticated");
  });

  test("maps a 204 star read to starred and a non-zero exit to not-starred", async () => {
    const starred = ghDeps(args => ({ status: isAuthCall(args) ? 0 : 0 }));
    expect(await probeStarState(starred)).toBe("starred");
    expect(starred.calls[1].args).toEqual(["api", "--hostname", GH_HOSTNAME, `/user/starred/${STAR_REPO}`]);

    const notStarred = ghDeps(args => ({ status: isAuthCall(args) ? 0 : 1 }));
    expect(await probeStarState(notStarred)).toBe("not-starred");
  });

  test("pins every gh call to github.com so a GHES login cannot answer for us", async () => {
    // `gh` honours GH_HOST and enterprise logins; an unpinned call could read or star a
    // same-named repository on the wrong host.
    const deps = ghDeps(() => ({ status: 0 }));
    await probeStarState(deps);
    for (const call of deps.calls) {
      expect(call.args).toContain("--hostname");
      expect(call.args[call.args.indexOf("--hostname") + 1]).toBe(GH_HOSTNAME);
    }
  });
});

describe("getStarStatus caching", () => {
  test("serves a second read from cache instead of spawning gh again", async () => {
    const deps = ghDeps(() => ({ status: 0 }));
    expect((await getStarStatus(deps)).state).toBe("starred");
    const afterFirst = deps.calls.length;
    expect((await getStarStatus(deps)).state).toBe("starred");
    expect(deps.calls).toHaveLength(afterFirst);
  });

  test("coalesces concurrent cold reads into one gh probe", async () => {
    const deps = ghDeps(() => ({ status: 0 }));
    const [a, b, c] = await Promise.all([getStarStatus(deps), getStarStatus(deps), getStarStatus(deps)]);
    expect([a.state, b.state, c.state]).toEqual(["starred", "starred", "starred"]);
    // auth + api, once — not three times.
    expect(deps.calls).toHaveLength(2);
  });

  test("re-probes once the TTL has elapsed", async () => {
    const clock = { now: 1_000 };
    const deps = ghDeps(args => ({ status: isAuthCall(args) ? 0 : 1 }), clock);
    expect((await getStarStatus(deps)).state).toBe("not-starred");
    const afterFirst = deps.calls.length;
    clock.now += 11 * 60_000;
    expect((await getStarStatus(deps)).state).toBe("not-starred");
    expect(deps.calls.length).toBeGreaterThan(afterFirst);
  });

  test("exposes the repo slug and URL the sidebar links to", async () => {
    const deps = ghDeps(() => ({ status: 0 }));
    const status = await getStarStatus(deps);
    expect(status.repo).toBe(STAR_REPO);
    expect(status.url).toBe(`https://github.com/${STAR_REPO}`);
  });
});

describe("starRepository", () => {
  test("a read in flight during a successful star cannot overwrite the starred result", async () => {
    // Regression: the probe committed its snapshot unconditionally, so a GET that started
    // before the POST landed afterwards and wrote back the pre-star "not-starred".
    let releaseRead: (() => void) | null = null;
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    let sawStarWrite = false;
    const calls: string[][] = [];
    const deps: StarDeps = {
      async runGh(args) {
        calls.push(args);
        if (args.includes("PUT")) { sawStarWrite = true; return { status: 0 }; }
        if (args[0] === "auth") return { status: 0 };
        // The star READ blocks until the test releases it, and reports the pre-star truth.
        if (!sawStarWrite) await readGate;
        return { status: 1 };
      },
      nowMs: () => 1_000,
    };

    const pendingRead = getStarStatus(deps);
    const write = await starRepository(deps);
    expect(write.ok).toBe(true);

    releaseRead?.();
    await pendingRead;

    expect((await getStarStatus(deps)).state).toBe("starred");
  });

  test("PUTs the star and caches the result so the next read needs no probe", async () => {
    const deps = ghDeps(() => ({ status: 0 }));
    const result = await starRepository(deps);
    expect(result.ok).toBe(true);
    expect(result.status.state).toBe("starred");
    expect(deps.calls.at(-1)?.args).toEqual([
      "api", "--hostname", GH_HOSTNAME, "-X", "PUT", `/user/starred/${STAR_REPO}`,
    ]);

    const callsAfterWrite = deps.calls.length;
    expect((await getStarStatus(deps)).state).toBe("starred");
    expect(deps.calls).toHaveLength(callsAfterWrite);
  });

  test("reports unauthenticated without attempting the write", async () => {
    const deps = ghDeps(args => (isAuthCall(args) ? { status: 1 } : { status: 0 }));
    const result = await starRepository(deps);
    expect(result.ok).toBe(false);
    expect(result.status.state).toBe("unauthenticated");
    expect(result.code).toBe("gh_unavailable");
    expect(deps.calls).toHaveLength(1);
  });

  test("reports a fixed code on failure and never forwards gh output", async () => {
    const deps = ghDeps(args => (isAuthCall(args) ? { status: 0 } : { status: 1 }));
    const result = await starRepository(deps);
    expect(result.ok).toBe(false);
    expect(result.status.state).toBe("not-starred");
    expect(result.code).toBe("gh_failed");
    // `gh` stderr names the authenticated account; the result must carry no free text.
    expect(Object.keys(result)).not.toContain("error");

    const callsAfterWrite = deps.calls.length;
    await getStarStatus(deps);
    expect(deps.calls.length).toBeGreaterThan(callsAfterWrite);
  });
});


test("gh environment disables autolaunch only for headless Linux", () => {
  const missing = () => false, present = () => true;
  expect(ghEnvironment({}, "linux", missing).DBUS_SESSION_BUS_ADDRESS).toBe("disabled:");
  expect(ghEnvironment({ DBUS_SESSION_BUS_ADDRESS: "autolaunch:" }, "linux", missing).DBUS_SESSION_BUS_ADDRESS).toBe("disabled:");
  expect(ghEnvironment({ XDG_RUNTIME_DIR: "/run/user/1" }, "linux", present, 1).DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1/bus");
  // A bus under a nondefault runtime directory is passed explicitly, since gh may only probe /run/user/<uid>.
  const customBus = (path: string) => path === "/tmp/rt/bus";
  expect(ghEnvironment({ XDG_RUNTIME_DIR: "/tmp/rt" }, "linux", customBus, 1000).DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/tmp/rt/bus");
  // Address values are escaped, so a comma or semicolon in the path cannot split the address.
  const oddBus = (path: string) => path === "/tmp/rt,private;x=1/bus";
  expect(ghEnvironment({ XDG_RUNTIME_DIR: "/tmp/rt,private;x=1" }, "linux", oddBus, 1000).DBUS_SESSION_BUS_ADDRESS)
    .toBe("unix:path=/tmp/rt%2Cprivate%3Bx%3D1/bus");
  expect(escapeDbusAddressValue("/run/user/1000/bus")).toBe("/run/user/1000/bus");
  expect(escapeDbusAddressValue("/tmp/ä b")).toBe("/tmp/%C3%A4%20b");
  expect(ghEnvironment({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/bus" }, "linux", missing).DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/bus");
  expect(ghEnvironment({}, "darwin", missing).DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
  // Without XDG_RUNTIME_DIR, the systemd user bus at /run/user/<uid>/bus still counts as a session bus.
  const defaultBus = (path: string) => path === "/run/user/1000/bus";
  expect(ghEnvironment({}, "linux", defaultBus, 1000).DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
  expect(ghEnvironment({ XDG_RUNTIME_DIR: "/tmp/empty" }, "linux", defaultBus, 1000).DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
  expect(ghEnvironment({}, "linux", defaultBus, 1001).DBUS_SESSION_BUS_ADDRESS).toBe("disabled:");
  expect(ghEnvironment({}, "linux", missing, undefined).DBUS_SESSION_BUS_ADDRESS).toBe("disabled:");
  // When both sockets exist, the default bus that gh itself discovers keeps precedence.
  const bothBuses = (path: string) => path === "/run/user/1000/bus" || path === "/tmp/rt/bus";
  expect(ghEnvironment({ XDG_RUNTIME_DIR: "/tmp/rt" }, "linux", bothBuses, 1000).DBUS_SESSION_BUS_ADDRESS)
    .toBe("unix:path=/run/user/1000/bus");
  // gh also discovers an address recorded in /run/user/<uid>/dbus-session; suppression must not hide it.
  const session = (text: string) => (path: string) => {
    if (path !== "/run/user/1000/dbus-session") throw new Error("ENOENT");
    return text;
  };
  const recorded = (text: string, exists = missing) =>
    ghEnvironment({ XDG_RUNTIME_DIR: "/tmp/rt" }, "linux", exists, 1000, session(text)).DBUS_SESSION_BUS_ADDRESS;
  const abstractBus = "unix:abstract=/tmp/dbus-E1c73yNqrG,guid=0a1b";
  expect(recorded(`DBUS_SESSION_BUS_ADDRESS=${abstractBus}\n`)).toBe(abstractBus);
  expect(recorded(`DBUS_SESSION_BUS_ADDRESS=${abstractBus}\n`, bothBuses)).toBe("unix:path=/run/user/1000/bus");
  expect(recorded(`DBUS_SESSION_BUS_ADDRESS=${abstractBus}\n`, customBus)).toBe(abstractBus);
  for (const invalid of ["", "DBUS_SESSION_BUS_ADDRESS=\n", "DBUS_SESSION_BUS_ADDRESS=autolaunch:x\n", `OTHER=${abstractBus}\n`]) {
    expect(recorded(invalid)).toBe("disabled:");
  }
});

test("dashboard gh spawn receives its scoped environment", async () => {
  const saved = process.env.DBUS_SESSION_BUS_ADDRESS;
  const savedRuntime = process.env.XDG_RUNTIME_DIR;
  delete process.env.DBUS_SESSION_BUS_ADDRESS;
  delete process.env.XDG_RUNTIME_DIR;
  let received: NodeJS.ProcessEnv | undefined;
  const spy = spyOn(Bun, "spawn").mockImplementation(((_args: unknown, options: { env: NodeJS.ProcessEnv }) => {
    received = options.env;
    return { exited: Promise.resolve(1), kill() {} };
  }) as typeof Bun.spawn);
  try {
    expect(await spawnGh(["auth", "status"], 1000, () => "/usr/bin/gh")).toEqual({ status: 1 });
    // The decision itself is covered above; here only the wiring. Its result depends on whether
    // this host has a systemd user bus at /run/user/<uid>/bus (CI runners do).
    expect(received?.DBUS_SESSION_BUS_ADDRESS).toBe(ghEnvironment().DBUS_SESSION_BUS_ADDRESS);
    expect(process.env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
  } finally {
    spy.mockRestore();
    if (saved === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = saved;
    if (savedRuntime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = savedRuntime;
  }
});
