import type { Capability } from "./capability-types";

export const MODEL_FEED_CAPABILITIES: readonly Capability[] = [
  {
    command: ["models", "feed", "status"],
    summary: "Read the signed model-feed status without downloading it.",
    usage: "ocx models feed status [--json]",
    routes: [{ method: "GET", path: "/api/model-feed/status" }],
    flags: [{ name: "--json", value: "boolean", summary: "Emit the model-feed status envelope as JSON." }],
    mutates: false,
    json: "envelope",
    details: ["Reads only the verified in-memory or local model-feed snapshot. It never starts a refresh.", "The status reports off, no-key, none, current or stale, plus revision, issue time, last successful check, a fixed last-error code and ignored counters."],
  },
];
