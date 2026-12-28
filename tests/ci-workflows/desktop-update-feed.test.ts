import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeUpdaterManifest } from "../../desktop/scripts/updater-manifest";
import { checkUpdateFeed, type FeedMode } from "../../scripts/desktop-update-feed";
import { desktopUpdateSigner } from "../helpers/desktop-update-signer";
import { repoPath } from "../helpers/repo-root";

const signer = desktopUpdateSigner();
const MODES: FeedMode[] = ["release", "dry-run", "resume"];

/** The files the bundlers produce, by release asset suffix: signed name and container magic. */
const PACKAGES: Array<[string, (version: string) => string, Buffer]> = [
  ["macos.app.tar.gz", () => "OpenCodex.app.tar.gz", Buffer.from("1f8b0800", "hex")],
  ["windows-x64.msi", version => `OpenCodex_${version}_x64_en-US.msi`, Buffer.from("d0cf11e0a1b11ae1", "hex")],
  ["linux-x86_64.AppImage", version => `OpenCodex_${version}_amd64.AppImage`, Buffer.from("7f454c46020101004149020000000000", "hex")],
  ["linux-amd64.deb", version => `OpenCodex_${version}_amd64.deb`, Buffer.from("!<arch>\ndebian-binary")],
];

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ocx-update-feed-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A bundle as verify-release has it, with the feed written by the release's own manifest writer. */
function bundle(version: string, comment = (file: string) => `timestamp:1\tfile:${file}\tversion:${version}`) {
  for (const [suffix, signedName, magic] of PACKAGES) {
    const bytes = Buffer.concat([magic, Buffer.from(suffix)]);
    const asset = join(dir, `OpenCodex-${version}-${suffix}`);
    writeFileSync(asset, bytes);
    writeFileSync(`${asset}.sig`, signer.signBytes(bytes, comment(signedName(version))));
    writeFileSync(`${asset}.sha256`, `${createHash("sha256").update(bytes).digest("hex")}  OpenCodex-${version}-${suffix}\n`);
  }
  writeUpdaterManifest({ version, dir, repo: "lidge-jun/opencodex", out: join(dir, "latest.json"), requireAll: true });
}
const check = (version: string, mode: FeedMode) => checkUpdateFeed({ version, dir, mode, publicKey: signer.pubkey });
const editFeed = (edit: (feed: any) => void) => {
  const feed = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
  edit(feed);
  writeFileSync(join(dir, "latest.json"), JSON.stringify(feed));
};

const STABLE = "2.102.0", PREVIEW = "2.102.0-preview.20261228.1";

describe("a complete signed bundle", () => {
  for (const version of [STABLE, PREVIEW]) {
    test(`${version} passes in every mode without warnings`, () => {
      bundle(version);
      for (const mode of MODES) expect(check(version, mode)).toEqual({ entries: 5, warnings: [] });
    });
  }
});

describe("a bundle without a feed", () => {
  test("cannot be published, and is allowed for a dry run and for a resume of an unsigned release", () => {
    expect(() => check(PREVIEW, "release")).toThrow("no desktop update feed");
    for (const mode of ["dry-run", "resume"] as const) {
      expect(check(PREVIEW, mode)).toEqual({ entries: 0, warnings: [expect.stringContaining("no updater signing key")] });
    }
  });
});

describe("signatures from before versions were signed", () => {
  test("pass only when a published source is resumed", () => {
    bundle(STABLE, file => `timestamp:1\tfile:${file}`);
    for (const mode of ["release", "dry-run"] as const) expect(() => check(STABLE, mode)).toThrow("does not name version");
    const resumed = check(STABLE, "resume");
    expect(resumed.entries).toBe(5);
    expect(resumed.warnings).toHaveLength(5);
  });
});

