import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { repoPath } from "../helpers/repo-root";

/**
 * Hidden tray windows must suspend WebView2 rendering and freeze page animations (#9596).
 *
 * Tauri's `WebviewWindow::hide` and `WebviewWindowBuilder::visible(false)` only toggle the outer
 * OS window (`tao`), leaving WebView2's `ICoreWebView2Controller` at `IsVisible = true`. While
 * that stays true, Chromium keeps compositing infinite CSS animations at ~6-7% GPU even when
 * every desktop window sits hidden in the Windows system tray.
 *
 * Defense in depth:
 * 1. Native shell syncs the inner `tauri::Webview` visibility (`show()`/`hide()`, which invokes
 *    `ICoreWebView2Controller::SetIsVisible` on Windows) on show, hide, and hidden build paths
 *    for both `main` and `usage-popup`, and routes `exit::hide_windows` through `popup::hide`.
 * 2. Both visibility bridges mirror `data-host-hidden` onto `<html>`, and both the dashboard/tray
 *    base layer and bootstrap HTML freeze CSS animations and transitions while hidden.
 * 3. The bootstrap page exits its spinning `running` state when startup settles on `ready`.
 */
const SRC = "desktop/src-tauri/src";
const WINDOW = repoPath(`${SRC}/window.rs`);
const LIB = repoPath(`${SRC}/lib.rs`);
const POPUP = repoPath(`${SRC}/popup.rs`);
const EXIT = repoPath(`${SRC}/exit.rs`);
const BOOTSTRAP_HTML = repoPath("desktop/ui/index.html");
const BASE_CSS = repoPath("gui/src/design/base.css");

function code(path: string): string {
  return readFileSync(path, "utf8").replace(/\/\/[^\n]*/g, "");
}

function body(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start).toBeGreaterThan(-1);
  const rest = source.slice(start);
  return rest.slice(0, rest.indexOf("\n}"));
}

describe("hidden desktop webview suspension (#9596)", () => {
  test("window.rs synchronizes the inner Webview visibility on Windows and mirrors data-host-hidden", () => {
    const windowSrc = code(WINDOW);
    const sync = body(windowSrc, "pub fn set_webview_visible(");
    expect(sync).toContain('cfg!(target_os = "windows")');
    expect(sync).toContain("window.as_ref()");
    expect(sync).toContain("webview.show()");
    expect(sync).toContain("webview.hide()");

    const show = body(windowSrc, "pub fn show(");
    expect(show).toContain("set_webview_visible(window, true)");
    expect(show.indexOf("set_webview_visible(window, true)")).toBeLessThan(
      show.indexOf("window.show()"),
    );

    const hide = body(windowSrc, "pub fn hide(");
    expect(hide).toContain("set_webview_visible(window, false)");
    expect(hide.indexOf("set_webview_visible(window, false)")).toBeGreaterThan(
      hide.indexOf("window.hide()"),
    );

    const report = body(windowSrc, "pub fn report_visibility(");
    expect(report).toContain("data-host-hidden");
  });

  test("lib.rs suspends the hidden main webview on autostart launch", () => {
    const lib = code(LIB);
    const branch = lib.slice(
      lib.indexOf("if startup::LaunchOrigin::detect() == startup::LaunchOrigin::User"),
      lib.indexOf("recovery::register(app.handle());"),
    );
    expect(branch).toContain("window::show(&window)");
    expect(branch).toContain("window::set_webview_visible(&window, false)");
  });

  test("popup.rs suspends its webview on hidden build and hide, resumes on show, and mirrors data-host-hidden", () => {
    const popup = code(POPUP);
    const show = body(popup, "pub fn show(");
    expect(show).toContain("window::set_webview_visible(&popup, true)");
    expect(show.indexOf("window::set_webview_visible(&popup, true)")).toBeLessThan(
      show.indexOf("popup.show()?"),
    );

    const hide = body(popup, "pub fn hide(");
    expect(hide).toContain("window::set_webview_visible(&popup, false)");

    const ensure = body(popup, "fn ensure(");
    expect(ensure).toContain("window::set_webview_visible(&popup, false)");

    const setVis = body(popup, "fn set_visibility(");
    expect(setVis).toContain("data-host-hidden");
    expect(popup.slice(popup.indexOf("ESCAPE_INITIALIZATION_SCRIPT"), popup.indexOf("fn initialization_script("))).toContain(
      "data-host-hidden",
    );
    const initScript = body(popup, "fn initialization_script(");
    expect(initScript).toContain("if (document.documentElement)");
    expect(initScript).toContain("DOMContentLoaded");
  });

  test("exit::hide_windows hides the tray popup through popup::hide so its bridge and webview suspend", () => {
    const exit = code(EXIT);
    const hideWindows = body(exit, "fn hide_windows(");
    expect(hideWindows).toContain("crate::popup::hide(app)");
  });

  test("bootstrap page stops spinning once ready and freezes animations under data-host-hidden", () => {
    const html = readFileSync(BOOTSTRAP_HTML, "utf8");
    expect(html).toContain("html[data-host-hidden]");
    expect(html).toMatch(/html\[data-host-hidden\][^{]*\{[^}]*animation:\s*none\s*!important/);
    expect(html).toContain('progress.phase === "ready"');
    expect(html).toMatch(/ready\s*\?\s*"idle"\s*:\s*"running"/);
  });

  test("GUI base layer freezes animations and transitions while html[data-host-hidden] is set", () => {
    const css = readFileSync(BASE_CSS, "utf8");
    expect(css).toContain("html[data-host-hidden]");
    expect(css).toMatch(/html\[data-host-hidden\][^{]*\{[^}]*animation:\s*none\s*!important/);
    expect(css).toMatch(/html\[data-host-hidden\][^{]*\{[^}]*transition:\s*none\s*!important/);
  });
});
