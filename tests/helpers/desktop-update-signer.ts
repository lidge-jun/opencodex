import { createHash, generateKeyPairSync, sign } from "node:crypto";

/** A fixture minisign key in the Tauri updater's encoding; never the production key. */
export function desktopUpdateSigner(keyId = "0011223344556677") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "der", type: "spki" })).subarray(-32);
  const id = Buffer.from(keyId, "hex");
  const pubkey = Buffer.from(`untrusted comment: minisign public key: fixture\n${Buffer.concat([Buffer.from("Ed"), id, raw]).toString("base64")}\n`).toString("base64");
  /** `shownComment` replaces the comment text after signing, as a tampered feed would. */
  const signBytes = (bytes: Uint8Array, comment: string, shownComment = comment) => {
    const signature = sign(null, createHash("blake2b512").update(bytes).digest(), privateKey);
    const global = sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey);
    const packet = Buffer.concat([Buffer.from("ED"), id, signature]).toString("base64");
    return Buffer.from(`untrusted comment: signature from tauri secret key\n${packet}\ntrusted comment: ${shownComment}\n${global.toString("base64")}\n`).toString("base64");
  };
  return { pubkey, signBytes };
}
