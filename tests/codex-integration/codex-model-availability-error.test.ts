import { describe, expect, test } from "bun:test";
import {
  CodexModelAvailabilityError,
  CodexPoolAuthenticationError,
} from "../../src/codex/auth-context";
import { ACCOUNT_GATED_NATIVE_OPENAI_MODELS } from "../../src/codex/catalog/native-models";
import { DAYBREAK_BLUE_ALIAS, CodexDaybreakSelectionError, daybreakBluePrograms, daybreakEligibleAccounts, sortCodexDaybreakModels } from "../../src/codex/daybreak-model-choice";
import { modelGrantRefusalMessage, cachedCodexDaybreakModelOptions, daybreakGrantStillCurrent, resolveCodexEntitlementClientVersion, resolveCredentialDaybreakModel, type CodexModelEntitlementSnapshot } from "../../src/codex/model-entitlements";
import { bindCodexDaybreakWire, codexRequestDispatchGuard } from "../../src/server/responses/codex-daybreak-wire";
import type { ProviderAdapter } from "../../src/adapters/base";
import {
  codexModelAvailabilityErrorResponse,
  mapCodexAuthContextErrorToResponse,
} from "../../src/server/responses/codex-auth-error";

describe("Codex model availability HTTP errors", () => {
  test("a model pin and its Blue grant must belong to the same account", () => {
    expect(sortCodexDaybreakModels(["gpt-6.2-sol-2026-05-02", "gpt-6.2-sol-2026-10-25"])[0]).toBe("gpt-6.2-sol-2026-10-25");
    const snapshot: CodexModelEntitlementSnapshot = {
      modelsByAccount: new Map(["a", "b", "no-alias"].map(id => [id,
        new Set([...(id === "no-alias" ? [] : [DAYBREAK_BLUE_ALIAS]), "gpt-6-sol", "gpt-6.2-sol"])])),
      accessProgramsByAccount: new Map(["a", "b", "no-alias"].map(id => [id, new Map([
        ["gpt-6-sol", { cyber: ["daybreak_blue"] }], ["gpt-6.2-sol", { cyber: [id === "a" ? "standard" : "daybreak_blue"] }],
      ])])),
      confirmedAccountIds: new Set(["a", "b", "no-alias"]), credentialIdentities: new Map(), clientVersionByAccount: new Map(),
    };
    expect([...daybreakEligibleAccounts(snapshot, "gpt-6.2-sol")]).toEqual(["b"]);
    expect([...daybreakEligibleAccounts(snapshot)]).toEqual(["a", "b"]);
    expect([...daybreakEligibleAccounts({ ...snapshot, confirmedAccountIds: new Set() })]).toEqual([]);
  });

  test("selecting Blue honors the request program and keeps a local rejection out of overload retries", async () => {
    expect(daybreakBluePrograms({ other: "preserved" })).toEqual({ other: "preserved", cyber: "daybreak_blue" });
    for (const program of [{ cyber: "standard" }, { cyber: null }, { cyber: "daybreak_red" }, null]) {
      expect(() => daybreakBluePrograms(program)).toThrow(CodexDaybreakSelectionError);
    }
    const http = mapCodexAuthContextErrorToResponse(new CodexDaybreakSelectionError("No confirmed program"), { now: Date.now() });
    expect(http?.status).toBe(400);
    expect((await http?.json()).error.code).toBe("invalid_request_error");
  });

  test("automatic and pinned choices use each exact bearer independently", async () => {
    const forwarded = (token: string) => new Headers({ authorization: `Bearer ${token}`, "chatgpt-account-id": "shared-fixture" });
    const tokens: string[] = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      const first = new Headers(init?.headers).get("authorization") === "Bearer fixture-daybreak-one";
      tokens.push(first ? "one" : "two");
      return Response.json({ models: [DAYBREAK_BLUE_ALIAS, "gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-10-latest"].map(slug => ({
        slug, supported_in_api: true, visibility: "list", available_access_programs: { cyber:
          slug.startsWith("gpt-6.2") && !first ? ["standard"] : ["daybreak_blue"] },
      })) });
    }) as typeof fetch;
    const options = { fetcher, clientVersion: resolveCodexEntitlementClientVersion() };
    expect(await resolveCredentialDaybreakModel(forwarded("fixture-daybreak-one"), undefined, options)).toBe("gpt-6.2-sol");
    expect(await resolveCredentialDaybreakModel(forwarded("fixture-daybreak-one"), "gpt-6-sol", options)).toBe("gpt-6-sol");
    expect(daybreakGrantStillCurrent(forwarded("fixture-daybreak-one"), "gpt-6-sol", undefined, Date.now(), options.clientVersion)).toBeTrue();
    expect(daybreakGrantStillCurrent(forwarded("fixture-daybreak-one"), "gpt-6-sol", undefined, Date.now() + 86_400_000, options.clientVersion)).toBeFalse();
    expect(await resolveCredentialDaybreakModel(forwarded("fixture-daybreak-two"), undefined, options)).toBe("gpt-6.1-sol");
    await expect(resolveCredentialDaybreakModel(forwarded("fixture-daybreak-two"), "gpt-6.2-sol", options)).rejects.toThrow(CodexDaybreakSelectionError);
    expect(tokens).toEqual(["one", "two"]);
    const provider = { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex" } as const;
    const adapter = { name: "openai-responses", buildRequest: (parsed, incoming) => ({
      headers: Object.fromEntries(incoming.headers!), method: "POST", body: "{}", url: provider.baseUrl,
      outboundModelId: parsed.modelId, outboundDaybreakBlue: true,
    }) } as ProviderAdapter;
    const ctx = { kind: "main", accountId: null } as const;
    bindCodexDaybreakWire(adapter, provider, DAYBREAK_BLUE_ALIAS, ctx, false);
    const first = forwarded("fixture-daybreak-one");
    const built = await adapter.buildRequest({ modelId: "gpt-6-sol", _rawBody: { model: "gpt-6-sol" } } as never, { headers: first } as never);
    const guard = codexRequestDispatchGuard(built, ctx, {}, DAYBREAK_BLUE_ALIAS);
    expect(() => guard?.finalCredentials?.(first)).not.toThrow();
    expect(() => guard?.finalCredentials?.(forwarded("fixture-daybreak-two"))).toThrow(CodexDaybreakSelectionError);
    expect(() => codexRequestDispatchGuard({ ...built }, ctx, {}, DAYBREAK_BLUE_ALIAS)?.(first)).toThrow(CodexDaybreakSelectionError);
    // Neither credential's private Direct roster becomes a management dropdown.
    expect(cachedCodexDaybreakModelOptions({ providers: { openai: { disabled: true } } } as never)).toEqual([]);
  });

  test("a pool denial is scoped to observed lists and requires conclusive evidence from each", () => {
    const snapshot: CodexModelEntitlementSnapshot = {
      modelsByAccount: new Map([["observed", new Set(["gpt-5.5"])]]),
      clientVersionByAccount: new Map([["observed", "0.1.0"]]),
      confirmedAccountIds: new Set(["observed"]),
      credentialIdentities: new Map(),
    };
    const model = "gpt-daybreak-blue-latest";
    expect(modelGrantRefusalMessage(snapshot, model)).toBe("None of the checked Codex account model lists include this model.");
    expect(modelGrantRefusalMessage(snapshot, model, "unobserved")).toContain("could not confirm");
    expect(modelGrantRefusalMessage({
      ...snapshot, modelsByAccount: new Map([...snapshot.modelsByAccount, ["pending", new Set<string>()]]),
    }, model)).toContain("could not confirm");
    // This roster predates the measured discovery floor for Sol. An omission is inconclusive.
    expect(modelGrantRefusalMessage(snapshot, "gpt-5.6-sol")).toContain("could not confirm");
  });

  test("unsupported model is a request error, not invalid_api_key", async () => {
    const error = new CodexModelAvailabilityError(
      "unsupported",
      "None of the checked Codex account model lists include this model.",
    );
    expect(error).toBeInstanceOf(CodexPoolAuthenticationError);

    const response = mapCodexAuthContextErrorToResponse(error, { now: Date.now() });
    expect(response?.status).toBe(400);
    expect(await response?.json()).toEqual({
      error: {
        type: "invalid_request_error",
        code: "invalid_request_error",
        message: "None of the checked Codex account model lists include this model.",
      },
    });
  });

  test("temporarily unavailable model is retryable quota capacity", async () => {
    const response = codexModelAvailabilityErrorResponse(new CodexModelAvailabilityError(
      "temporarily_unavailable",
      "Codex accounts that support this model are currently unavailable",
    ));
    expect(response.status).toBe(429);
    expect(response.headers.has("retry-after")).toBeFalse();
    expect(await response.json()).toEqual({
      error: {
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
        message: "Codex accounts that support this model are currently unavailable",
      },
    });
  });

  test("ordinary pool credential failures retain authentication semantics", async () => {
    const response = mapCodexAuthContextErrorToResponse(
      new CodexPoolAuthenticationError(),
      { now: Date.now() },
    );
    expect(response?.status).toBe(401);
    expect(await response?.json()).toMatchObject({
      error: { type: "authentication_error", code: "invalid_api_key" },
    });
  });

  test("the context-history model stays outside the account-gated set", () => {
    // src/server/context-history.ts folds CodexPoolAuthenticationError straight to 401, and
    // CodexModelAvailabilityError extends it. That catch is safe only because every throw
    // site is gated on this membership, so a gated "context_history" would silently restore
    // the invalid_api_key report this change exists to remove.
    expect(ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has("context_history")).toBeFalse();
  });
});
