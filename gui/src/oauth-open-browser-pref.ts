const KEY = "ocx.oauth.openBrowser";

export function readOpenBrowserPref(): boolean | undefined {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw === "0") return false;
    if (raw === "1") return true;
    return undefined;
  } catch {
    return undefined;
  }
}

/** Spread into a login request body; contributes nothing when unset. */
export function openBrowserRequestField(): { openBrowser?: boolean } {
  const pref = readOpenBrowserPref();
  return pref === undefined ? {} : { openBrowser: pref };
}

export function writeOpenBrowserPref(open: boolean): void {
  try {
    window.localStorage.setItem(KEY, open ? "1" : "0");
  } catch {
    // A rejected write only costs the user the memory of the choice, not the choice.
  }
}
