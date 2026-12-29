import { describe, expect, test } from "bun:test";
import { credentialGrant } from "../../src/oauth/credential-protocol/grant";
import { credentialTargetState, mayDeleteCredentialRecord } from "../../src/oauth/credential-protocol/targets";
import shared from "../fixtures/credential-target-states.json";

const grants = {
  base: credentialGrant("https://auth.example", "rt-a"),
  next: credentialGrant("https://auth.example", "rt-b"),
  other: credentialGrant("https://auth.example", "rt-c"),
};

describe("state of one stored account after an exchange", () => {
  for (const entry of shared.cases) {
    test(entry.name, () => {
      const row = entry.row && { ...entry.row, grant: grants[entry.row.token as keyof typeof grants] };
      expect(credentialTargetState(entry.target, row, grants.base, grants.next)).toBe(entry.state as never);
    });
  }
  test("without a result nothing counts as stored", () => {
    expect(credentialTargetState({ baseGen: "g1" }, { generation: "g2", grant: grants.next }, grants.base, null)).toBe("replaced");
  });
  test("a provider that kept the same token is judged by the generation", () => {
    const target = { loginId: "l1", baseGen: "g1" };
    expect(credentialTargetState(target, { loginId: "l1", generation: "g1", grant: grants.base }, grants.base, grants.base)).toBe("base");
    expect(credentialTargetState(target, { loginId: "l1", generation: "g2", grant: grants.base }, grants.base, grants.base)).toBe("applied");
  });
});

describe("when a record may be deleted", () => {
  test("a stored row anywhere with the used token keeps it", () => {
    expect(mayDeleteCredentialRecord("rotated", ["applied"], [grants.next, grants.base], grants.base, false)).toBe(false);
    expect(mayDeleteCredentialRecord("dispatched", ["missing"], [grants.base], grants.base, false)).toBe(false);
  });
  test("an unsaved target of a finished exchange keeps it, even when no row holds the used token", () => {
    expect(mayDeleteCredentialRecord("rotated", ["base"], [grants.other], grants.base, false)).toBe(false);
  });
  test("an unknown CLI exchange goes, because the row never held its token", () => {
    expect(mayDeleteCredentialRecord("dispatched", ["base"], [grants.other], grants.base, false)).toBe(true);
  });
  test("logged out, replaced and stored accounts release it", () => {
    for (const state of ["dispatched", "rotated", "unknown"] as const) {
      expect(mayDeleteCredentialRecord(state, ["missing", "replaced", "applied"], [grants.next, grants.other], grants.base, false)).toBe(true);
    }
  });
  test("an unchanged token releases it only once every target is stored", () => {
    expect(mayDeleteCredentialRecord("rotated", ["applied"], [grants.base], grants.base, true)).toBe(true);
    expect(mayDeleteCredentialRecord("rotated", ["applied", "base"], [grants.base], grants.base, true)).toBe(false);
  });
});
