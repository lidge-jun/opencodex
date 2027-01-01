import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fixturePath, repoPath } from "../helpers/repo-root";
import { desktopUpdateSigner } from "../helpers/desktop-update-signer";
import { acquireBounded, DesktopAcquireError, type AcquireResponse } from "../../src/desktop-update/acquire";
import type { PayloadApplier } from "../../src/desktop-update/apply";
import { listedPreviews } from "../../src/desktop-update/channel";
import { parseHeadlessArgs } from "../../src/desktop-update/cli";
import { runHeadlessDesktopUpdate, type HeadlessDeps } from "../../src/desktop-update/headless";
import { appImageTarget, debTarget, macosTarget, WINDOWS_MSI_TARGET } from "../../src/desktop-update/targets";
import {
  DESKTOP_RELEASE_INDEX_URL, DESKTOP_REDIRECT_HOSTS, DESKTOP_RELEASE_PATH_PREFIX, DESKTOP_UPDATE_FEED_URL, desktopAssetUrl,
} from "../../src/desktop-update/trust";
import { remoteDesktopApplyArgv, remoteDesktopCheckArgv } from "../../src/link/child-desktop-update";

const TARGET = macosTarget("arm64");
const TGZ = Buffer.concat([Buffer.from("1f8b0800", "hex"), Buffer.from("fixture app archive")]);
const STABLE_A = "2.101.0";
const PREVIEW_B = "2.102.0-preview.20261228.1";
const STABLE_B = "2.102.0";

const signer = desktopUpdateSigner();
const signed = (version: string) => signer.signBytes(TGZ, `timestamp:1\tfile:OpenCodex.app.tar.gz\tversion:${version}`);
const encode = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const feedUrl = (version: string) => desktopAssetUrl(version, "latest.json");

function feed(version: string, over: { signature?: string; url?: string; announced?: string } = {}) {
  return encode({ version: over.announced ?? version, platforms: { "darwin-aarch64": {
    url: over.url ?? desktopAssetUrl(version, TARGET.assetName(version)), signature: over.signature ?? signed(version) } } });
}

const entry = (tag: string, content = "notes") => `  <entry>\n    <id>tag:github.com,2008:Repository/1273824907/${tag}</id>\n    <content type="html">${content}</content>\n  </entry>\n`;
const index = (...tags: string[]) => encode(`<feed>\n  <id>tag:github.com,2008:https://github.com/lidge-jun/opencodex/releases</id>\n${tags.map(tag => entry(tag)).join("")}</feed>\n`);

interface World { installed: string; stable: string | Uint8Array; index?: Uint8Array | Error; files?: Record<string, Uint8Array | Error>; payload?: Uint8Array }

/** One installation and the published releases it can see. An apply really changes the installed version. */
function world(state: World) {
  const requests: string[] = [];
  const applied: string[] = [];
  const answer = (value: Uint8Array | Error | undefined): Uint8Array => {
    if (value === undefined) throw new DesktopAcquireError("http_status", false, "the release source answered HTTP 404", 404);
    if (value instanceof Error) throw value;
    return value;
  };
  const applier: PayloadApplier = {
    target: TARGET, runtimeHandoff: "report",
    capability: async () => ({ supported: true, elevation: "not-required", reason: null }),
    pendingRecovery: () => [], recover: async () => ({ unresolved: [], restored: [] }), lease: () => ({ release: () => {} }),
    restartAdvice: () => "quit and reopen OpenCodex Desktop",
    apply: async input => {
      input.verify(input.bytes);
      applied.push(input.candidate.version);
      state.installed = input.candidate.version;
      return { kind: "installed", installer: null, backup: null, rebootRequired: false, finalize: () => {} };
    },
  };
  const run = (channel?: "latest" | "preview", check = false, expectedVersion?: string) => {
    requests.length = 0;
    const deps: HeadlessDeps = {
      install: { platform: "macos", kind: "app-bundle", appPath: "/Applications/OpenCodex.app", ocx: "/Applications/OpenCodex.app/Contents/MacOS/ocx", desktopExe: "/Applications/OpenCodex.app/Contents/MacOS/opencodex-desktop" },
      currentVersion: state.installed, fixturePublicKey: signer.pubkey, applier, log: () => {},
      fetch: async url => {
        requests.push(url);
        if (url === DESKTOP_UPDATE_FEED_URL) return typeof state.stable === "string" ? feed(state.stable) : state.stable;
        if (url === DESKTOP_RELEASE_INDEX_URL) return answer(state.index);
        if (url.endsWith("/latest.json")) return answer(state.files?.[url]);
        const payload = state.payload ?? TGZ;
        if (url.endsWith(".sha256")) return encode(`${createHash("sha256").update(payload).digest("hex")}  ${url.split("/").pop()!.slice(0, -".sha256".length)}\n`);
        return payload;
      },
      runtime: {
        findLive: async () => null, runtimeImage: () => null, requestRestart: async () => ({ accepted: true }), desktopSupervisor: () => null,
        drainRuntime: async () => ({ ok: true }), restartService: async () => ({ ok: true }), now: () => 0, wait: async () => {},
      },
    };
    return runHeadlessDesktopUpdate({ check, channel, expectedVersion }, deps);
  };
  return { state, run, requests, applied };
}

