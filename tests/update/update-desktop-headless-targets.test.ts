import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { desktopAssetUrl } from "../../src/desktop-update/trust";
import { DesktopUpdateRefusal, parseDesktopFeed, parseSha256Sidecar, verifyDesktopPayload, verifySha256 } from "../../src/desktop-update/release";
import { debTarget, macosTarget, WINDOWS_MSI_TARGET } from "../../src/desktop-update/targets";

const TGZ = Buffer.concat([Buffer.from("1f8b0800", "hex"), Buffer.from("fixture app archive")]);
const DEB = Buffer.concat([Buffer.from("!<arch>\ndebian-binary   "), Buffer.from("fixture deb")]);

function fixtureSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "der", type: "spki" })).subarray(-32);
  const id = Buffer.from("1122334455667788", "hex");
  const keyBox = `untrusted comment: minisign public key: fixture\n${Buffer.concat([Buffer.from("Ed"), id, raw]).toString("base64")}\n`;
  const signBytes = (bytes: Uint8Array, comment: string) => {
    const signature = sign(null, createHash("blake2b512").update(bytes).digest(), privateKey);
    const global = sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey);
    const packet = Buffer.concat([Buffer.from("ED"), id, signature]).toString("base64");
    return Buffer.from(`untrusted comment: s\n${packet}\ntrusted comment: ${comment}\n${global.toString("base64")}\n`).toString("base64");
  };
  return { pubkey: Buffer.from(keyBox).toString("base64"), signBytes };
}

const code = (work: () => unknown) => { try { work(); } catch (error) { return (error as DesktopUpdateRefusal).code; } return "accepted"; };
const feed = (version: string, platforms: Record<string, unknown>) => new TextEncoder().encode(JSON.stringify({ version, platforms }));

describe("release targets", () => {
  test("each installation kind names its exact published asset", () => {
    expect(WINDOWS_MSI_TARGET.assetName("2.100.3")).toBe("OpenCodex-2.100.3-windows-x64.msi");
    expect(macosTarget("arm64").assetName("2.100.3")).toBe("OpenCodex-2.100.3-macos.app.tar.gz");
    expect(macosTarget("arm64").feedKey).toBe("darwin-aarch64");
    expect(macosTarget("x64").feedKey).toBe("darwin-x86_64");
    expect(debTarget().assetName("2.100.3")).toBe("OpenCodex-2.100.3-linux-amd64.deb");
    expect(debTarget().feedKey).toBe("linux-x86_64-deb");
    expect(desktopAssetUrl("2.100.3", "OpenCodex-2.100.3-macos.app.tar.gz"))
      .toBe("https://github.com/lidge-jun/opencodex/releases/download/v2.100.3/OpenCodex-2.100.3-macos.app.tar.gz");
  });

  test("the feed entry for the host is selected, and only from its exact asset", () => {
    const mac = macosTarget("arm64");
    const url = desktopAssetUrl("2.100.3", mac.assetName("2.100.3"));
    expect(parseDesktopFeed(feed("2.100.3", { "darwin-aarch64": { url, signature: "c2ln" } }), mac)).toEqual({ version: "2.100.3", url, signature: "c2ln" });
    expect(code(() => parseDesktopFeed(feed("2.100.3", { "darwin-x86_64": { url, signature: "c2ln" } }), mac))).toBe("feed_target_missing");
    expect(code(() => parseDesktopFeed(feed("2.100.3", { "darwin-aarch64": { url: url.replace("2.100.3/", "2.100.2/"), signature: "c2ln" } }), mac))).toBe("feed_source");
    expect(code(() => parseDesktopFeed(feed("2.100.3", { "darwin-aarch64": { url, signature: "c2ln" }, "darwin-aarch64-app": { url, signature: "b3RoZXI=" } }), mac))).toBe("feed_target_ambiguous");
    const deb = debTarget();
    const debUrl = desktopAssetUrl("2.100.3", deb.assetName("2.100.3"));
    // The AppImage entry is never taken for a deb installation.
    expect(code(() => parseDesktopFeed(feed("2.100.3", { "linux-x86_64": { url: debUrl, signature: "c2ln" } }), deb))).toBe("feed_target_missing");
    expect(parseDesktopFeed(feed("2.100.3", { "linux-x86_64-deb": { url: debUrl, signature: "c2ln" } }), deb).url).toBe(debUrl);
  });
});

