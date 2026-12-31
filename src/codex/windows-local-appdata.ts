import { dlopen, ptr, read, type Pointer } from "bun:ffi";
import { win32 } from "node:path";
import { resolveTrustedWindowsSystemDirectory } from "../lib/windows-elevation";

// FOLDERID_LocalAppData: GUID fields Data1/Data2/Data3 are little-endian.
const LOCAL_APPDATA_ID = Buffer.from("8527b3f1ba6fcf4f9d557b8e7f157091", "hex");
const KF_FLAG_DEFAULT_PATH = 0x400;
const MAX_PATH_CODE_UNITS = 32_768;

export interface WindowsKnownFolderApi {
  getPath(id: Uint8Array, flags: number, token: null, output: BigUint64Array): number;
  readCodeUnit(address: number, byteOffset: number): number;
  free(address: number): void;
}

/** Same current-token/default-path API as the PowerShell fallback, without Add-Type. */
export function readWindowsLocalAppData(api: WindowsKnownFolderApi): string {
  return readKnownFolder(api, LOCAL_APPDATA_ID, KF_FLAG_DEFAULT_PATH);
}

function readKnownFolder(api: WindowsKnownFolderApi, id: Buffer, flags: number): string {
  const output = new BigUint64Array(1);
  let address = 0;
  try {
    const hr = api.getPath(id, flags, null, output);
    address = Number(output[0]);
    if (hr !== 0 || !Number.isSafeInteger(address) || address <= 0) {
      throw new Error("Windows LocalAppData known-folder lookup failed.");
    }
    const units: number[] = [];
    for (let index = 0; index < MAX_PATH_CODE_UNITS; index += 1) {
      const unit = api.readCodeUnit(address, index * 2);
      if (unit === 0) {
        const path = String.fromCharCode(...units);
        if (!win32.isAbsolute(path) || !/^[a-z]:\\|^\\\\/i.test(path)) {
          throw new Error("Windows LocalAppData known-folder lookup returned an invalid path.");
        }
        return path;
      }
      units.push(unit);
    }
    throw new Error("Windows LocalAppData known-folder lookup returned an unterminated path.");
  } finally {
    // SHGetKnownFolderPath requires CoTaskMemFree even on a failed HRESULT.
    if (address > 0 && Number.isSafeInteger(address)) api.free(address);
  }
}

type KnownFolderReader = (id?: Buffer, flags?: number) => string;
let nativeLookup: KnownFolderReader | null | undefined;

function loadNativeLookup(): KnownFolderReader | null {
  if (nativeLookup !== undefined) return nativeLookup;
  if (process.platform !== "win32" || process.arch !== "x64") return null;
  try {
    const systemDirectory = resolveTrustedWindowsSystemDirectory();
    const shell = dlopen(win32.join(systemDirectory, "shell32.dll"), {
      SHGetKnownFolderPath: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    });
    let ole;
    try {
      ole = dlopen(win32.join(systemDirectory, "ole32.dll"), {
        CoTaskMemFree: { args: ["ptr"], returns: "void" },
      });
    } catch (error) {
      shell.close();
      throw error;
    }
    const api: WindowsKnownFolderApi = {
      getPath: (id, flags, token, output) => shell.symbols.SHGetKnownFolderPath(
        ptr(id), flags, token, ptr(output),
      ),
      readCodeUnit: (address, offset) => read.u16(address as Pointer, offset),
      free: address => { ole.symbols.CoTaskMemFree(address as Pointer); },
    };
    nativeLookup = (id = LOCAL_APPDATA_ID, flags = KF_FLAG_DEFAULT_PATH) => readKnownFolder(api, id, flags);
  } catch {
    nativeLookup = null;
  }
  return nativeLookup;
}

/** Unsupported FFI keeps the bounded trusted helper; an OS API failure still refuses. */
export function resolveWindowsLocalAppData(
  powershellLookup: () => string,
  lookup: (() => string) | null = loadNativeLookup(),
): string {
  return lookup ? lookup() : powershellLookup();
}

/** Default x64 Desktop layout only. No PATH or dotenv lookup and no resolution of redirected shares. */
export function windowsDesktopNpmRoots(): { prefix: string; nodeDir: string } | null {
  if (win32.basename(process.execPath).toLowerCase() !== "ocx.exe") return null;
  const read = loadNativeLookup();
  if (!read) return null;
  const dontVerify = 0x4000; // KF_FLAG_DONT_VERIFY
  const local = (id: string): string => {
    const guid = Buffer.from(id, "hex");
    const current = read(guid, dontVerify);
    if (!/^[a-z]:\\/i.test(current) || current !== read(guid, dontVerify | KF_FLAG_DEFAULT_PATH)) {
      throw new Error("unsupported_windows_desktop_folder");
    }
    return current;
  };
  try {
    return {
      prefix: win32.join(local("db85b63ef965f64ca03ae3ef65729f3d"), "npm"), // FOLDERID_RoamingAppData
      nodeDir: win32.join(local("b6635e90bfc14e49b29c65b732d3d21a"), "nodejs"), // FOLDERID_ProgramFiles
    };
  } catch { return null; }
}
