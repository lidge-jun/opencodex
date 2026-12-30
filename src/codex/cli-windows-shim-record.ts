import { win32 } from "node:path";
import { WINDOWS_NPM_LAUNCHERS } from "./cli-update-windows-layout";

export function desktopShimRecordMatches(bytes: Uint8Array, prefix: string): boolean {
  try {
    const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!record || record.platform !== "win32" || record.mode !== undefined || record.schema !== undefined
      || !Array.isArray(record.wrappers) || record.wrappers.length !== 3) return false;
    const expected = new Set(WINDOWS_NPM_LAUNCHERS.map(item => win32.join(prefix, item.relativePath)));
    for (const entry of record.wrappers) {
      if (!expected.delete(entry.wrapperPath) || entry.originalPath !== entry.wrapperPath
        || entry.backupPath !== backupName(entry.wrapperPath) || entry.preserveOnly !== undefined
        || entry.realPath !== undefined) return false;
    }
    return record.wrapperPath === record.wrappers[0].wrapperPath && record.originalPath === record.wrapperPath
      && record.backupPath === backupName(record.wrapperPath) && !record.preserveOnly && !record.realPath;
  } catch { return false; }
}

export function backupName(path: string): string {
  return win32.join(win32.dirname(path), win32.basename(path).replace(/^codex/, "codex.opencodex-real"));
}