describe("payload verification", () => {
  const signer = fixtureSigner();
  test("the macOS archive is accepted only under its signed file name and gzip magic", () => {
    const mac = macosTarget("arm64");
    const candidate = (signature: string) => ({ version: "2.100.3", url: desktopAssetUrl("2.100.3", mac.assetName("2.100.3")), signature });
    expect(code(() => verifyDesktopPayload(TGZ, candidate(signer.signBytes(TGZ, "timestamp:1\tfile:OpenCodex.app.tar.gz\tversion:2.100.3")), mac, signer.pubkey))).toBe("accepted");
    expect(code(() => verifyDesktopPayload(TGZ, candidate(signer.signBytes(TGZ, "timestamp:1\tfile:OpenCodex_2.100.3_x64_en-US.msi")), mac, signer.pubkey))).toBe("signed_target");
    expect(code(() => verifyDesktopPayload(TGZ, candidate(signer.signBytes(TGZ, "timestamp:1\tfile:OpenCodex.app.tar.gz\tversion:2.100.2")), mac, signer.pubkey))).toBe("signed_version");
    const plain = Buffer.from("not gzip");
    expect(code(() => verifyDesktopPayload(plain, candidate(signer.signBytes(plain, "timestamp:1\tfile:OpenCodex.app.tar.gz\tversion:2.100.3")), mac, signer.pubkey))).toBe("payload_type");
  });

  test("the deb is accepted only under its versioned signed name and ar magic", () => {
    const deb = debTarget();
    const candidate = (signature: string, version = "2.100.3") => ({ version, url: desktopAssetUrl(version, deb.assetName(version)), signature });
    expect(code(() => verifyDesktopPayload(DEB, candidate(signer.signBytes(DEB, "timestamp:1\tfile:OpenCodex_2.100.3_amd64.deb\tversion:2.100.3")), deb, signer.pubkey))).toBe("accepted");
    expect(code(() => verifyDesktopPayload(DEB, candidate(signer.signBytes(DEB, "timestamp:1\tfile:OpenCodex_2.100.2_amd64.deb")), deb, signer.pubkey))).toBe("signed_target");
    expect(code(() => verifyDesktopPayload(DEB, candidate(signer.signBytes(DEB, "timestamp:1\tfile:OpenCodex_2.100.3_amd64.AppImage")), deb, signer.pubkey))).toBe("signed_target");
    expect(code(() => verifyDesktopPayload(DEB, candidate(signer.signBytes(DEB, "timestamp:1\tfile:OpenCodex_2.101.0-preview.1_amd64.deb\tversion:2.101.0-preview.1"), "2.101.0-preview.1"), deb, signer.pubkey))).toBe("accepted");
    expect(code(() => verifyDesktopPayload(TGZ, candidate(signer.signBytes(TGZ, "timestamp:1\tfile:OpenCodex_2.100.3_amd64.deb\tversion:2.100.3")), deb, signer.pubkey))).toBe("payload_type");
  });
});

describe("published SHA-256 sidecar", () => {
  const digest = createHash("sha256").update(TGZ).digest("hex");
  const name = "OpenCodex-2.100.3-macos.app.tar.gz";
  test("names the asset and the digest of the verified bytes", () => {
    const sidecar = new TextEncoder().encode(`${digest}  ${name}\n`);
    expect(parseSha256Sidecar(sidecar, name)).toBe(digest);
    expect(verifySha256(TGZ, digest)).toBe(digest);
    expect(code(() => verifySha256(Buffer.from("other"), digest))).toBe("sha256_mismatch");
  });
  test("refuses a sidecar for another file or in another shape", () => {
    for (const text of [`${digest}  other.tar.gz`, `${digest.slice(1)}  ${name}`, "", `${digest}  ${name}\n${digest}  ${name}`, `<html>${digest}`]) {
      expect(code(() => parseSha256Sidecar(new TextEncoder().encode(text), name))).toBe("sha256_missing");
    }
    expect(parseSha256Sidecar(new TextEncoder().encode(`${digest.toUpperCase()} *${name}\r\n`), name)).toBe(digest);
  });
});
