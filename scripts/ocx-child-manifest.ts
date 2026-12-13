/**
 * The ocx-child digest manifest a release packs into the npm tarball (native/ocx-child/SHA256SUMS), which a Home's
 * cache fill trusts to verify the ocx-child builds it downloads from that release (src/link/child-binary-cache-fill.mjs).
 *
 *   write <dir> <out>  package-npm: from the five per-target builds and their .sha256 records, after checking each.
 *   verify             verify-release (desktop/scripts/verify-release-assets.ts): the packed manifest names exactly
 *                      the ocx-child bytes in the verified release bundle, so the two can never drift apart.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHILD_CACHE_ARTIFACT_FILES } from "../src/link/child-binary-cache-fill.mjs";

const SHA256_HEX = /^[0-9a-f]{64}$/;

function regularBytes(path: string): Buffer {
  const st = lstatSync(path);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error(`not a regular file: ${path}`);
  return readFileSync(path);
}

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** Every target's digest, in CHILD_CACHE_ARTIFACT_FILES order, each checked against its bytes and its .sha256 record. */
export function ocxChildDigests(dir: string): Map<string, string> {
  const digests = new Map<string, string>();
  for (const file of CHILD_CACHE_ARTIFACT_FILES) {
    const actual = sha256(regularBytes(join(dir, file)));
    const record = regularBytes(join(dir, `${file}.sha256`)).toString("utf8");
    const match = /^([0-9a-f]{64}) [ *](\S+)\r?\n$/.exec(record);
    if (!match || match[2] !== file || match[1] !== actual) throw new Error(`ocx-child checksum record does not match ${file}`);
    digests.set(file, actual);
  }
  return digests;
}

export function formatOcxChildManifest(digests: ReadonlyMap<string, string>): string {
  return [...digests].map(([file, digest]) => `${digest}  ${file}\n`).join("");
}

/** The manifest names exactly the five ocx-child builds, each with the digest of the bytes in `dir`. */
export function verifyOcxChildManifest(dir: string, manifest: string): number {
  const listed = new Map<string, string>();
  for (const raw of manifest.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const match = /^([0-9a-f]{64})  ([^\s/\\]+)$/.exec(raw);
    if (!match || listed.has(match[2]!)) throw new Error(`Malformed ocx-child manifest line: ${JSON.stringify(raw)}`);
    listed.set(match[2]!, match[1]!);
  }
  const expected = ocxChildDigests(dir);
  const names = [...listed.keys()].sort(), wanted = [...expected.keys()].sort();
  if (JSON.stringify(names) !== JSON.stringify(wanted)) {
    throw new Error(`The packed ocx-child manifest lists ${names.join(", ") || "nothing"}; the release bundle has ${wanted.join(", ")}`);
  }
  for (const [file, digest] of expected) {
    if (!SHA256_HEX.test(listed.get(file)!) || listed.get(file) !== digest) throw new Error(`The packed ocx-child manifest does not match the released ${file}`);
  }
  return expected.size;
}

if (import.meta.main) {
  const [command, dir, out] = Bun.argv.slice(2);
  if (command !== "write" || !dir || !out) throw new Error("Usage: ocx-child-manifest.ts write <build dir> <manifest out>");
  const extras = readdirSync(dir).filter(name => !CHILD_CACHE_ARTIFACT_FILES.some(file => name === file || name === `${file}.sha256`));
  if (extras.length > 0) throw new Error(`Unexpected files among the ocx-child builds: ${extras.join(", ")}`);
  writeFileSync(out, formatOcxChildManifest(ocxChildDigests(dir)), { flag: "wx" });
  console.log(`Packed digests for ${CHILD_CACHE_ARTIFACT_FILES.length} ocx-child builds into ${out}`);
}

