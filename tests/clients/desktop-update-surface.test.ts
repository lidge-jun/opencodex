import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { repoPath } from "../helpers/repo-root";

const read = (path: string) => readFileSync(repoPath(path), "utf8");
const page = read("desktop/ui/update.html");
const lib = read("desktop/src-tauri/src/lib.rs");
const updater = read("desktop/src-tauri/src/updater.rs");
const tray = read("desktop/src-tauri/src/tray.rs");
const windowPolicy = read("desktop/src-tauri/src/window.rs");

function evaluatePage(invoke?: (name: string, args?: { version?: string }) => Promise<unknown>, userAgent?: string) {
  const script = page.match(/<script nonce="__TAURI_SCRIPT_NONCE__">([\s\S]*?)<\/script>/)?.[1];
  if (!script) throw new Error("update page script missing");
  const handlers = new Map<string, (event?: unknown) => void>();
  const nodes = new Map(["titlebar", "state", "error", "manual", "release", "check", "install", "back", "back-error"].map(id => [id, {
    textContent: "", hidden: true, disabled: false, href: "",
    addEventListener: (name: string, callback: (event?: unknown) => void) => { handlers.set(`${id}:${name}`, callback); },
  }]));
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  runInNewContext(script, {
    window: {
      __TAURI__: invoke ? { core: { invoke } } : undefined,
      addEventListener: (name: string, callback: () => void) => { handlers.set(`window:${name}`, callback); },
    },
    document: { querySelector: (selector: string) => nodes.get(selector.slice(1)) },
    // No `navigator` key at all when absent: several node vm contexts lack the binding,
    // and that bare-identifier crash is exactly what this harness must keep covered.
    ...(userAgent === undefined ? {} : { navigator: { userAgent } }),
    setTimeout: (callback: () => void) => { const id = ++nextTimer; timers.set(id, callback); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
    Promise, Error,
  });
  return { nodes, timers, handlers };
}

async function settle() { for (let i = 0; i < 20; i += 1) await Promise.resolve(); }

describe("bundled desktop update surface", () => {
  test("ships a nonce-bearing app page with only four native commands", () => {
    expect(page).toContain('<script nonce="__TAURI_SCRIPT_NONCE__">');
    for (const command of ["update_status", "update_check", "update_install", "return_to_dashboard"]) {
      expect(page).toContain(`"${command}"`);
      expect(lib).toContain(command);
    }
    expect(page).not.toContain("/api/update/run");
    expect(page).not.toMatch(/\b(?:alert|confirm|prompt)\s*\(/);
  });
  test("keeps install authority on the app page and shares the install claim", () => {
    expect(lib).toContain("window::require_update_page(&window)?");
    expect(windowPolicy).toContain('url.path() == "/update.html"');
    expect(tray).toContain("updater::install_pending(&app, &version).await");
    expect(lib).toContain("updater::install_pending(&app, &version)");
    expect(tray).toContain("updater::check_and_show(&app).await");
    expect(lib).toContain("updater::check_and_show(&app).await");
    expect(updater).toContain("pub fn claim_install(");
    expect(updater).toContain("compare_exchange(false, true");
    expect(updater).toContain("gate.begin_if_not_installing(&state.installing");
    expect(updater).toContain("gate.apply_if_current(generation");
    expect(updater).toContain("start_ui_projection_worker");
    expect(lib).toContain("async fn update_status(");
    expect(updater).toContain("!gate.epoch_is_current(epoch)");
    expect(updater).toContain("app.state::<CheckGeneration>().inspect(||");
    expect(updater).toContain("= Some(retry_update);");
  });
  test("a page outside Tauri disables updater actions", () => {
    const { nodes } = evaluatePage();
    expect(nodes.get("state")?.textContent).toContain("Open this page from");
    expect(nodes.get("check")?.disabled).toBe(true);
    expect(nodes.get("install")?.disabled).toBe(true);
    expect(nodes.get("back")?.disabled).toBe(true);
  });
  test("the macOS grip drags and zooms, and stays hidden elsewhere", async () => {
    const calls: string[] = [];
    const mac = evaluatePage(name => { calls.push(name); return Promise.resolve({}); }, "Macintosh");
    expect(mac.nodes.get("titlebar")?.hidden).toBe(false);
    const titlebar = mac.nodes.get("titlebar");
    mac.handlers.get("titlebar:mousedown")?.({ button: 0, target: titlebar });
    mac.handlers.get("titlebar:dblclick")?.({ target: titlebar });
    await settle();
    expect(calls).toEqual(["update_status", "plugin:window|start_dragging", "plugin:window|toggle_maximize"]);

    const win = evaluatePage(name => { calls.push(name); return Promise.resolve({}); }, "Windows NT");
    expect(win.nodes.get("titlebar")?.hidden).toBe(true);
    expect(win.handlers.get("titlebar:mousedown")).toBeUndefined();
  });
  test("a silent native status call becomes a visible retryable error", async () => {
    const { nodes, timers } = evaluatePage(() => new Promise(() => {}));
    expect(timers.size).toBe(1);
    timers.values().next().value?.();
    await settle();
    expect(nodes.get("error")?.hidden).toBe(false);
    expect(nodes.get("error")?.textContent).toContain("did not answer within 5000 ms");
    expect(nodes.get("check")?.disabled).toBe(false);
  });
  test("a silent native check reports its 60 second deadline", async () => {
    const status = { currentVersion: "2.65.0", latestVersion: null, available: false, installing: false, checking: false };
    const { nodes, timers, handlers } = evaluatePage(name =>
      name === "update_status" ? Promise.resolve(status) : new Promise(() => {}));
    await settle();
    handlers.get("check:click")?.();
    expect(timers.size).toBe(1);
    timers.values().next().value?.();
    await settle();
    expect(nodes.get("error")?.textContent).toContain("60000 ms");
  });
  test("an install timeout re-reads a still-held native claim", async () => {
    let installing = false;
    const status = { currentVersion: "2.65.0", latestVersion: "2.66.0", available: true, installing: false, checking: false };
    const { nodes, timers, handlers } = evaluatePage(name => {
      // The app takes the pending update when it starts to install, so it names no version until it is done.
      if (name === "update_status") return Promise.resolve(installing
        ? { ...status, latestVersion: null, available: false, installing } : status);
      if (name === "update_install") { installing = true; return new Promise(() => {}); }
      return Promise.reject(new Error("unexpected command"));
    });
    await settle();
    handlers.get("install:click")?.();
    timers.values().next().value?.();
    await settle();
    expect(nodes.get("error")?.textContent).toContain("600000 ms");
    expect(nodes.get("error")?.hidden).toBe(false);
    expect(nodes.get("install")?.disabled).toBe(true);
    expect(nodes.get("manual")?.hidden).toBe(true);
    handlers.get("window:ocx-update-status")?.();
    await settle();
    expect(nodes.get("error")?.hidden).toBe(false);
  });
  test("a failed download offers the known version's manual installer", async () => {
    const status = { currentVersion: "2.65.0", latestVersion: "2.66.0-preview.1", available: true, installing: false, checking: false };
    const { nodes, handlers } = evaluatePage(name => name === "update_install"
      ? Promise.reject({ message: "download failed", manualDownload: true }) : Promise.resolve(status));
    await settle();
    handlers.get("install:click")?.();
    await settle();
    expect(nodes.get("error")?.textContent).toContain("download failed");
    expect(nodes.get("error")?.textContent).toContain("install the package manually");
    expect(nodes.get("manual")?.hidden).toBe(false);
    expect(nodes.get("release")?.textContent).toContain("2.66.0-preview.1");
    expect(nodes.get("release")?.href).toBe("https://github.com/lidge-jun/opencodex/releases/tag/v2.66.0-preview.1");
  });
  test("an install failure without a known version has no manual hint", async () => {
    const status = { currentVersion: "2.65.0", latestVersion: null, available: true, installing: false, checking: false };
    const { nodes, handlers } = evaluatePage(name => name === "update_install"
      ? Promise.reject({ message: "install failed", manualDownload: true }) : Promise.resolve(status));
    await settle();
    handlers.get("install:click")?.();
    await settle();
    expect(nodes.get("error")?.textContent).toBe("install failed");
    expect(nodes.get("manual")?.hidden).toBe(true);
    expect(nodes.get("release")?.href).toBe("");
  });
  test("navigation and check failures clear a previous manual hint", async () => {
    const status = { currentVersion: "2.65.0", latestVersion: "2.66.0", available: true, installing: false, checking: false };
    const { nodes, handlers } = evaluatePage(name => {
      if (name === "update_status") return Promise.resolve(status);
      if (name === "update_install") return Promise.reject({ message: "download failed", manualDownload: true });
      return Promise.reject(new Error(name + " failed"));
    });
    await settle();
    handlers.get("install:click")?.();
    await settle();
    expect(nodes.get("manual")?.hidden).toBe(false);
    handlers.get("back:click")?.();
    await settle();
    expect(nodes.get("back-error")?.textContent).toBe("return_to_dashboard failed");
    expect(nodes.get("error")?.hidden).toBe(true);
    expect(nodes.get("manual")?.hidden).toBe(true);
    handlers.get("check:click")?.();
    await settle();
    expect(nodes.get("error")?.textContent).toBe("update_check failed");
    expect(nodes.get("manual")?.hidden).toBe(true);
  });
  test("a runtime refusal survives a failed status refresh without offering a manual install", async () => {
    const status = { currentVersion: "2.65.0", latestVersion: "2.66.0", available: true, installing: false, checking: false };
    const message = "The update was downloaded and verified, but the running proxy could not be identified. Installation has not started.";
    let attempted = false;
    const { nodes, handlers } = evaluatePage(name => {
      if (name === "update_install") {
        attempted = true;
        return Promise.reject({ message, manualDownload: false });
      }
      return attempted ? Promise.reject(new Error("unavailable")) : Promise.resolve(status);
    });
    await settle();
    await handlers.get("install:click")?.();
    expect(nodes.get("error")?.textContent).toBe(message);
    expect(nodes.get("manual")?.hidden).toBe(true);
    expect(nodes.get("state")?.textContent).toContain("Check again");
    expect(nodes.get("install")?.disabled).toBe(true);
    expect(nodes.get("check")?.disabled).toBe(false);
  });
  test("a runtime stop failure carries one bounded category into the tray and page", () => {
    const exit = read("desktop/src-tauri/src/exit.rs");
    const runtimeStop = read("desktop/src-tauri/src/runtime_stop.rs");
    const category = runtimeStop.slice(
      runtimeStop.indexOf("pub enum StopFailureCategory"),
      runtimeStop.indexOf("pub struct StopSummary"),
    );
    expect(category).toContain("pub enum StopFailureCategory");
    for (const [reason, variant] of [
      ["access-denied", "AccessDenied"],
      ["unverified-budget", "UnverifiedBudget"],
      ["unbound-wrapper", "UnboundWrapper"],
      ["evidence-unreadable", "EvidenceUnreadable"],
    ] as const) {
      expect(category).toContain(`"${reason}" => Some(Self::${variant})`);
    }
    expect(category).toContain("_ => None");
    expect(category).toContain("the runtime did not stop");
    for (const action of [
      "elevated terminal",
      "retry with `ocx stop` from a terminal",
      "end it, then stop again",
      "could not be read",
      "another program is holding the runtime's port",
    ]) expect(category).toContain(action);
    // Fixed strings only: an unknown reason or raw output cannot reach these messages.
    expect(category).not.toContain("format!");
    expect(category).not.toContain("service stop reason:");

    const summary = runtimeStop.slice(
      runtimeStop.indexOf("impl StopSummary {"),
      runtimeStop.indexOf("pub enum StopResult"),
    );
    expect(summary).toContain("pub fn failure_category(&self) -> StopFailureCategory");
    expect(summary).toContain("StopFailureCategory::from_service_reason");
    expect(summary).toContain("self.port_held_by_foreign == Some(true)");
    expect(summary).toContain("StopFailureCategory::ForeignPortHolder");
    expect(summary).toContain("None => StopFailureCategory::Unknown");
    expect(runtimeStop).toContain("pub fn failure_category(&self) -> Option<StopFailureCategory>");
    expect(runtimeStop).toContain("StopFailure::unknown");
    expect(runtimeStop).toContain("StopFailure::new");

    expect(exit).toContain("Failed(runtime_stop::StopFailureCategory)");
    expect(exit).toContain("DrainFailed(runtime_stop::StopFailureCategory)");
    const drain = exit.slice(
      exit.indexOf("runtime_stop::run(app, deadline).await"),
      exit.indexOf("\nenum Ownership"),
    );
    expect(drain).toContain("if result.is_stopped()");
    expect(drain).toContain("result.failure_category()");
    expect(drain).toContain("DrainVerdict::Failed(category)");
    expect(exit).toContain("Choose Stop proxy in the tray menu, then select Install update again.");
    const restart = updater.slice(updater.indexOf("fn restart("), updater.indexOf("fn package("));
    expect(restart).toContain("readiness.describe()");
    expect(restart).toContain("readiness.recovery(tray_available)");
    expect(restart).not.toContain("diagnostic:");
    expect(updater).toContain("if readiness != RestartReadiness::Ready {");
  });
  describe("a change made outside the page", () => {
    const current = { currentVersion: "2.101.0", latestVersion: null, available: false, installing: false, checking: false };
    const preview = { ...current, latestVersion: "2.102.0-preview.20261228.1", available: true };
    const announced = "window:ocx-update-status";

    test("withdraws an update that the page still offers", async () => {
      let native: object = preview;
      const { nodes, timers, handlers } = evaluatePage(() => Promise.resolve(native));
      await settle();
      expect(nodes.get("install")?.disabled).toBe(false);
      native = current; // previews were turned off in the tray
      handlers.get(announced)?.();
      await settle();
      expect(nodes.get("install")?.disabled).toBe(true);
      expect(nodes.get("state")?.textContent).not.toContain("preview");
      expect(timers.size).toBe(0);
    });

    test("shows an update that was found in the background", async () => {
      let native: object = current;
      const { nodes, handlers } = evaluatePage(() => Promise.resolve(native));
      await settle();
      native = preview;
      handlers.get(announced)?.();
      await settle();
      expect(nodes.get("install")?.disabled).toBe(false);
    });

    test("an older answer never replaces a newer one", async () => {
      const answers: Array<(value: object) => void> = [];
      const { nodes, handlers } = evaluatePage(() => new Promise(resolve => { answers.push(resolve); }));
      answers.shift()!(preview);
      await settle();
      handlers.get(announced)?.();
      handlers.get(announced)?.();
      answers[1]!(current);
      await settle();
      answers[0]!(preview);
      await settle();
      expect(nodes.get("install")?.disabled).toBe(true);
    });

    test("one that arrives during an action is read after it", async () => {
      let finish: (value: object) => void = () => {};
      const { nodes, handlers } = evaluatePage(name => name === "update_check"
        ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(current));
      await settle();
      handlers.get("check:click")?.();
      handlers.get(announced)?.();
      finish(preview);
      await settle();
      await settle();
      expect(nodes.get("install")?.disabled).toBe(true);
    });

    test("keeps the reason of a failed install only while that version is offered", async () => {
      let native: object = preview;
      const { nodes, handlers } = evaluatePage(name => name === "update_install"
        ? Promise.reject({ message: "download failed", manualDownload: true }) : Promise.resolve(native));
      await settle();
      handlers.get("install:click")?.();
      await settle();
      handlers.get(announced)?.();
      await settle();
      expect(nodes.get("error")?.hidden).toBe(false);
      expect(nodes.get("manual")?.hidden).toBe(false);
      native = { ...current, installing: true }; // retried from the tray
      handlers.get(announced)?.();
      await settle();
      expect(nodes.get("error")?.hidden).toBe(true);
    });

    test("withdraws the reason of a failed install with its version", async () => {
      let native: object = preview;
      const { nodes, handlers } = evaluatePage(name => name === "update_install"
        ? Promise.reject({ message: "download failed", manualDownload: true }) : Promise.resolve(native));
      await settle();
      handlers.get("install:click")?.();
      await settle();
      expect(nodes.get("manual")?.hidden).toBe(false);
      native = current; // previews were turned off in the tray
      handlers.get(announced)?.();
      await settle();
      expect(nodes.get("error")?.hidden).toBe(true);
      expect(nodes.get("manual")?.hidden).toBe(true);
    });

    test("is announced by the app for every published state, to its own page only", () => {
      const publisher = updater.slice(updater.indexOf("pub fn start_snapshot_publisher"), updater.indexOf("pub struct PendingUpdate"));
      expect(publisher.indexOf("announce_update_status(&app)")).toBeGreaterThan(publisher.indexOf("borrow_and_update()"));
      expect(publisher.indexOf("announce_update_status(&app)")).toBeLessThan(publisher.indexOf("post_desktop_snapshot"));
      const announce = windowPolicy.slice(windowPolicy.indexOf("pub fn announce_update_status"));
      expect(announce.slice(0, announce.indexOf("\n}\n"))).toContain("require_update_page(&window).is_ok()");
      expect(announce).toContain("new Event('ocx-update-status')");
      expect(page).toContain('"ocx-update-status"');
    });

    test("a failed check is reported until a later check or a change of channel replaces it", async () => {
      const failure = { ...current, checkFailed: true };
      let native: object = preview;
      const { nodes, handlers } = evaluatePage(name => {
        if (name !== "update_check") return Promise.resolve(native);
        native = failure;
        return Promise.reject("the update check failed; try again");
      });
      const announce = async (status: object) => { native = status; handlers.get(announced)?.(); await settle(); };
      await settle();
      handlers.get("check:click")?.();
      handlers.get(announced)?.();
      await settle();
      await settle();
      expect(nodes.get("error")?.hidden).toBe(false);
      expect(nodes.get("error")?.textContent).toContain("check failed");
      expect(nodes.get("state")?.textContent).not.toContain("up to date");
      await announce({ ...current, checking: true }); // previews were turned off in the tray
      expect(nodes.get("error")?.hidden).toBe(true);
      await announce(current);
      expect(nodes.get("error")?.hidden).toBe(true);
      expect(nodes.get("state")?.textContent).toContain("up to date");
      await announce(failure); // a check from the tray or the background
      expect(nodes.get("error")?.hidden).toBe(false);
      expect(nodes.get("error")?.textContent).toContain("check failed");
    });

    test("a check that answers after the page stopped waiting replaces the timeout", async () => {
      let native: object = current;
      const { nodes, timers, handlers } = evaluatePage(name => name === "update_check"
        ? new Promise(() => {}) : Promise.resolve(native));
      await settle();
      handlers.get("check:click")?.();
      native = { ...current, checking: true };
      handlers.get(announced)?.();
      timers.values().next().value?.();
      await settle();
      await settle();
      expect(nodes.get("state")?.textContent).toBe("Checking for updates…");
      expect(nodes.get("error")?.hidden).toBe(false);
      expect(nodes.get("error")?.textContent).toContain("60000 ms");
      [...timers.values()].at(-1)?.(); // the page asks again while the app still checks
      await settle();
      expect(nodes.get("error")?.hidden).toBe(false);
      native = preview;
      handlers.get(announced)?.();
      await settle();
      expect(nodes.get("error")?.hidden).toBe(true);
      expect(nodes.get("install")?.disabled).toBe(false);
    });

    test("a dashboard that does not open and a failed check are both reported", async () => {
      const failure = { ...current, checkFailed: true };
      let native: object = current;
      const { nodes, handlers } = evaluatePage(name => name === "return_to_dashboard"
        ? Promise.reject(new Error("no dashboard")) : Promise.resolve(native));
      const announce = async (status: object) => { native = status; handlers.get(announced)?.(); await settle(); };
      await settle();
      handlers.get("back:click")?.();
      await settle();
      for (const [status, failed] of [[current, false], [failure, true], [{ ...current, checking: true }, false]] as const) {
        await announce(status);
        expect(nodes.get("back-error")?.hidden).toBe(false);
        expect(nodes.get("back-error")?.textContent).toBe("no dashboard");
        expect(nodes.get("error")?.hidden).toBe(!failed);
      }
      handlers.get("check:click")?.();
      expect(nodes.get("back-error")?.hidden).toBe(true);
    });

    test("a status that cannot be read never hides that a check is still unanswered", async () => {
      let answers = true;
      let native: object = current;
      const { nodes, timers, handlers } = evaluatePage(name => name === "update_check" || !answers
        ? new Promise(() => {}) : Promise.resolve(native));
      const fire = async () => { [...timers.values()].at(-1)?.(); await settle(); await settle(); };
      await settle();
      handlers.get("check:click")?.();
      native = { ...current, checking: true };
      handlers.get(announced)?.();
      await fire(); // the check deadline
      answers = false;
      await fire(); // the next poll
      await fire(); // and its deadline
      expect(nodes.get("error")?.textContent).toContain("60000 ms");
      answers = true;
      await fire();
      expect(nodes.get("error")?.hidden).toBe(false);
      expect(nodes.get("error")?.textContent).toContain("60000 ms");
      native = current;
      await fire();
      expect(nodes.get("error")?.hidden).toBe(true);
    });

    test("an installation that fails after the page stopped waiting shows its reason", async () => {
      let native: object = preview;
      let fail: (cause: object) => void = () => {};
      const { nodes, timers, handlers } = evaluatePage(name => name === "update_install"
        ? new Promise((_, reject) => { fail = reject; }) : Promise.resolve(native));
      const announce = async () => { handlers.get(announced)?.(); await settle(); };
      await settle();
      handlers.get("install:click")?.();
      native = { ...current, installing: true };
      timers.values().next().value?.();
      await settle();
      await announce();
      expect(nodes.get("error")?.textContent).toContain("600000 ms");
      native = preview; // the app offers the version again just before it answers
      await announce();
      fail({ message: "download failed", manualDownload: true });
      await settle();
      await announce();
      expect(nodes.get("error")?.hidden).toBe(false);
      expect(nodes.get("error")?.textContent).toContain("download failed");
      expect(nodes.get("release")?.textContent).toContain("2.102.0-preview.20261228.1");
      expect(nodes.get("install")?.disabled).toBe(false);
      native = current; // previews were turned off in the tray
      await announce();
      expect(nodes.get("error")?.hidden).toBe(true);
    });

    test("a late answer explains an offered version and brings back no withdrawn one", async () => {
      for (const withdrawn of [true, false]) {
        let native: object = preview;
        let fail: (cause: object) => void = () => {};
        const { nodes, timers, handlers } = evaluatePage(name => name === "update_install"
          ? new Promise((_, reject) => { fail = reject; })
          : name === "return_to_dashboard" ? Promise.reject(new Error("no dashboard")) : Promise.resolve(native));
        const announce = async () => { handlers.get(announced)?.(); await settle(); };
        await settle();
        handlers.get("install:click")?.();
        native = { ...current, installing: true };
        timers.values().next().value?.();
        await settle();
        handlers.get("back:click")?.();
        await settle();
        expect(nodes.get("error")?.textContent).toContain("600000 ms");
        expect(nodes.get("error")?.hidden).toBe(false);
        native = withdrawn ? current : preview; // the installation failed, and the person may have opted out since
        await announce();
        expect(nodes.get("error")?.hidden).toBe(withdrawn);
        fail({ message: "download failed", manualDownload: true });
        await settle();
        await announce();
        expect(nodes.get("error")?.hidden).toBe(withdrawn);
        if (!withdrawn) expect(nodes.get("error")?.textContent).toContain("download failed");
        expect(nodes.get("back-error")?.textContent).toBe("no dashboard");
        expect(nodes.get("back-error")?.hidden).toBe(false);
      }
    });

    test("a status read before the late answer cannot remove its reason", async () => {
      let fail: (cause: object) => void = () => {};
      const reads: Array<(value: object) => void> = [];
      const { nodes, timers, handlers } = evaluatePage(name => name === "update_install"
        ? new Promise((_, reject) => { fail = reject; }) : new Promise(resolve => { reads.push(resolve); }));
      reads.shift()!(preview);
      await settle();
      handlers.get("install:click")?.();
      timers.values().next().value?.();
      await settle(); // the page reads the status after the timeout
      fail({ message: "download failed", manualDownload: true });
      await settle();
      reads.shift()!({ ...current, installing: true });
      await settle();
      await settle();
      reads.shift()!(preview);
      await settle();
      expect(nodes.get("error")?.hidden).toBe(false);
      expect(nodes.get("error")?.textContent).toContain("download failed");
      expect(nodes.get("install")?.disabled).toBe(false);
    });

    test("an update that can be installed during a check is named", async () => {
      const { nodes } = evaluatePage(() => Promise.resolve({ ...preview, checking: true }));
      await settle();
      expect(nodes.get("install")?.disabled).toBe(false);
      expect(nodes.get("state")?.textContent).toContain(preview.latestVersion);
    });

    test("an installation names the version that the person saw", async () => {
      const installs: unknown[] = [];
      const { handlers } = evaluatePage((name, args) => {
        if (name === "update_install") installs.push(args);
        return Promise.resolve(preview);
      });
      await settle();
      handlers.get("install:click")?.();
      await settle();
      expect(installs).toEqual([{ version: preview.latestVersion }]);
    });

    test("gets a failed check from the phase that every check and change of channel sets", () => {
      const status = updater.slice(updater.indexOf("pub fn page_status"), updater.indexOf("pub fn page_status") + 1200);
      expect(status).toContain('check_failed: phase == "error"');
      expect(status).toContain('checking: phase == "checking"');
    });
  });
  test("a page check superseded by a tray check stays checking until the tray result settles", async () => {
    const current = { currentVersion: "2.65.0", latestVersion: null, available: false, installing: false, checking: false };
    const checking = { ...current, checking: true };
    const trayResult = { ...current, latestVersion: "2.66.0", available: true };
    let nativeStatus = current;
    const { nodes, timers, handlers } = evaluatePage(name => {
      if (name === "update_check") { nativeStatus = checking; return Promise.resolve(checking); }
      if (name === "update_status") return Promise.resolve(nativeStatus);
      return Promise.reject(new Error("unexpected command"));
    });
    await settle();
    handlers.get("check:click")?.();
    await settle();
    expect(nodes.get("state")?.textContent).toBe("Checking for updates…");
    expect(nodes.get("state")?.textContent).not.toContain("up to date");
    nativeStatus = trayResult; // the newer tray/background generation completes
    const timer = [...timers.entries()][0];
    if (!timer) throw new Error("checking status did not schedule a poll");
    const [pollId, poll] = timer;
    timers.delete(pollId);
    poll();
    await settle();
    expect(nodes.get("state")?.textContent).toContain("Update v2.66.0 is available");
    expect(nodes.get("install")?.disabled).toBe(false);
    expect(timers.size).toBe(0);
  });
});
