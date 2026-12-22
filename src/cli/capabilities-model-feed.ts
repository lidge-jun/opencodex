import type { Capability } from "./capability-types";

export const MODEL_FEED_CAPABILITIES: readonly Capability[] = [
  {
    command: ["models", "feed", "status"],
    summary: "Read the signed model-feed status from the running proxy without downloading it.",
    usage: "ocx models feed status [--json]",
    routes: [{ method: "GET", path: "/api/model-feed/status" }],
    flags: [{ name: "--json", value: "boolean", summary: "Emit the model-feed status envelope as JSON." }],
    mutates: false,
    json: "envelope",
    details: ["Reads the running proxy's model-feed projection and never starts a refresh. If the proxy is unavailable, it reports the local stored revision as unchecked.", "The status reports off, no-key, none, current, stale or unchecked, plus revision, issue time, last successful check, a fixed last-error code and ignored counters."],
  },
];
