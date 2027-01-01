/**
 * The Node launcher copy of the rollback-eligible state registry.
 *
 * Keep this list in lockstep with `restorable(...)` rows in src/state/formats.ts. The
 * update tests compare the two lists because the launcher must remain importable by
 * plain Node and cannot import the Bun/TypeScript state table.
 */
export const RESTORABLE_STATE_STORES = Object.freeze([
  { id: "client-link-state", filename: "link/client-link.json", root: "opencodex-home" },
  { id: "client-link-marker", filename: "link/child-initiated.json", root: "opencodex-home" },
  { id: "client-link-codex-settings", filename: "link/home-codex-settings.json", root: "opencodex-home" },
  { id: "client-link-route-intent", filename: "link/home-route-intent.json", root: "opencodex-home" },
  { id: "client-link-file-originals", filename: "link/file-intent-originals.json", root: "opencodex-home" },
  { id: "client-link-native-originals", filename: "link/native-intent-originals.json", root: "opencodex-home" },
  { id: "link-child-state", filename: "child/state.json", root: "opencodex-home" },
  { id: "link-child-journal", filename: "child/codex-journal.json", root: "opencodex-home" },
  { id: "link-child-routing", filename: "child/codex-routing.json", root: "opencodex-home" },
  { id: "link-child-rollback", filename: "child/attach-rollback.json", root: "opencodex-home" },
  { id: "link-child-rollback-routing", filename: "child/attach-rollback-routing.json", root: "opencodex-home" },
  { id: "link-child-rollback-plan", filename: "child/attach-rollback-plan.json", root: "opencodex-home" },
  { id: "link-child-catalog-backup", filename: "child/last-catalog.json", root: "opencodex-home" },
  { id: "link-child-codex-owner", filename: ".ocx-child-owner.json", root: "codex-home" },
]);

export const SNAPSHOT_MANIFEST_FILENAME = "update-snapshot-manifest.json";
export const SNAPSHOT_COMPLETE_FILENAME = "update-snapshot-complete.json";
export const SNAPSHOT_FENCE_FILENAME = "update-snapshot-fence.json";
export const SNAPSHOT_RECEIPT_FILENAME = "update-snapshot-receipt.json";