describe("a wrong feed is refused in every mode", () => {
  const cases: Array<[string, () => void, string]> = [
    ["another version", () => editFeed(feed => { feed.version = STABLE; }), "names version"],
    ["another release's asset", () => editFeed(feed => { feed.platforms["linux-x86_64"].url = feed.platforms["linux-x86_64"].url.replaceAll(PREVIEW, STABLE); }), "expected release asset"],
    ["a missing platform", () => editFeed(feed => { delete feed.platforms["darwin-x86_64"]; }), "darwin-x86_64"],
    ["another package's signature", () => editFeed(feed => { feed.platforms["linux-x86_64"].signature = feed.platforms["linux-x86_64-deb"].signature; }), "did not verify"],
    ["changed AppImage bytes", () => writeFileSync(join(dir, `OpenCodex-${PREVIEW}-linux-x86_64.AppImage`), "x"), "did not verify"],
    ["another checksum", () => writeFileSync(join(dir, `OpenCodex-${PREVIEW}-linux-amd64.deb.sha256`), `${"0".repeat(64)}  OpenCodex-${PREVIEW}-linux-amd64.deb\n`), "SHA-256"],
  ];
  for (const [name, damage, reason] of cases) {
    test(name, () => {
      bundle(PREVIEW);
      damage();
      for (const mode of MODES) expect(() => check(PREVIEW, mode)).toThrow(reason);
    });
  }

  test("a signature for another version or for another file", () => {
    bundle(PREVIEW, file => `timestamp:1\tfile:${file}\tversion:${STABLE}`);
    for (const mode of MODES) expect(() => check(PREVIEW, mode)).toThrow(`for version ${STABLE}`);
    bundle(PREVIEW, file => `timestamp:1\tfile:x${file}\tversion:${PREVIEW}`);
    for (const mode of MODES) expect(() => check(PREVIEW, mode)).toThrow("does not name this version's");
  });

  test("a signed file that is not an AppImage", () => {
    PACKAGES[2]![2].fill(0, 8, 11);
    try {
      bundle(PREVIEW);
      expect(() => check(PREVIEW, "release")).toThrow("not a Linux AppImage");
    } finally { PACKAGES[2]![2].set([0x41, 0x49, 0x02], 8); }
  });
});

describe("release wiring", () => {
  const workflow = Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", "release.yml"), "utf8")) as {
    jobs: Record<string, { needs?: string[]; steps: Array<{ name?: string; run?: string; env?: Record<string, string> }> }>;
  };

  test("verify-release always checks the feed, before anything binds or publishes the bundle", () => {
    const steps = workflow.jobs["verify-release"]!.steps;
    const verify = steps.find(step => step.name === "Verify release assets")!;
    const line = verify.run!.split("\n").find(candidate => candidate.includes("desktop-update-feed.ts"))!;
    // Unindented: not inside the signing or preview condition.
    expect(line).toBe('bun scripts/desktop-update-feed.ts --version "$RELEASE_VERSION" --dir dist/release --mode "$FEED_MODE"');
    expect(verify.run!.indexOf(line)).toBeGreaterThan(verify.run!.indexOf("verify-release-assets.ts"));
    expect(verify.env!.FEED_MODE).toBe("${{ inputs.dry-run && 'dry-run' || inputs.resume-after-npm-publish && 'resume' || 'release' }}");
    expect(steps.indexOf(verify)).toBeLessThan(steps.findIndex(step => step.name === "Bind verified asset digests"));
    expect(workflow.jobs.publish!.needs).toContain("verify-release");
  });

  test("the bundler and the Windows re-signing record the version they sign", () => {
    const cli = JSON.parse(readFileSync(repoPath("desktop", "package.json"), "utf8")).devDependencies["@tauri-apps/cli"];
    const [major, minor] = cli.split(".").map(Number);
    // tauri-cli 2.12.0 is the first that writes version: into the trusted comment.
    expect(major > 2 || (major === 2 && minor >= 12)).toBe(true);
    const resign = readFileSync(repoPath("scripts", "ci", "apply-signed-windows-artifact.ps1"), "utf8");
    expect(resign.match(/tauri signer sign .*/g)?.filter(line => line.includes("$staged"))).toEqual(['tauri signer sign --app-version "$version" "$staged"']);
  });
});
