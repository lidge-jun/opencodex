/**
 * Settings that `ocx start` saves before it binds. A save can wait for another command to finish writing
 * (src/runtime/home-lease.ts), so each one loads the config again inside the lock and changes only its own
 * field. Saving a config loaded before the wait would undo what that command just wrote.
 */
import { loadConfig, saveConfig } from "../config";
import { withConfigMutationLockSync } from "../config/mutation-lock";

const isSocks5 = (proxy: string): boolean => /^socks5h?:\/\//i.test(proxy.trim());

export function saveSocks5Proxy(url: string): void {
  withConfigMutationLockSync(() => {
    const config = loadConfig();
    config.proxy = url;
    saveConfig(config);
  });
}

/** `not-socks5` leaves another kind of proxy alone. */
export function clearSocks5Proxy(): "cleared" | "absent" | "not-socks5" {
  // Nothing to clear needs no lock, so it also works where files cannot be locked.
  if (!loadConfig().proxy) return "absent";
  return withConfigMutationLockSync(() => {
    const config = loadConfig();
    if (!config.proxy) return "absent";
    if (!isSocks5(config.proxy)) return "not-socks5";
    delete config.proxy;
    saveConfig(config);
    return "cleared";
  });
}

/** Keep the port this start chose, unless the configured port has changed since it was read as `previous`. */
export function saveSelectedPort(selected: number, previous: number | undefined): void {
  withConfigMutationLockSync(() => {
    const config = loadConfig();
    if (config.port !== previous) return;
    config.port = selected;
    saveConfig(config);
  });
}
