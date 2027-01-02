import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GATEWAY_CLIENTS, type GatewayClientContext } from "../../src/integrations/gateway-clients";
import * as gatewayIO from "../../src/integrations/gateway-clients/io";

const target = { url: "http://127.0.0.1:10100", apiKey: "opencodex-local", defaultModel: "managed-model" };
const start = "# >>> opencodex agy >>>";
const end = "# <<< opencodex agy <<<";
let root: string;
let ctx: GatewayClientContext;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ocx-gw-restore-")));
  ctx = { home: join(root, "home"), platform: "linux", env: { SHELL: "/bin/zsh" }, stateDir: join(root, "state") };
  mkdirSync(join(ctx.home, ".antigravity"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const read = (path: string) => readFileSync(path, "utf8");
const record = (id: string) => join(ctx.stateDir, "gateway-clients", id + ".json");
const settings = () => join(ctx.home, ".antigravity", "settings.json");
const modernSettings = () => join(ctx.home, ".gemini", "config", "config.json");
const originalSettings = {
  theme: "dark",
  gateway: { enabled: false },
  models: { defaultModelId: "mine", list: [{ modelId: "mine" }] },
};

const markerDamage = [
  ["a missing closing marker", (text: string) => text.replace(end, "")],
  ["a missing opening marker", (text: string) => text.replace(start, "")],
  ["both markers missing", (text: string) => text.replace(start, "").replace(end, "")],
  ["an inline closing marker", (text: string) => text.replace(end, "# unrelated " + end)],
  ["nested markers", (text: string) => text.replace(end, start + "\necho inside-another-block\n" + end)],
  ["duplicate marker pairs", (text: string) => text + text.slice(text.indexOf(start))],
] as const;

test.each(markerDamage)("agy refuses to disconnect or reconnect a profile with %s", (_label, damage) => {
  const agy = GATEWAY_CLIENTS.agy;
  const bash = join(ctx.home, ".bashrc");
  const zsh = join(ctx.home, ".zshrc");
  writeFileSync(bash, "# bash\n");
  writeFileSync(zsh, "# zsh\n");
  expect(agy.connect(ctx, target).ok).toBe(true);
  const connectedBash = read(bash);
  const connectedZsh = read(zsh);
  const afterBlock = "export KEEP_ME=1\n";
  const damaged = damage(connectedZsh) + afterBlock;
  writeFileSync(zsh, damaged);
  const saved = read(record("agy"));

  expect(agy.disconnect(ctx)).toMatchObject({
    ok: false, code: "agy-profile-restore-required", profilePath: "~/.zshrc", changed: false, changedFiles: [],
  });
  expect(read(bash)).toBe(connectedBash);
  expect(read(zsh)).toBe(damaged);
  expect(read(record("agy"))).toBe(saved);
  expect(agy.status(ctx, target).state).toBe("drifted");

  expect(agy.connect(ctx, { ...target, url: "http://127.0.0.1:10200" })).toMatchObject({
    ok: false, code: "agy-profile-restore-required", profilePath: "~/.zshrc", changed: false, changedFiles: [],
  });
  expect(read(bash)).toBe(connectedBash);
  expect(read(zsh)).toBe(damaged);
  expect(read(record("agy"))).toBe(saved);

  writeFileSync(zsh, connectedZsh + afterBlock);
  expect(agy.disconnect(ctx)).toMatchObject({ ok: true, restore: "path-wise" });
  expect(read(bash)).toBe("# bash\n");
  expect(read(zsh)).toBe("# zsh\n\n" + afterBlock);
  expect(existsSync(record("agy"))).toBe(false);
});

test("agy refuses a first connect to a profile with reversed markers", () => {
  const profile = join(ctx.home, ".zshrc");
  const original = [end, "# profile", start].join("\r\n");
  writeFileSync(profile, original);

  expect(GATEWAY_CLIENTS.agy.connect(ctx, target)).toMatchObject({
    ok: false, code: "unsupported-file", changed: false, changedFiles: [],
  });
  expect(read(profile)).toBe(original);
  expect(existsSync(record("agy"))).toBe(false);
});

test("agy retries an interrupted path-wise restore without rewriting the restored profile", () => {
  const agy = GATEWAY_CLIENTS.agy;
  const bash = join(ctx.home, ".bashrc");
  const zsh = join(ctx.home, ".zshrc");
  writeFileSync(bash, "# bash\n");
  writeFileSync(zsh, "# zsh\n");
  expect(agy.connect(ctx, target).ok).toBe(true);
  const edit = "export KEEP_ME=1\n";
  writeFileSync(bash, read(bash) + edit);
  writeFileSync(zsh, read(zsh) + edit);

  const write = gatewayIO.writeClientFile;
  const fault = spyOn(gatewayIO, "writeClientFile").mockImplementation((...args) => {
    if (args[1] === zsh) throw new Error("fixture interrupted the second restore");
    write(...args);
  });
  try {
    expect(agy.disconnect(ctx)).toMatchObject({ ok: false, code: "io-error", changedFiles: [bash] });
  } finally {
    fault.mockRestore();
  }
  expect(read(bash)).toBe("# bash\n\n" + edit);
  expect(existsSync(record("agy"))).toBe(true);

  expect(agy.disconnect(ctx)).toMatchObject({ ok: true, restore: "path-wise", changedFiles: [zsh] });
  expect(read(bash)).toBe("# bash\n\n" + edit);
  expect(read(zsh)).toBe("# zsh\n\n" + edit);
  expect(existsSync(record("agy"))).toBe(false);
});

test("Antigravity restores reordered gateway keys and preserves unrelated edits", () => {
  const app = GATEWAY_CLIENTS.antigravity;
  writeFileSync(settings(), JSON.stringify(originalSettings));
  expect(app.connect(ctx, target).ok).toBe(true);
  const connected = JSON.parse(read(settings()));
  const gateway = Object.fromEntries(Object.entries(connected.gateway).reverse());
  writeFileSync(settings(), JSON.stringify({ ...connected, gateway, theme: "light" }));

  expect(app.disconnect(ctx)).toMatchObject({ ok: true, restore: "path-wise" });
  expect(JSON.parse(read(settings()))).toEqual({ ...originalSettings, theme: "light" });
  expect(existsSync(record("antigravity"))).toBe(false);
});

test.each(["gateway", "models.defaultModelId", "models.list"])(
  "Antigravity refuses to restore a changed %s and keeps the settings and record",
  path => {
    const app = GATEWAY_CLIENTS.antigravity;
    writeFileSync(settings(), JSON.stringify(originalSettings));
    expect(app.connect(ctx, target).ok).toBe(true);
    const saved = read(record("antigravity"));
    const applied = JSON.parse(read(settings()));
    const edited = structuredClone(applied);
    if (path === "gateway") edited.gateway.url = "https://custom.example";
    if (path === "models.defaultModelId") edited.models.defaultModelId = "another-model";
    if (path === "models.list") edited.models.list = [{ modelId: "another-model" }];
    const changed = JSON.stringify({ ...edited, theme: "light" });
    writeFileSync(settings(), changed);

    expect(app.disconnect(ctx)).toMatchObject({
      ok: false, code: "unsupported-file", changed: false, changedFiles: [],
      message: expect.stringContaining(path),
    });
    expect(read(settings())).toBe(changed);
    expect(read(record("antigravity"))).toBe(saved);

    writeFileSync(settings(), JSON.stringify({ ...applied, theme: "light" }));
    expect(app.disconnect(ctx)).toMatchObject({ ok: true, restore: "path-wise" });
    expect(JSON.parse(read(settings()))).toEqual({ ...originalSettings, theme: "light" });
    expect(existsSync(record("antigravity"))).toBe(false);
  },
);

function seedLegacyConnection() {
  const original = JSON.stringify(originalSettings, null, 2) + "\n";
  const gateway = { enabled: true, url: target.url, apiKey: target.apiKey, wireProtocol: "openai" };
  const connected = JSON.stringify({ ...originalSettings, gateway, models: { defaultModelId: target.defaultModel } }, null, 2) + "\n";
  const saved = {
    version: 1, path: settings(), originalBytes: Buffer.from(original).toString("base64"), createdDirs: [],
    prior: {
      gateway: { present: true, value: originalSettings.gateway },
      defaultModelId: { present: true, value: originalSettings.models.defaultModelId },
      list: { present: true, value: originalSettings.models.list }, modelsPresent: true,
    },
    written: { gateway, defaultModelId: target.defaultModel },
    writtenSha256: gatewayIO.sha256(Buffer.from(connected)),
  };
  writeFileSync(settings(), connected);
  mkdirSync(dirname(record("antigravity")), { recursive: true });
  writeFileSync(record("antigravity"), JSON.stringify(saved));
  return { original, saved };
}

test.each([false, true])("Antigravity restores a single-file v1 record with modern settings present = %s", modernExists => {
  const { original } = seedLegacyConnection();
  const modern = '{"theme":"modern","models":{"defaultModelId":"native-model"}}\n';
  if (modernExists) {
    mkdirSync(dirname(modernSettings()), { recursive: true });
    writeFileSync(modernSettings(), modern);
  }
  const app = GATEWAY_CLIENTS.antigravity;
  expect(app.status(ctx, target).state).toBe("drifted");
  expect(app.disconnect(ctx)).toMatchObject({ ok: true, restore: "exact", changedFiles: [settings()] });
  expect(read(settings())).toBe(original);
  expect(existsSync(modernSettings())).toBe(modernExists);
  if (modernExists) expect(read(modernSettings())).toBe(modern);
  expect(existsSync(record("antigravity"))).toBe(false);
});

test("Antigravity keeps a single-file v1 original when reconnect adds modern settings", () => {
  const { original, saved } = seedLegacyConnection();
  const app = GATEWAY_CLIENTS.antigravity;
  expect(app.connect(ctx, target).ok).toBe(true);
  expect(app.status(ctx, target).state).toBe("connected");
  const upgraded = JSON.parse(read(record("antigravity")));
  expect(upgraded).toMatchObject({ version: 1 });
  expect(upgraded.files).toHaveLength(2);
  expect(upgraded.files.find((file: { path: string }) => file.path === settings())).toMatchObject({
    originalBytes: saved.originalBytes, prior: saved.prior,
  });
  expect(upgraded.files.find((file: { path: string }) => file.path === modernSettings())).toMatchObject({ originalBytes: null });
  expect(app.connect(ctx, { ...target, defaultModel: "second-model" }).ok).toBe(true);
  expect(app.disconnect(ctx)).toMatchObject({ ok: true, restore: "exact" });
  expect(read(settings())).toBe(original);
  expect(existsSync(join(ctx.home, ".gemini"))).toBe(false);
  expect(existsSync(record("antigravity"))).toBe(false);
});

test("Antigravity restores lists edited between connects without replacing the original gateway", () => {
  const app = GATEWAY_CLIENTS.antigravity;
  writeFileSync(settings(), JSON.stringify(originalSettings));
  expect(app.connect(ctx, target).ok).toBe(true);
  for (const path of [settings(), modernSettings()]) {
    const doc = JSON.parse(read(path));
    doc.models.list = path === settings() ? [{ modelId: "second" }] : [];
    writeFileSync(path, JSON.stringify(doc));
  }
  expect(app.connect(ctx, target).ok).toBe(true);
  expect(JSON.parse(read(settings())).models.list).toBeUndefined();
  expect(app.connect(ctx, target).ok).toBe(true);
  expect(app.disconnect(ctx)).toMatchObject({ ok: true, restore: "path-wise" });
  expect(JSON.parse(read(settings()))).toEqual({ ...originalSettings, models: { ...originalSettings.models, list: [{ modelId: "second" }] } });
  expect(JSON.parse(read(modernSettings()))).toEqual({ models: { list: [] } });
});

test.each([false, true])("Antigravity reconnect preserves both originals with unrelated edits = %s", edited => {
  const app = GATEWAY_CLIENTS.antigravity;
  const modernOriginal = { ...originalSettings, theme: "modern", models: { defaultModelId: "modern-model", list: [{ modelId: "modern-model" }] } };
  const legacyBytes = JSON.stringify(originalSettings, null, 4) + "\n";
  const modernBytes = "\ufeff" + JSON.stringify(modernOriginal, null, 2).replace(/\n/g, "\r\n") + "\r\n";
  mkdirSync(dirname(modernSettings()), { recursive: true });
  writeFileSync(modernSettings(), modernBytes);
  writeFileSync(settings(), legacyBytes);
  expect(app.connect(ctx, target)).toMatchObject({ ok: true, changedFiles: [modernSettings(), settings()] });
  if (edited) {
    for (const path of [modernSettings(), settings()]) {
      const connected = JSON.parse(read(path).replace(/^\ufeff/, ""));
      writeFileSync(path, JSON.stringify({ ...connected, theme: "light", unrelated: path }));
    }
  }
  expect(app.connect(ctx, { ...target, url: "http://127.0.0.1:10200", defaultModel: "second-model" }).ok).toBe(true);
  const saved = JSON.parse(read(record("antigravity")));
  expect(saved).toMatchObject({ version: 1 });
  expect(saved.files).toHaveLength(2);
  expect(saved.files.find((file: { path: string }) => file.path === modernSettings()).originalBytes).toBe(Buffer.from(modernBytes).toString("base64"));
  expect(saved.files.find((file: { path: string }) => file.path === settings()).originalBytes).toBe(Buffer.from(legacyBytes).toString("base64"));
  expect(app.disconnect(ctx)).toMatchObject({ ok: true, restore: edited ? "path-wise" : "exact" });
  if (edited) {
    expect(JSON.parse(read(modernSettings()))).toEqual({ ...modernOriginal, theme: "light", unrelated: modernSettings() });
    expect(JSON.parse(read(settings()))).toEqual({ ...originalSettings, theme: "light", unrelated: settings() });
  } else {
    expect(read(modernSettings())).toBe(modernBytes);
    expect(read(settings())).toBe(legacyBytes);
  }
  expect(existsSync(record("antigravity"))).toBe(false);
});

test.each(["disconnect", "reconnect"])("Antigravity recovers a failed second settings write by %s", recovery => {
  const app = GATEWAY_CLIENTS.antigravity;
  const legacy = JSON.stringify(originalSettings, null, 4) + "\n";
  const modern = '{"theme":"modern","models":{"defaultModelId":"modern-model"}}\n';
  mkdirSync(dirname(modernSettings()), { recursive: true });
  writeFileSync(modernSettings(), modern);
  writeFileSync(settings(), legacy);
  const write = gatewayIO.writeClientFile;
  const fault = spyOn(gatewayIO, "writeClientFile").mockImplementation((...args) => {
    if (args[1] === settings()) throw new Error("fixture interrupted the second settings write");
    write(...args);
  });
  try {
    expect(app.connect(ctx, target)).toMatchObject({ ok: false, code: "io-error", changed: true, changedFiles: [modernSettings()] });
  } finally {
    fault.mockRestore();
  }
  expect(JSON.parse(read(modernSettings())).gateway.url).toBe(target.url);
  expect(read(settings())).toBe(legacy);
  const saved = JSON.parse(read(record("antigravity")));
  expect(saved).toMatchObject({ version: 1 });
  expect(saved.files).toHaveLength(2);
  const pending = saved.files.find((file: { path: string }) => file.path === settings());
  expect(pending).toMatchObject({
    originalBytes: Buffer.from(legacy).toString("base64"),
    pending: { written: { gateway: { url: target.url }, defaultModelId: target.defaultModel } },
  });
  expect(app.status(ctx, target).state).toBe("drifted");
  if (recovery === "reconnect") {
    expect(app.connect(ctx, target).ok).toBe(true);
    expect(app.status(ctx, target).state).toBe("connected");
  }
  expect(app.disconnect(ctx)).toMatchObject({ ok: true, restore: "exact" });
  expect(read(modernSettings())).toBe(modern);
  expect(read(settings())).toBe(legacy);
  expect(existsSync(record("antigravity"))).toBe(false);
});

test("Antigravity retries a partial restore without revisiting the restored modern file", () => {
  const app = GATEWAY_CLIENTS.antigravity;
  mkdirSync(dirname(modernSettings()), { recursive: true });
  for (const path of [modernSettings(), settings()]) writeFileSync(path, JSON.stringify(originalSettings));
  expect(app.connect(ctx, target).ok).toBe(true);
  for (const path of [modernSettings(), settings()]) {
    writeFileSync(path, JSON.stringify({ ...JSON.parse(read(path)), theme: "light" }));
  }
  const write = gatewayIO.writeClientFile;
  const fault = spyOn(gatewayIO, "writeClientFile").mockImplementation((...args) => {
    if (args[1] === settings()) throw new Error("fixture interrupted the second settings restore");
    write(...args);
  });
  try {
    expect(app.disconnect(ctx)).toMatchObject({ ok: false, code: "io-error", changed: true, changedFiles: [modernSettings()] });
  } finally {
    fault.mockRestore();
  }
  expect(JSON.parse(read(modernSettings()))).toEqual({ ...originalSettings, theme: "light" });
  expect(JSON.parse(read(settings())).gateway.url).toBe(target.url);
  expect(existsSync(record("antigravity"))).toBe(true);
  const modernEdit = JSON.stringify({ ...JSON.parse(read(modernSettings())), gateway: { enabled: true, url: "https://user.example" } });
  writeFileSync(modernSettings(), modernEdit);
  expect(app.disconnect(ctx)).toMatchObject({ ok: true, restore: "path-wise", changedFiles: [settings()] });
  expect(read(modernSettings())).toBe(modernEdit);
  expect(JSON.parse(read(settings()))).toEqual({ ...originalSettings, theme: "light" });
  expect(existsSync(record("antigravity"))).toBe(false);
});

test("Antigravity retries after a restored file could not be removed from the journal", () => {
  const app = GATEWAY_CLIENTS.antigravity;
  const modernOriginal = '{\n    "theme" : "modern"\n}\n';
  const legacyOriginal = '{ "theme" : "legacy" }\n';
  mkdirSync(dirname(modernSettings()), { recursive: true });
  writeFileSync(modernSettings(), modernOriginal);
  writeFileSync(settings(), legacyOriginal);
  expect(app.connect(ctx, target).ok).toBe(true);

  const write = gatewayIO.writeStash;
  let writes = 0;
  const fault = spyOn(gatewayIO, "writeStash").mockImplementation((...args) => {
    writes += 1;
    if (writes === 2) throw new Error("fixture interrupted journal retirement");
    write(...args);
  });
  try {
    expect(app.disconnect(ctx)).toMatchObject({
      ok: false, code: "io-error", changedFiles: [modernSettings()],
    });
  } finally {
    fault.mockRestore();
  }
  expect(read(modernSettings())).toBe(modernOriginal);
  expect(JSON.parse(read(settings())).gateway.url).toBe(target.url);
  expect(existsSync(record("antigravity"))).toBe(true);

  expect(app.disconnect(ctx)).toMatchObject({ ok: true, changedFiles: [settings()] });
  expect(read(modernSettings())).toBe(modernOriginal);
  expect(read(settings())).toBe(legacyOriginal);
  expect(existsSync(record("antigravity"))).toBe(false);
});