const withPreview = (over: Partial<World> = {}): World => ({
  installed: STABLE_A, stable: STABLE_A, index: index(`v${PREVIEW_B}`, `v${STABLE_A}`), files: { [feedUrl(PREVIEW_B)]: feed(PREVIEW_B) }, ...over,
});

describe("channel round trip", () => {
  test("the default channel never asks for previews and moves from stable to stable", async () => {
    const w = world(withPreview());
    expect(await w.run()).toMatchObject({ outcome: "up-to-date", targetVersion: STABLE_A });
    expect(w.requests).toEqual([DESKTOP_UPDATE_FEED_URL]);
    w.state.stable = STABLE_B;
    expect(await w.run()).toMatchObject({ targetVersion: STABLE_B, exitCode: 0 });
    expect(w.requests).not.toContain(DESKTOP_RELEASE_INDEX_URL);
    expect(w.applied).toEqual([STABLE_B]);
  });

  test("an opted-in app goes from stable A to preview B and on to stable B", async () => {
    const w = world(withPreview());
    expect(await w.run("preview", true)).toMatchObject({ outcome: "available", targetVersion: PREVIEW_B, message: expect.stringContaining("update --desktop --tag preview") });
    expect(await w.run("preview")).toMatchObject({ exitCode: 0, targetVersion: PREVIEW_B, installedVersion: STABLE_A });
    expect(await w.run("preview")).toMatchObject({ outcome: "up-to-date" });
    w.state.stable = STABLE_B;
    expect(await w.run("preview")).toMatchObject({ exitCode: 0, targetVersion: STABLE_B, installedVersion: PREVIEW_B });
    expect(w.applied).toEqual([PREVIEW_B, STABLE_B]);
  });

  test("a preview installation back on stable waits for stable B and takes it", async () => {
    const w = world(withPreview({ installed: PREVIEW_B }));
    expect(await w.run()).toMatchObject({ outcome: "up-to-date", installedVersion: PREVIEW_B });
    w.state.stable = STABLE_B;
    expect(await w.run()).toMatchObject({ exitCode: 0, targetVersion: STABLE_B });
    expect(w.applied).toEqual([STABLE_B]);
  });

  test("a stable release from before versions were signed is not an error while it is not newer", async () => {
    const old = feed(STABLE_A, { signature: signer.signBytes(TGZ, "timestamp:1\tfile:OpenCodex.app.tar.gz") });
    for (const installed of [STABLE_A, PREVIEW_B]) expect(await world(withPreview({ installed, stable: old })).run()).toMatchObject({ outcome: "up-to-date" });
    expect(await world(withPreview({ installed: "2.100.0", stable: old })).run("latest", true)).toMatchObject({ outcome: "refused", reason: "signed_version" });
  });

  test("a pinned preview needs the preview channel", async () => {
    expect(await world(withPreview()).run(undefined, false, PREVIEW_B)).toMatchObject({ outcome: "refused", reason: "version_mismatch" });
    expect(await world(withPreview()).run("preview", false, PREVIEW_B)).toMatchObject({ exitCode: 0, targetVersion: PREVIEW_B });
  });
});

