/**
 * Read-only check for stored OAuth accounts before a CC-Switch import overwrites a provider.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { getAuthStorePath } from "../oauth/store";
import {
  MAX_JSON_BYTES,
  equalsAsciiBytes,
  unescapeJsonStringBytesBounded,
  validateJsonPrimitiveBytes,
  validateUtf8AndJsonStringBounds,
} from "./cc-switch-import-source";

/**
 * Read-only byte-level inspection of ~/.opencodex/auth.json to determine whether `name` has stored
 * OAuth accounts (or whether auth.json is unreadable/malformed) without decoding any OAuth tokens.
 */
export function hasOrCannotVerifyOAuthAccounts(name: string): boolean {
  const authPath = getAuthStorePath();
  const nameBytes = Buffer.from(name, "utf8");
  let fd: number | undefined;
  let buf: Buffer | undefined;
  try {
    try {
      fd = openSync(
        authPath,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > MAX_JSON_BYTES) return true;
      if (st.size === 0) return true;
      buf = Buffer.alloc(st.size);
      let off = 0;
      while (off < st.size) {
        const got = readSync(fd, buf, off, st.size - off, off);
        if (got <= 0) break;
        off += got;
      }
      if (off !== st.size) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      return true;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
    const bytes = buf!;
    let pos = 0;
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) pos = 3;
    const skipWs = () => {
      while (pos < bytes.length && (bytes[pos] === 0x20 || bytes[pos] === 0x09 || bytes[pos] === 0x0a || bytes[pos] === 0x0d)) pos++;
    };
    const scanStr = (): { start: number; end: number; hasEsc: boolean } => {
      const res = validateUtf8AndJsonStringBounds(bytes, pos);
      if (!res) throw new Error("malformed");
      pos = res.nextPos;
      return { start: res.start, end: res.end, hasEsc: res.hasEscapes };
    };
    const keyEqualsBytes = (b: { start: number; end: number; hasEsc: boolean }, target: Uint8Array): boolean => {
      if (!b.hasEsc) {
        const raw = bytes.subarray(b.start, b.end);
        if (raw.length !== target.length) return false;
        for (let i = 0; i < raw.length; i++) if (raw[i] !== target[i]) return false;
        return true;
      }
      const unesc = unescapeJsonStringBytesBounded(bytes, { start: b.start, end: b.end, hasEscapes: true }, 128);
      if (!unesc) throw new Error("malformed");
      try {
        if (unesc.length !== target.length) return false;
        for (let i = 0; i < unesc.length; i++) if (unesc[i] !== target[i]) return false;
        return true;
      } finally {
        unesc.fill(0);
      }
    };
    const keyEqualsAscii = (b: { start: number; end: number; hasEsc: boolean }, target: string): boolean => {
      if (!b.hasEsc) return equalsAsciiBytes(bytes.subarray(b.start, b.end), target);
      const unesc = unescapeJsonStringBytesBounded(bytes, { start: b.start, end: b.end, hasEscapes: true }, 128);
      if (!unesc) throw new Error("malformed");
      try {
        return equalsAsciiBytes(unesc, target);
      } finally {
        unesc.fill(0);
      }
    };
    const skipPrim = () => {
      const s = pos;
      while (pos < bytes.length && ![0x20, 0x09, 0x0a, 0x0d, 0x2c, 0x7d, 0x5d].includes(bytes[pos]!)) pos++;
      if (!validateJsonPrimitiveBytes(bytes, s, pos)) {
        throw new Error("malformed");
      }
    };
    const skipVal = (depth = 0): void => {
      if (depth > 32) throw new Error("malformed");
      skipWs();
      const b = bytes[pos];
      if (b === 0x22) { scanStr(); return; }
      if (b === 0x7b) {
        pos++; skipWs();
        if (bytes[pos] === 0x7d) { pos++; return; }
        for (;;) {
          skipWs(); scanStr(); skipWs();
          if (bytes[pos] !== 0x3a) throw new Error("malformed");
          pos++; skipVal(depth + 1); skipWs();
          if (bytes[pos] === 0x2c) { pos++; continue; }
          if (bytes[pos] === 0x7d) { pos++; return; }
          throw new Error("malformed");
        }
      }
      if (b === 0x5b) {
        pos++; skipWs();
        if (bytes[pos] === 0x5d) { pos++; return; }
        for (;;) {
          skipVal(depth + 1); skipWs();
          if (bytes[pos] === 0x2c) { pos++; continue; }
          if (bytes[pos] === 0x5d) { pos++; return; }
          throw new Error("malformed");
        }
      }
      skipPrim();
    };
    skipWs();
    if (bytes[pos] !== 0x7b) return true;
    pos++; skipWs();
    let foundAccounts = false;
    if (bytes[pos] === 0x7d) {
      pos++;
    } else {
      for (;;) {
        skipWs();
        const provKeyBounds = scanStr();
        skipWs();
        if (bytes[pos] !== 0x3a) return true;
        pos++; skipWs();
        if (!keyEqualsBytes(provKeyBounds, nameBytes)) {
          skipVal();
        } else {
          // Inspect the provider entry without decoding any token strings.
          if (bytes[pos] !== 0x7b) return true;
          pos++; skipWs();
          if (bytes[pos] === 0x7d) { pos++; }
          else {
            let sawAccountsArray = false;
            for (;;) {
              skipWs();
              const fieldKeyBounds = scanStr();
              skipWs();
              if (bytes[pos] !== 0x3a) return true;
              pos++; skipWs();
              if (keyEqualsAscii(fieldKeyBounds, "accounts")) {
                if (bytes[pos] !== 0x5b) return true;
                sawAccountsArray = true;
                pos++; skipWs();
                if (bytes[pos] === 0x5d) {
                  pos++;
                } else {
                  foundAccounts = true;
                  for (;;) {
                    skipVal(1); skipWs();
                    if (bytes[pos] === 0x2c) { pos++; continue; }
                    if (bytes[pos] === 0x5d) { pos++; break; }
                    return true;
                  }
                }
              } else if (keyEqualsAscii(fieldKeyBounds, "activeAccountId") || keyEqualsAscii(fieldKeyBounds, "selectionRevision")) {
                skipVal(1);
              } else {
                // Legacy single-credential shape or unknown field -> retain provider.
                foundAccounts = true;
                skipVal(1);
              }
              skipWs();
              if (bytes[pos] === 0x2c) { pos++; continue; }
              if (bytes[pos] === 0x7d) { pos++; break; }
              return true;
            }
            if (!sawAccountsArray) foundAccounts = true;
          }
        }
        skipWs();
        if (bytes[pos] === 0x2c) { pos++; continue; }
        if (bytes[pos] === 0x7d) { pos++; break; }
        return true;
      }
    }
    skipWs();
    if (pos !== bytes.length) return true;
    return foundAccounts;
  } catch {
    return true;
  } finally {
    nameBytes.fill(0);
    buf?.fill(0);
  }
}
