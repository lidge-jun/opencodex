/** Fixed vocabulary only: the refusal never names the URL. */
export const GEMINI_UNFETCHABLE_VIDEO_MESSAGE = "OpenCodex cannot send this remote video to Gemini: Gemini fetches only YouTube and Files API URLs. "
  + "Send the video inline as a data URL or upload it to the Gemini Files API first.";

/** A video URI Gemini fetches on its own behalf, as a `file_data` reference. */
export function geminiFetchableVideoUri(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;

  const host = parsed.hostname.toLowerCase();
  const youtubeHosts = new Set([
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtube-nocookie.com",
    "youtube-nocookie.com",
  ]);
  if (youtubeHosts.has(host)) return url;

  // The Files API resource form, https://generativelanguage.googleapis.com/v1beta/files/<id>.
  if (host === "generativelanguage.googleapis.com" && /^\/v1[a-z0-9]*\/files\/[^/]+$/.test(parsed.pathname)) {
    return url;
  }

  return null;
}