describe("the stable channel refuses a prerelease", () => {
  for (const channel of ["latest", "preview"] as const) {
    test(`one served on the stable feed ends the check on ${channel}`, async () => {
      const w = world(withPreview({ stable: feed(PREVIEW_B) }));
      expect(await w.run(channel)).toMatchObject({ outcome: "refused", reason: "feed_channel" });
      expect(w.requests).toEqual([DESKTOP_UPDATE_FEED_URL]);
    });
  }
});

describe("a preview is refused before it is offered", () => {
  const good = `timestamp:1\tfile:OpenCodex.app.tar.gz\tversion:${PREVIEW_B}`;
  const cases: Array<[string, Uint8Array, string]> = [
    ["a feed naming another version than its release", feed(PREVIEW_B, { announced: "2.103.0-preview.20261229.1" }), "feed_channel"],
    ["a feed naming the stable version", feed(PREVIEW_B, { announced: STABLE_B }), "feed_channel"],
    ["an invalid version", feed(PREVIEW_B, { announced: "2.102.0-preview.01" }), "feed_version"],
    ["an asset of another release", feed(PREVIEW_B, { url: desktopAssetUrl(STABLE_A, TARGET.assetName(STABLE_A)) }), "feed_source"],
    ["an asset of another repository", feed(PREVIEW_B, { url: desktopAssetUrl(PREVIEW_B, TARGET.assetName(PREVIEW_B)).replace("lidge-jun", "someone") }), "feed_source"],
    ["a comment edited to the right version", feed(PREVIEW_B, { signature: signer.signBytes(TGZ, "timestamp:1\tfile:OpenCodex.app.tar.gz", good) }), "signature_invalid"],
    ["another key", feed(PREVIEW_B, { signature: desktopUpdateSigner().signBytes(TGZ, good) }), "signature_invalid"],
    ["another key id", feed(PREVIEW_B, { signature: desktopUpdateSigner("ffeeddccbbaa9988").signBytes(TGZ, good) }), "signature_invalid"],
    ["a signature without a version", feed(PREVIEW_B, { signature: signer.signBytes(TGZ, "timestamp:1\tfile:OpenCodex.app.tar.gz") }), "signed_version"],
    ["a signature for another version", feed(PREVIEW_B, { signature: signed(STABLE_A) }), "signed_version"],
    ["a signature for another file", feed(PREVIEW_B, { signature: signer.signBytes(TGZ, `timestamp:1\tfile:OpenCodex_${PREVIEW_B}_amd64.deb\tversion:${PREVIEW_B}`) }), "signed_target"],
  ];
  for (const [name, bytes, reason] of cases) {
    test(name, async () => {
      const w = world(withPreview({ files: { [feedUrl(PREVIEW_B)]: bytes } }));
      expect(await w.run("preview", true)).toMatchObject({ outcome: "refused", reason });
      expect(w.requests).toEqual([DESKTOP_UPDATE_FEED_URL, DESKTOP_RELEASE_INDEX_URL, feedUrl(PREVIEW_B)]);
    });
  }

  test("changed payload bytes are refused after the download", async () => {
    const w = world(withPreview({ payload: Buffer.concat([TGZ, Buffer.from("x")]) }));
    expect(await w.run("preview")).toMatchObject({ outcome: "refused", reason: "signature_invalid" });
    expect(w.applied).toEqual([]);
  });
});

