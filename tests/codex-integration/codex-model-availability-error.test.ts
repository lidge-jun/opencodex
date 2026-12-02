import { describe, expect, test } from "bun:test";
import {
  CodexModelAvailabilityError,
  CodexPoolAuthenticationError,
} from "../../src/codex/auth-context";
import { ACCOUNT_GATED_NATIVE_OPENAI_MODELS } from "../../src/codex/catalog/native-models";
import { modelGrantRefusalMessage, type CodexModelEntitlementSnapshot } from "../../src/codex/model-entitlements";
import {
  codexModelAvailabilityErrorResponse,
  mapCodexAuthContextErrorToResponse,
} from "../../src/server/responses/codex-auth-error";

describe("Codex model availability HTTP errors", () => {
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
