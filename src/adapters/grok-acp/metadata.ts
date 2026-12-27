/**
 * Canonical 4-way Grok / xAI provider separation contract and `cursor-acp` migration metadata.
 *
 * OpenCodex keeps all four Grok/xAI surfaces completely separate with distinct account types so
 * credentials, quotas, and wire transports never collide:
 * 1. `grok-acp`          — Grok Build (ACP), multi-profile local CLI transport (`grok`)
 * 2. `cursor`            — Grok Build (Cursor OAuth), existing Connect/protobuf transport
 * 3. `grok-legacy-oauth` — xAI Grok (Legacy OAuth), `auth.x.ai` RFC 8628 Device Flow + credits billing
 * 4. `xai`               — xAI Grok (API Key), existing public xAI API-key transport
 *
 * `cursor-acp` is intentionally preserved in this foundation phase so parallel UI/config PRs face
 * zero conflicts; downstream migration flows consume {@link CURSOR_ACP_MIGRATION_METADATA}.
 */

export const GROK_ACP_PROVIDER_ID = "grok-acp" as const;
export const GROK_ACP_DISPLAY_NAME = "Grok Build (ACP)" as const;
export const GROK_ACP_ACCOUNT_TYPE = "grok-acp-profile" as const;
/** Identity URL only: the transport is stdio over the local `grok` binary. Never fetched. */
export const GROK_ACP_IDENTITY_URL = "https://grok.com/build";

export type GrokFamilyProviderId =
  | "grok-acp"
  | "cursor"
  | "grok-legacy-oauth"
  | "xai";

export type GrokFamilyAccountType =
  | "grok-acp-profile"
  | "cursor-oauth"
  | "xai-legacy-oauth"
  | "xai-api-key";

export interface GrokProviderSeparationDescriptor {
  readonly id: GrokFamilyProviderId;
  readonly displayName: string;
  readonly accountType: GrokFamilyAccountType;
  readonly transport: "acp-stdio" | "cursor-connect-protobuf" | "xai-legacy-oauth-http" | "xai-api-http";
  readonly multiProfile: boolean;
  readonly sharesCredentialsWith: readonly never[];
  /** Existing `xai` registry rows may still hold legacy OAuth configs until migrated to `grok-legacy-oauth`. */
  readonly legacyRegistryCompatibility?: string;
}

export const GROK_FOUR_WAY_PROVIDERS: Readonly<Record<GrokFamilyProviderId, GrokProviderSeparationDescriptor>> = {
  "grok-acp": {
    id: "grok-acp",
    displayName: GROK_ACP_DISPLAY_NAME,
    accountType: GROK_ACP_ACCOUNT_TYPE,
    transport: "acp-stdio",
    multiProfile: true,
    sharesCredentialsWith: [],
  },
  cursor: {
    id: "cursor",
    displayName: "Grok Build (Cursor OAuth)",
    accountType: "cursor-oauth",
    transport: "cursor-connect-protobuf",
    multiProfile: false,
    sharesCredentialsWith: [],
  },
  "grok-legacy-oauth": {
    id: "grok-legacy-oauth",
    displayName: "xAI Grok (Legacy OAuth)",
    accountType: "xai-legacy-oauth",
    transport: "xai-legacy-oauth-http",
    multiProfile: true,
    sharesCredentialsWith: [],
  },
  xai: {
    id: "xai",
    displayName: "xAI Grok (API Key)",
    accountType: "xai-api-key",
    transport: "xai-api-http",
    multiProfile: false,
    sharesCredentialsWith: [],
    legacyRegistryCompatibility: "Existing `xai` rows with `authMode: \"oauth\"` remain supported until migrated to `grok-legacy-oauth`.",
  },
} as const;

export interface CursorAcpMigrationMetadata {
  readonly legacyProviderId: "cursor-acp";
  readonly deprecatedInPhase: "phase3-grok-acp-foundation";
  readonly retainedForCompatibility: true;
  readonly targetForUnifiedGrokBinary: "grok-acp";
  readonly targetForCursorOAuth: "cursor";
  readonly credentialReuseAllowed: false;
  readonly notes: string;
}

/**
 * Clean migration metadata for `cursor-acp` without deleting `src/adapters/cursor-acp/`.
 * Downstream config migrators and the multi-tab provider modal can inspect this contract to
 * steer unified Grok Build installs to `grok-acp` and Cursor accounts to `cursor`.
 */
export const CURSOR_ACP_MIGRATION_METADATA: CursorAcpMigrationMetadata = {
  legacyProviderId: "cursor-acp",
  deprecatedInPhase: "phase3-grok-acp-foundation",
  retainedForCompatibility: true,
  targetForUnifiedGrokBinary: "grok-acp",
  targetForCursorOAuth: "cursor",
  credentialReuseAllowed: false,
  notes: "Retained during Phase 3 foundation; migrate Grok Build ACP rows to grok-acp and Cursor OAuth rows to cursor.",
} as const;
