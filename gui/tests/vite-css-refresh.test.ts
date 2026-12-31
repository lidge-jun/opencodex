import { afterEach, expect, jest, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, normalizePath, type ViteDevServer } from "vite";

let server: ViteDevServer | undefined;
let root: string | undefined;

afterEach(async () => {
  jest.useRealTimers();
  await server?.close();
  server = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

async function fixture(watch?: ViteDevServer["config"]["server"]["watch"]) {
  root = mkdtempSync(join(tmpdir(), "ocx-css-"));
  const src = join(root, "src");
  const nested = join(src, "palette");
  mkdirSync(nested, { recursive: true });
  const file = normalizePath(join(nested, "color.css"));
  const css = (color: string) => `.probe { --probe-color: ${color}; }\n`;
  writeFileSync(join(src, "theme.css"), '@import "./palette/color.css";\n');
  writeFileSync(file, css("red"));
  server = await createServer({
    root,
    configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    cacheDir: join(root, "cache"),
    envFile: false,
    logLevel: "silent",
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, watch },
  });
  const vite = server;
  const read = async () => (await vite.transformRequest("/src/theme.css"))?.code;
  expect(await read()).toContain("--probe-color: red");
  const watcher = vite.watcher;
  const emit = watcher.emit.bind(watcher);
  // Only the injected raw event should report the replacement to the real Vite transform cache.
  watcher.unwatch(file);
  watcher.emit = function (event, ...args) {
    return event === "raw" ? false : emit(event, ...args);
  };
  const changes: string[] = [];
  watcher.on("change", path => changes.push(path));
  function replace(color: string) {
    writeFileSync(join(src, "editor.tmp"), css(color));
    renameSync(join(src, "editor.tmp"), file);
  }
  return { file, src, read, replace, emit, changes, vite };
}

test("an imported CSS replacement refreshes the cached importer when the normal change is lost", async () => {
  const { file, src, read, replace, emit, changes } = await fixture();
  jest.useFakeTimers();
  emit("raw", "change", "theme.css", { watchedPath: src });
  emit("raw", "change", "palette/color.css", { watchedPath: src });
  jest.advanceTimersByTime(250);
  jest.useRealTimers();
  expect(changes).toEqual([]);
  replace("green");
  expect(await read()).toContain("--probe-color: red");
  jest.useFakeTimers();
  emit("raw", "rename", "palette/color.css", { watchedPath: src });
  jest.advanceTimersByTime(60);
  replace("blue");
  emit("raw", "rename", "palette/color.css", { watchedPath: src });
  jest.advanceTimersByTime(65);
  expect(changes).toEqual([]);
  jest.advanceTimersByTime(100);
  jest.useRealTimers();
  expect(changes).toEqual([file]);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(await read()).toContain("--probe-color: blue");
});

test("a handled save is not repeated, but a later write to the same CSS file is recovered", async () => {
  const { file, read, replace, emit, changes } = await fixture();
  jest.useFakeTimers();
  replace("green");
  emit("raw", "moved", file, { event: "moved" });
  emit("change", file);
  jest.advanceTimersByTime(250);
  jest.useRealTimers();
  expect(changes).toEqual([file]);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(await read()).toContain("--probe-color: green");
  jest.useFakeTimers();
  writeFileSync(file, ".probe { --probe-color: yellow; }\n");
  emit("raw", "change", "color.css", { watchedPath: file });
  jest.advanceTimersByTime(250);
  jest.useRealTimers();
  expect(changes).toEqual([file, file]);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(await read()).toContain("--probe-color: yellow");
});

test("custom atomic watch policy owns replacement notifications", async () => {
  const { file, replace, emit, changes } = await fixture({ atomic: false });
  jest.useFakeTimers();
  replace("green");
  emit("raw", "created", file, {});
  jest.advanceTimersByTime(500);
  expect(changes).toEqual([]);
});

test("a delayed timer for a handled write cannot preempt the next native notification", async () => {
  const { file, src, replace, emit, changes } = await fixture();
  jest.useFakeTimers();
  replace("green");
  emit("raw", "rename", "palette/color.css", { watchedPath: src });
  emit("change", file);
  emit("raw", "change", "color.css", { watchedPath: file });
  replace("blue");
  jest.advanceTimersByTime(250);
  expect(changes).toEqual([file]);
  emit("raw", "rename", "palette/color.css", { watchedPath: src });
  emit("change", file);
  jest.advanceTimersByTime(250);
  expect(changes).toEqual([file, file]);
});

test("unloaded CSS and a pending replacement at shutdown leave the watcher quiet", async () => {
  const { file, src, replace, emit, changes, vite } = await fixture();
  const other = join(src, "unloaded.css");
  writeFileSync(other, ".unloaded { color: red; }");
  jest.useFakeTimers();
  emit("raw", "moved", other, {});
  jest.advanceTimersByTime(250);
  expect(changes).toEqual([]);
  const calls: string[] = [];
  const watcher = vite.watcher;
  const forward = watcher.emit.bind(watcher);
  watcher.emit = (event, ...args) => {
    if (event === "change") calls.push(args[0]);
    return forward(event, ...args);
  };
  replace("blue");
  emit("raw", "created", file, {});
  await vite.close();
  server = undefined;
  jest.advanceTimersByTime(250);
  expect(calls).toEqual([]);
});
