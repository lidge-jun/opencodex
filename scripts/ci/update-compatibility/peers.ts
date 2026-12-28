import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { PINNED_RELEASES } from "../../capture-fixture-home";
import { verifyFixture } from "../../lib/fixture-home-manifest";
import { stateStoreFormat } from "../../../src/state/format-guard";

// The owners with on-disk version guards. Unversioned registry entries do not
// acquire a synthetic version through the state manifest.
export const stores = [
  "config", "codex-reset-credit-journal", "api-key-budgets", "thought-signature-replay",
  "responses-state", "responses-state-delta", "api-key-cooldowns", "codex-coordinator", "codex-affinity",
] as const;
export type Store = typeof stores[number];

const formats = z.record(z.enum(stores), z.int().positive());
const provider = z.strictObject({ adapter: z.literal("openai-chat"), allowPrivateNetwork: z.literal(true), baseUrl: z.literal("http://127.0.0.1:1/v1") });
const currentPeer = z.strictObject({
  capabilities: z.tuple([z.literal("relay"), z.literal("synthetic-current")]),
  formats,
  config: z.strictObject({
    openaiProviderTierVersion: z.int(), port: z.literal(0), hostname: z.literal("127.0.0.1"),
    codexAutoStart: z.literal(false),
    clientIntegrations: z.strictObject({ codex: z.literal(false), grok: z.literal(false), "claude-desktop": z.literal(false) }),
    claudeCode: z.strictObject({ systemEnv: z.literal(false), injectAgents: z.literal(false) }),
    defaultProvider: z.literal("fixture-chat"),
    providers: z.strictObject({
      "fixture-chat": provider.extend({
        models: z.tuple([z.literal("fixture-model")]),
        transientRetryOn5xx: z.strictObject({ enabled: z.literal(true), attempts: z.literal(2) }),
      }),
      removable: provider,
    }),
  }),
});
const nextPeer = z.strictObject({
  optional: z.tuple([z.literal("synthetic-future-optional")]),
  required: z.tuple([z.literal("synthetic-future-required")]),
  formats,
  unknown: z.strictObject({ futureField: z.strictObject({
    label: z.string().min(1), values: z.array(z.json()).min(1),
  }) }),
});

export function readPeers(root: string) {
  const read = (peer: string) => readFileSync(join(root, "update-peer", peer, "peer.json"), "utf8");
  const inputs = ["previous", "current", "next"].map(read);
  const previous = z.strictObject({
    version: z.literal("2.100.38"), platform: z.literal("linux-x64"),
    manifestSha256: z.hash("sha256"), configSha256: z.hash("sha256"),
    capabilities: z.tuple([z.literal("relay")]),
  }).parse(JSON.parse(inputs[0]));
  const release = join(root, "homes", "v" + previous.version, previous.platform);
  const baseline = readFileSync(join(release, "clean/config.json"));
  assert.equal(Bun.SHA256.hash(readFileSync(join(release, "manifest.json")), "hex"), previous.manifestSha256);
  assert.equal(Bun.SHA256.hash(baseline, "hex"), previous.configSha256);
  assert.deepEqual(verifyFixture(release, PINNED_RELEASES[previous.version]), []);
  const current = currentPeer.parse(JSON.parse(inputs[1]));
  const next = nextPeer.parse(JSON.parse(inputs[2]));
  for (const id of stores) {
    assert.equal(current.formats[id], stateStoreFormat(id).format);
    assert.equal(next.formats[id], current.formats[id] + 1);
  }
  const captured = JSON.parse(baseline.toString());
  assert.equal(current.config.openaiProviderTierVersion, current.formats.config);
  assert.equal(captured.openaiProviderTierVersion, current.formats.config);
  assert.equal(captured.defaultProvider, current.config.defaultProvider);
  assert.ok(captured.xFutureTopLevel);
  // Bring over just the compatible unknown block. Never run a captured home
  // with its recorded ports, client integrations, accounts or timestamps.
  return { current, next, xFutureTopLevel: captured.xFutureTopLevel as unknown,
    fixtureHash: Bun.SHA256.hash(JSON.stringify(inputs), "hex") };
}
export type Peers = ReturnType<typeof readPeers>;

/** The supervisor repeats the same measurement after process exit, including close hooks. */
export function fingerprint(files: Record<string, string>) {
  return Object.fromEntries(Object.entries(files).map(([key, file]) =>
    [key, existsSync(file) ? Bun.SHA256.hash(readFileSync(file), "hex") : "absent"]));
}
