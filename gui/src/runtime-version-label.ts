import type { TFn } from "./i18n/translation-context";
import { isMismatch, type RuntimeCompatibilitySnapshot } from "./runtime-compatibility";

/** Text and tooltip of the version chip. Two different builds are always shown as two. */
export function runtimeVersionLabel(
  { dashboard, serving }: RuntimeCompatibilitySnapshot, healthVersion: string | null, t: TFn,
): { text: string; title: string; mismatch: boolean } {
  const { state, server } = serving;
  const otherBuild = state === "unsupported" && dashboard.version === server.version
    && dashboard.buildSha !== null && server.buildSha !== null && dashboard.buildSha !== server.buildSha;
  if (state === "build-unverified" || state === "rebuilt-server" || otherBuild) {
    const version = "v" + server.version;
    const builds = { dashboard: dashboard.buildSha?.slice(0, 7) ?? "?", server: server.buildSha?.slice(0, 7) ?? "?" };
    return {
      text: version + " (" + builds.dashboard + " / " + builds.server + ")", mismatch: true,
      title: t("runtimeCompat.versionBuilds", { version, ...builds }),
    };
  }
  if (isMismatch(state) && dashboard.version !== null && server.version !== null && dashboard.version !== server.version) {
    return {
      text: "v" + dashboard.version + " / v" + server.version, mismatch: true,
      title: t("runtimeCompat.versionBoth", { dashboard: "v" + dashboard.version, server: "v" + server.version }),
    };
  }
  const version = "v" + (healthVersion ?? dashboard.version ?? "?");
  return { text: version, title: version, mismatch: false };
}
