/**
 * Fetch options for an address that is OpenCodex on this machine, link tunnels included, or a remote Hub.
 * Loopback requests carry keys and must not reach an inherited HTTP proxy; a remote Hub keeps its route.
 */
export function directIfLoopback(url: string | URL): { proxy?: false } {
  return /^(?:localhost\.?|127(?:\.\d{1,3}){3}|\[::1\])$/.test(new URL(url).hostname) ? { proxy: false } : {};
}