describe("release index", () => {
  test("lists only well-formed previews, newest first", () => {
    const bytes = index("v2.102.0-preview.20261227.2", "v2.102.0", "v2.102.0-preview.20261228.1", "v2.102.0-preview.20261227.10", "v2.102.0-preview.1",
      "v2.102.0-beta.20261228", "2.102.0-preview.20261228", "v02.1.0-preview.20261228", "v2.102.0-preview.20261228.01", "v2.102.0-preview.20261228+x");
    expect(listedPreviews(bytes)).toEqual(["2.102.0-preview.20261228.1", "2.102.0-preview.20261227.10", "2.102.0-preview.20261227.2"]);
  });

  test("text inside release notes is not an entry", () => {
    const id = "tag:github.com,2008:Repository/1/v9.9.9-preview.20261228";
    const notes = `&lt;entry&gt;&lt;id&gt;${id}&lt;/id&gt; ${id}`;
    const list = new TextDecoder().decode(index("v1.0.0")).replace("notes", notes);
    expect(list).toContain(id);
    expect(listedPreviews(encode(list))).toEqual([]);
  });

  test("an answer that is not the whole list of this repository is a failed check, not an empty list", async () => {
    const whole = new TextDecoder().decode(index(`v${PREVIEW_B}`, `v${STABLE_A}`));
    const wrong = ["", "<html><body>Something went wrong</body></html>", whole.slice(0, -10), whole.slice(0, whole.indexOf("<entry>")),
      whole.replace("lidge-jun", "someone"), whole.replace("Repository/1273824907/", "Release/"), whole.replace("<entry>", "<entry></entry><entry>")];
    for (const text of wrong) {
      expect(() => listedPreviews(encode(text)), text).toThrow("not complete");
      expect(await world(withPreview({ index: encode(text) })).run("preview", true)).toMatchObject({ outcome: "refused", reason: "feed_malformed" });
      expect(await world(withPreview({ index: encode(text), stable: STABLE_B })).run("preview", true)).toMatchObject({ outcome: "available", targetVersion: STABLE_B });
    }
    expect(() => listedPreviews(new Uint8Array([...encode(whole), 0xff]))).toThrow("not complete");
    expect(listedPreviews(index())).toEqual([]);
  });

  test("a tag whose release is still a draft is skipped for the next preview", async () => {
    const held = "2.102.0-preview.20261229.1";
    const w = world(withPreview({ index: index(`v${held}`, `v${PREVIEW_B}`) }));
    expect(await w.run("preview", true)).toMatchObject({ outcome: "available", targetVersion: PREVIEW_B });
    expect(w.requests).toContain(feedUrl(held));
  });

  test("previews at or below the installed or the stable version are not requested", async () => {
    for (const state of [{ installed: PREVIEW_B }, { stable: STABLE_B, installed: STABLE_B }, { stable: STABLE_B }]) {
      const w = world(withPreview(state));
      await w.run("preview", true);
      expect(w.requests).toEqual([DESKTOP_UPDATE_FEED_URL, DESKTOP_RELEASE_INDEX_URL]);
    }
  });

  test("an unreadable preview channel still offers a newer stable release and otherwise reports the failure", async () => {
    const down = new DesktopAcquireError("http_status", true, "the release source answered HTTP 503", 503);
    for (const failing of [{ index: down }, { files: { [feedUrl("2.103.0-preview.20261229.1")]: down }, index: index("v2.103.0-preview.20261229.1") }]) {
      expect(await world(withPreview({ installed: PREVIEW_B, stable: STABLE_B, ...failing })).run("preview")).toMatchObject({ exitCode: 0, targetVersion: STABLE_B });
      expect(await world(withPreview({ installed: PREVIEW_B, ...failing })).run("preview")).toMatchObject({ outcome: "failed", reason: "http_status" });
    }
  });
});

