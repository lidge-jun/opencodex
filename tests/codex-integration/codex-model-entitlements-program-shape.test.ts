import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { bindStoredCodexPoolRoutingForTests, registerCodexPoolRowForTests } from "../helpers/codex-pool-routing";
import {
  MAIN_CODEX_ACCOUNT_ID,
} from "../../src/codex/main-account";
import {
  resolveCodexModelEntitlements,
  resetCodexModelEntitlementCacheForTests,
  type CodexModelEntitlementCredentialSnapshot,
} from "../../src/codex/model-entitlements";
import { applyNativeAccessPrograms } from "../../src/codex/catalog/access-programs";
import { setDiscoveredNativeOpenAiModels } from "../../src/codex/catalog/native-models";
import { CODEX_ACCOUNT_BOUND_CATALOG_KIND } from "../../src/codex/catalog/account-models";
import { deriveEntry } from "../../src/codex/catalog/sync";
import type { RawEntry } from "../../src/codex/catalog/parsing";

const TEST_CLIENT_VERSION = "0.146.0";
const SOL = "gpt-5.6-sol";

function credential(accountId: string): CodexModelEntitlementCredentialSnapshot {
  const chatgptAccountId = `chatgpt-${accountId}`;
  const main = accountId === MAIN_CODEX_ACCOUNT_ID;
  return {
    accountId: main ? accountId : registerCodexPoolRowForTests(accountId),
    accessToken: `token-${accountId}`,
    chatgptAccountId,
    credentialIdentity: main ? `main:${chatgptAccountId}` : `test:${accountId}`,
  };
}

let home: IsolatedCodexHome;
beforeEach(() => {
  resetCodexModelEntitlementCacheForTests();
  bindStoredCodexPoolRoutingForTests();
  home = installIsolatedCodexHome("ocx-roster-programs-");
  const main = credential(MAIN_CODEX_ACCOUNT_ID);
  writeFileSync(join(home.path, "auth.json"), JSON.stringify({ tokens: { access_token: main.accessToken, account_id: main.chatgptAccountId } }));
});
afterEach(() => home.restore());

const DISCOVERED_ASTRA = "gpt-6.4-astra";
const DISCOVERED_PROGRAMS = { cyber: ["standard"], daybreak_availability: "unavailable_for_model" };

describe("Codex roster access program metadata", () => {
  test("a routed row never inherits native access programs from its template", () => {
    const template: RawEntry = {
      slug: SOL,
      available_access_programs: { cyber: ["standard", "daybreak_blue"] },
    };
    const routed = deriveEntry(template, "other/model", "Other provider", 5, {
      provider: "other", id: "model",
    });
    expect(routed).not.toHaveProperty("available_access_programs");
    expect(template.available_access_programs).toEqual({ cyber: ["standard", "daybreak_blue"] });
    const codexForward = deriveEntry(template, "openai/gpt-6-sol", "Codex forward", 5, {
      provider: "openai", id: "gpt-6-sol", codexForwardNativeCapabilityAlias: true,
    });
    expect(codexForward).toHaveProperty("available_access_programs", { cyber: ["standard"] });
  });
  test("a routed row never inherits configuration_update support from a GPT-6 template", () => {
    // Codex 0.164 sends positional `configuration_update` effort items only for rows declaring
    // this flag; a routed provider must keep effort on the ordinary request parameter.
    const template: RawEntry = { slug: "gpt-6-sol", supports_reasoning_effort_updates: true, use_responses_lite: true };
    const routed = deriveEntry(template, "other/model", "Other provider", 5, { provider: "other", id: "model" });
    expect(routed).not.toHaveProperty("supports_reasoning_effort_updates");
    expect(routed).not.toHaveProperty("use_responses_lite");
    expect(template.supports_reasoning_effort_updates).toBe(true);
    // The native row and the exact Codex-forward alias keep the upstream contract.
    expect(deriveEntry(template, "gpt-6-sol", "Native", 5)).toHaveProperty("supports_reasoning_effort_updates", true);
    const codexForward = deriveEntry(template, "openai/gpt-6-sol", "Codex forward", 5, {
      provider: "openai", id: "gpt-6-sol", codexForwardNativeCapabilityAlias: true,
    });
    expect(codexForward).toHaveProperty("supports_reasoning_effort_updates", true);
  });
  test("keeps access programs from each authenticated roster separate", async () => {
    const snapshot = await resolveCodexModelEntitlements({ codexAccounts: [] }, {
      credentials: [credential(MAIN_CODEX_ACCOUNT_ID), credential("secondary")],
      fetcher: (async (_input, init) => Response.json({ models: [{
        slug: SOL, supported_in_api: true, visibility: "list",
        available_access_programs: { cyber: new Headers(init?.headers).get("chatgpt-account-id") === `chatgpt-${MAIN_CODEX_ACCOUNT_ID}`
          ? ["standard", "daybreak_blue"] : ["standard"] },
      }] })) as typeof fetch,
      now: 1_000,
      clientVersion: TEST_CLIENT_VERSION,
    });
    expect(snapshot.accessProgramsByAccount?.get(MAIN_CODEX_ACCOUNT_ID)?.get(SOL)).toEqual({ cyber: ["standard", "daybreak_blue"] });
    expect(snapshot.accessProgramsByAccount?.get("secondary")?.get(SOL)).toEqual({ cyber: ["standard"] });

    const rows: RawEntry[] = [
      { slug: SOL, available_access_programs: null },
      { slug: `main/${SOL}`, opencodex_catalog_kind: "account-selector-v1", available_access_programs: null },
      { slug: `secondary/${SOL}`, opencodex_catalog_kind: "account-selector-v1", available_access_programs: null },
      { slug: `other/${SOL}`, opencodex_catalog_kind: "account-selector-v1", available_access_programs: { cyber: ["daybreak_blue"] } },
      { slug: `other/${SOL}`, opencodex_catalog_kind: "routed-provider", available_access_programs: { cyber: ["daybreak_blue"] } },
    ];
    applyNativeAccessPrograms(rows, snapshot, new Map([
      ["main", MAIN_CODEX_ACCOUNT_ID], ["secondary", "secondary"], ["other", "missing"],
    ]));
    expect(rows[0]?.available_access_programs).toEqual({ cyber: ["standard", "daybreak_blue"] });
    expect(rows[1]?.available_access_programs).toEqual({ cyber: ["standard", "daybreak_blue"] });
    expect(rows[2]?.available_access_programs).toEqual({ cyber: ["standard"] });
    expect(rows[3]).not.toHaveProperty("available_access_programs");
    expect(rows[4]?.available_access_programs).toEqual({ cyber: ["daybreak_blue"] });
  });

  test("preserves explicit null and removes stale metadata when a roster omits the field", async () => {
    const snapshot = await resolveCodexModelEntitlements({ codexAccounts: [] }, {
      credentials: [credential(MAIN_CODEX_ACCOUNT_ID)],
      fetcher: (async () => Response.json({ models: [
        { slug: SOL, supported_in_api: true, visibility: "list", available_access_programs: null },
        { slug: "gpt-6-sol", supported_in_api: true, visibility: "list" },
      ] })) as typeof fetch,
      now: 1_000,
      clientVersion: TEST_CLIENT_VERSION,
    });
    expect(snapshot.accessProgramsByAccount?.get(MAIN_CODEX_ACCOUNT_ID)?.has(SOL)).toBe(true);
    expect(snapshot.accessProgramsByAccount?.get(MAIN_CODEX_ACCOUNT_ID)?.get(SOL)).toBeNull();
    expect(snapshot.accessProgramsByAccount?.get(MAIN_CODEX_ACCOUNT_ID)?.has("gpt-6-sol")).toBe(false);
    const rows: RawEntry[] = [
      { slug: SOL, available_access_programs: { cyber: ["daybreak_blue"] } },
      { slug: "gpt-6-sol", available_access_programs: { cyber: ["daybreak_blue"] } },
    ];
    applyNativeAccessPrograms(rows, snapshot, new Map());
    expect(rows[0]?.available_access_programs).toBeNull();
    expect(rows[1]).not.toHaveProperty("available_access_programs");
  });
  test("keeps a valid cyber grant when another program value is malformed", async () => {
    const snapshot = await resolveCodexModelEntitlements({ codexAccounts: [] }, {
      credentials: [credential(MAIN_CODEX_ACCOUNT_ID)],
      fetcher: (async () => Response.json({ models: [{
        slug: SOL, supported_in_api: true, visibility: "list",
        available_access_programs: {
          cyber: ["standard", "daybreak_blue"], early_access: ["preview"], beta: true,
        },
      }] })) as typeof fetch,
      now: 1_000,
      clientVersion: TEST_CLIENT_VERSION,
    });

    expect(snapshot.accessProgramsByAccount?.get(MAIN_CODEX_ACCOUNT_ID)?.get(SOL)).toEqual({
      cyber: ["standard", "daybreak_blue"], early_access: ["preview"],
    });
    const row: RawEntry = { slug: SOL };
    applyNativeAccessPrograms([row], snapshot, new Map());
    expect(row.available_access_programs).toEqual({
      cyber: ["standard", "daybreak_blue"], early_access: ["preview"],
    });
  });
  test("keeps model slugs but drops malformed access programs without a cyber array", async () => {
    const snapshot = await resolveCodexModelEntitlements({ codexAccounts: [] }, {
      credentials: [credential(MAIN_CODEX_ACCOUNT_ID)],
      fetcher: (async () => Response.json({ models: [
        { slug: "model-empty-programs", supported_in_api: true, visibility: "list", available_access_programs: {} },
        { slug: "model-invalid-cyber", supported_in_api: true, visibility: "list", available_access_programs: { cyber: "standard" } },
        { slug: "model-valid-programs", supported_in_api: true, visibility: "list", available_access_programs: { cyber: ["standard"] } },
        { slug: "gpt-5.6-sol", supported_in_api: true, visibility: "list", available_access_programs: { cyber: ["standard"] } },
      ] })) as typeof fetch,
      now: 1_000,
      clientVersion: TEST_CLIENT_VERSION,
    });

    const models = snapshot.modelsByAccount.get(MAIN_CODEX_ACCOUNT_ID);
    const programs = snapshot.accessProgramsByAccount?.get(MAIN_CODEX_ACCOUNT_ID);
    expect(models).toEqual(new Set(["model-empty-programs", "model-invalid-cyber", "model-valid-programs", "gpt-5.6-sol"]));
    expect(programs?.has("model-empty-programs")).toBe(false);
    expect(programs?.has("model-invalid-cyber")).toBe(false);
    expect(programs?.get("model-valid-programs")).toEqual({ cyber: ["standard"] });

    const comboAlias = { slug: "gpt-5.6-sol", owned_by: "combo", available_access_programs: { cyber: ["daybreak_blue"] } };
    applyNativeAccessPrograms([comboAlias], snapshot, new Map());
    expect(comboAlias).not.toHaveProperty("available_access_programs");
  });

  test("keeps a discovered native grant when the installed-client roster omits the model", async () => {
    setDiscoveredNativeOpenAiModels([{
      slug: DISCOVERED_ASTRA,
      display_name: "GPT-6.3-Astra",
      available_access_programs: DISCOVERED_PROGRAMS,
    }]);
    try {
      const snapshot = await resolveCodexModelEntitlements({ codexAccounts: [] }, {
        credentials: [credential(MAIN_CODEX_ACCOUNT_ID)],
        fetcher: (async () => Response.json({ models: [
          { slug: SOL, supported_in_api: true, visibility: "list", available_access_programs: { cyber: ["standard"] } },
        ] })) as typeof fetch,
        now: 1_000,
        clientVersion: TEST_CLIENT_VERSION,
      });
      const row: RawEntry = { slug: DISCOVERED_ASTRA };
      applyNativeAccessPrograms([row], snapshot, new Map());
      expect(row.available_access_programs).toEqual(DISCOVERED_PROGRAMS);
      const qualified: RawEntry = {
        slug: "secondary/" + DISCOVERED_ASTRA,
        opencodex_catalog_kind: CODEX_ACCOUNT_BOUND_CATALOG_KIND,
        available_access_programs: { cyber: ["stale"] },
      };
      applyNativeAccessPrograms([qualified], snapshot, new Map());
      expect(qualified).not.toHaveProperty("available_access_programs");
      for (const value of ["available", "enrollment_required", "unavailable_for_model", "default", "invalid", 42, ["available"]]) {
        setDiscoveredNativeOpenAiModels([{
          slug: DISCOVERED_ASTRA, available_access_programs: {
            cyber: ["standard"], daybreak_availability: value, note: true,
          },
        }]);
        const candidate: RawEntry = { slug: DISCOVERED_ASTRA };
        applyNativeAccessPrograms([candidate], snapshot, new Map());
        expect(candidate.available_access_programs).toEqual(
          typeof value === "string" && value !== "invalid"
            ? { cyber: ["standard"], daybreak_availability: value } : { cyber: ["standard"] },
        );
      }
      setDiscoveredNativeOpenAiModels([{
        slug: DISCOVERED_ASTRA, display_name: "GPT-6.3-Astra",
        available_access_programs: { cyber: "standard", note: ["ok"] },
      }]);
      const malformed: RawEntry = { slug: DISCOVERED_ASTRA, available_access_programs: { cyber: ["stale"] } };
      applyNativeAccessPrograms([malformed], snapshot, new Map());
      expect(malformed).not.toHaveProperty("available_access_programs");
      setDiscoveredNativeOpenAiModels([{
        slug: DISCOVERED_ASTRA,
        display_name: "GPT-6.3-Astra",
        available_access_programs: DISCOVERED_PROGRAMS,
      }]);
      resetCodexModelEntitlementCacheForTests();
      const explicit: RawEntry = { slug: DISCOVERED_ASTRA, available_access_programs: { cyber: ["stale"] } };
      const denying = await resolveCodexModelEntitlements({ codexAccounts: [] }, {
        credentials: [credential(MAIN_CODEX_ACCOUNT_ID)],
        fetcher: (async () => Response.json({ models: [
          { slug: DISCOVERED_ASTRA, supported_in_api: true, visibility: "list", available_access_programs: null },
        ] })) as typeof fetch,
        now: 2_000,
        clientVersion: TEST_CLIENT_VERSION,
      });
      applyNativeAccessPrograms([explicit], denying, new Map());
      expect(explicit.available_access_programs).toBeNull();
      resetCodexModelEntitlementCacheForTests();
      const omitted: RawEntry = { slug: DISCOVERED_ASTRA, available_access_programs: { cyber: ["stale"] } };
      const listingWithoutPrograms = await resolveCodexModelEntitlements({ codexAccounts: [] }, {
        credentials: [credential(MAIN_CODEX_ACCOUNT_ID)],
        fetcher: (async () => Response.json({ models: [
          { slug: DISCOVERED_ASTRA, supported_in_api: true, visibility: "list" },
        ] })) as typeof fetch,
        now: 3_000,
        clientVersion: TEST_CLIENT_VERSION,
      });
      applyNativeAccessPrograms([omitted], listingWithoutPrograms, new Map());
      expect(omitted).not.toHaveProperty("available_access_programs");
    } finally {
      setDiscoveredNativeOpenAiModels([]);
    }
  });
});