describe("transport", () => {
  const get = (first: string, answers: Record<string, AcquireResponse>) => acquireBounded(first, { maxBytes: 64 }, {
    timers: { schedule: () => () => {} },
    transport: { request: async url => answers[url] ?? { status: 404, headers: { get: () => null }, body: null } },
  });
  const redirect = (location: string): AcquireResponse => ({ status: 302, headers: { get: name => (name === "location" ? location : null) }, body: null });
  const reason = async (work: Promise<unknown>) => { try { await work; } catch (error) { return (error as DesktopAcquireError).code; } return "accepted"; };

  test("the index is one exact first request and never a redirect target", async () => {
    const ok: AcquireResponse = { status: 200, headers: { get: () => null }, body: (async function* () { yield encode("x"); })() };
    expect(await reason(get(DESKTOP_RELEASE_INDEX_URL, { [DESKTOP_RELEASE_INDEX_URL]: ok }))).toBe("accepted");
    for (const url of [`${DESKTOP_RELEASE_INDEX_URL}?after=v1`, DESKTOP_RELEASE_INDEX_URL.replace("lidge-jun", "someone"), DESKTOP_RELEASE_INDEX_URL.replace("https", "http")]) {
      expect(await reason(get(url, {}))).toBe("url_refused");
    }
    expect(await reason(get(feedUrl(PREVIEW_B), { [feedUrl(PREVIEW_B)]: redirect(DESKTOP_RELEASE_INDEX_URL) }))).toBe("redirect_refused");
  });

  test("a preview feed is never read through a redirect to another place", async () => {
    for (const location of ["https://example.com/latest.json", "http://github.com/lidge-jun/opencodex/releases/download/x", "https://github.com/someone/opencodex/releases/download/x/latest.json"]) {
      expect(await reason(get(feedUrl(PREVIEW_B), { [feedUrl(PREVIEW_B)]: redirect(location) }))).toBe("redirect_refused");
    }
  });

  test("a missing file carries its HTTP status", async () => {
    try { await get(feedUrl(PREVIEW_B), {}); throw new Error("accepted"); }
    catch (error) { expect(error).toMatchObject({ code: "http_status", status: 404 }); }
  });
});

describe("opting in is explicit", () => {
  test("--tag preview is per run and stable is the default", () => {
    expect(parseHeadlessArgs(["--desktop"])).toEqual({ ok: true, check: false, json: false });
    expect(parseHeadlessArgs(["--desktop", "--tag", "preview", "--check"])).toEqual({ ok: true, check: true, json: false, channel: "preview" });
    expect(parseHeadlessArgs(["--desktop", "--tag", "latest"])).toEqual({ ok: true, check: false, json: false, channel: "latest" });
  });

  // The Child's version_mismatch answer is read as target-mismatch: link-child-desktop-update-runner.test.ts.
  test("a Home on a preview never opts a linked Child in", () => {
    for (const argv of [remoteDesktopCheckArgv(PREVIEW_B), remoteDesktopApplyArgv(PREVIEW_B)]) {
      expect(argv.join(" ")).toContain(PREVIEW_B);
      expect(argv.join(" ")).not.toContain("--tag");
    }
  });
});

// updater_channel_tests.rs runs the same table against the app's rules.
test("signed names are accepted exactly as by the app", () => {
  const table = JSON.parse(readFileSync(fixturePath("desktop-update-signed-names.json"), "utf8")) as { version: string; names: Array<{ file: string; target: string | null }> };
  const targets = { mac: macosTarget("arm64"), msi: WINDOWS_MSI_TARGET, appimage: appImageTarget(), deb: debTarget() };
  for (const { file, target } of table.names) {
    const accepted = Object.entries(targets).filter(([, rules]) => rules.signedFileMatches(file, table.version)).map(([name]) => name);
    expect(accepted, file).toEqual(target === null ? [] : [target]);
  }
});

test("the app's updater uses the same endpoints and redirect hosts", () => {
  const conf = JSON.parse(readFileSync(repoPath("desktop/src-tauri/tauri.conf.json"), "utf8"));
  expect(conf.plugins.updater.endpoints).toEqual([DESKTOP_UPDATE_FEED_URL]);
  expect(conf.plugins.updater.requireSignedVersion).toBe(true);
  const rust = readFileSync(repoPath("desktop/src-tauri/src/updater_channel.rs"), "utf8");
  expect(rust).toContain(JSON.stringify(DESKTOP_RELEASE_INDEX_URL));
  expect(rust).toContain(JSON.stringify(DESKTOP_RELEASE_PATH_PREFIX));
  for (const host of DESKTOP_REDIRECT_HOSTS) expect(rust).toContain(JSON.stringify(host));
});
