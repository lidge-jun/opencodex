import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HubMissingSecretRefError,
  HubPlanFingerprintMismatchError,
  applyHubReconcilePlan,
  buildHubReconcilePlan,
  classifyHubTarget,
  findAgentsOverrideShadow,
  type HubReconcileInput,
  type HubTargetRecord,
} from "../../src/index";
import { removeTreeWithRetry } from "../helpers/remove-tree";

function ownedRecord(overrides: Partial<HubTargetRecord> = {}): HubTargetRecord {
  return {
    itemId: "item-1",
    clientId: "claude-code",
    profileId: "default",
    targetPath: "/workspace/claude.json",
    targetKey: "github",
    desiredEnabled: true,
    state: "applied",
    writtenSha256: "sha-written-v1",
    observedSha256: "sha-written-v1",
    fenceMarker: null,
    shadowedByPath: null,
    lastPlanFingerprint: null,
    lastError: null,
    appliedAtMs: 1700000000000,
    updatedAtMs: 1700000000000,
    updatedByEngine: "ts",
    ...overrides,
  };
}

let tempDir = "";

beforeEach(() => {
  tempDir = realpathSync(mkdtempSync(join(tmpdir(), "ocx-hub-reconcile-")));
});

afterEach(() => {
  if (tempDir) removeTreeWithRetry(tempDir);
});

describe("hub ownership reconciler (7-state rules)", () => {
  test("never claims ownership by name alone (foreign) and only removes on hash match (drifted preserved)", () => {
    const foreignEnabled = classifyHubTarget({
      desired: {
        itemId: "item-1",
        clientId: "claude-code",
        targetPath: "/workspace/claude.json",
        targetKey: "github",
        enabled: true,
        desiredSha256: "sha-desired-v1",
      },
      record: null,
      observation: {
        supported: true,
        entryExists: true,
        observedSha256: "sha-user-existing",
      },
    });
    expect(foreignEnabled.classifiedState).toBe("foreign");
    expect(foreignEnabled.action).toBe("noop");

    const foreignDisabled = classifyHubTarget({
      desired: {
        itemId: "item-1",
        clientId: "claude-code",
        targetPath: "/workspace/claude.json",
        targetKey: "github",
        enabled: false,
        desiredSha256: null,
      },
      record: null,
      observation: {
        supported: true,
        entryExists: true,
        observedSha256: "sha-user-existing",
      },
    });
    expect(foreignDisabled.classifiedState).toBe("foreign");
    expect(foreignDisabled.action).toBe("noop");

    // Drifted: user edited entry after ocx wrote it -> MUST preserve even when disabled.
    const driftedDisable = classifyHubTarget({
      desired: {
        itemId: "item-1",
        clientId: "claude-code",
        targetPath: "/workspace/claude.json",
        targetKey: "github",
        enabled: false,
        desiredSha256: null,
      },
      record: ownedRecord({ writtenSha256: "sha-written-v1" }),
      observation: {
        supported: true,
        entryExists: true,
        observedSha256: "sha-user-modified-v2",
      },
    });
    expect(driftedDisable.classifiedState).toBe("drifted");
    expect(driftedDisable.action).toBe("preserve");

    // Applied with exact hash match: disable -> remove, new desired -> update, identical desired -> noop.
    const appliedRemove = classifyHubTarget({
      desired: {
        itemId: "item-1",
        clientId: "claude-code",
        targetPath: "/workspace/claude.json",
        targetKey: "github",
        enabled: false,
        desiredSha256: null,
      },
      record: ownedRecord({ writtenSha256: "sha-written-v1" }),
      observation: {
        supported: true,
        entryExists: true,
        observedSha256: "sha-written-v1",
      },
    });
    expect(appliedRemove.classifiedState).toBe("applied");
    expect(appliedRemove.action).toBe("remove");

    const appliedUpdate = classifyHubTarget({
      desired: {
        itemId: "item-1",
        clientId: "claude-code",
        targetPath: "/workspace/claude.json",
        targetKey: "github",
        enabled: true,
        desiredSha256: "sha-desired-v2",
      },
      record: ownedRecord({ writtenSha256: "sha-written-v1" }),
      observation: {
        supported: true,
        entryExists: true,
        observedSha256: "sha-written-v1",
      },
    });
    expect(appliedUpdate.classifiedState).toBe("applied");
    expect(appliedUpdate.action).toBe("update");

    const appliedUpToDate = classifyHubTarget({
      desired: {
        itemId: "item-1",
        clientId: "claude-code",
        targetPath: "/workspace/claude.json",
        targetKey: "github",
        enabled: true,
        desiredSha256: "sha-written-v1",
      },
      record: ownedRecord({ writtenSha256: "sha-written-v1" }),
      observation: {
        supported: true,
        entryExists: true,
        observedSha256: "sha-written-v1",
      },
    });
    expect(appliedUpToDate.classifiedState).toBe("applied");
    expect(appliedUpToDate.action).toBe("noop");
  });

  test("detects AGENTS.override.md shadowing, unsupported targets, recovering state, and absent targets", () => {
    const agentsPath = join(tempDir, "AGENTS.md");
    const overridePath = join(tempDir, "AGENTS.override.md");
    writeFileSync(agentsPath, "# managed\n");
    writeFileSync(overridePath, "# user override\n");

    expect(findAgentsOverrideShadow(agentsPath)).toBe(overridePath);
    expect(findAgentsOverrideShadow("/repo/AGENTS.md", ["/repo/AGENTS.override.md"])).toBe(
      "/repo/AGENTS.override.md",
    );
    expect(findAgentsOverrideShadow("/AGENTS.md", ["/AGENTS.override.md"])).toBe("/AGENTS.override.md");
    expect(findAgentsOverrideShadow("C:\\AGENTS.md", ["C:\\AGENTS.override.md"])).toBe("C:\\AGENTS.override.md");
    expect(findAgentsOverrideShadow("./AGENTS.md", ["./AGENTS.override.md"])).toBe("./AGENTS.override.md");
    expect(findAgentsOverrideShadow("/repo/AGENTS.md", ["/repo/README.md"])).toBeNull();

    const shadowed = classifyHubTarget({
      desired: {
        itemId: "instr-1",
        clientId: "codex",
        targetPath: agentsPath,
        targetKey: "global-rules",
        enabled: true,
        desiredSha256: "sha-v1",
      },
      record: ownedRecord({
        itemId: "instr-1",
        clientId: "codex",
        targetPath: agentsPath,
        targetKey: "global-rules",
        writtenSha256: "sha-v1",
      }),
      observation: {
        supported: true,
        entryExists: true,
        observedSha256: "sha-v1",
      },
    });
    expect(shadowed.classifiedState).toBe("shadowed");
    expect(shadowed.shadowedByPath).toBe(overridePath);
    expect(shadowed.action).toBe("noop");

    const unsupported = classifyHubTarget({
      desired: {
        itemId: "skill-1",
        clientId: "legacy-client",
        targetPath: "/tmp/legacy.json",
        targetKey: "skill-1",
        enabled: true,
        desiredSha256: "sha-1",
      },
      record: null,
      observation: { supported: false, entryExists: false, observedSha256: null },
    });
    expect(unsupported.classifiedState).toBe("unsupported");
    expect(unsupported.action).toBe("noop");

    const recovering = classifyHubTarget({
      desired: {
        itemId: "item-1",
        clientId: "codex",
        targetPath: "/tmp/codex.toml",
        targetKey: "github",
        enabled: true,
        desiredSha256: "sha-1",
      },
      record: ownedRecord({ state: "recovering" }),
      observation: { supported: true, entryExists: true, observedSha256: "sha-written-v1" },
    });
    expect(recovering.classifiedState).toBe("recovering");
    expect(recovering.action).toBe("recover");

    const absentCreate = classifyHubTarget({
      desired: {
        itemId: "item-2",
        clientId: "cursor",
        targetPath: "/tmp/cursor.json",
        targetKey: "linear",
        enabled: true,
        desiredSha256: "sha-2",
      },
      record: null,
      observation: { supported: true, entryExists: false, observedSha256: null },
    });
    expect(absentCreate.classifiedState).toBe("absent");
    expect(absentCreate.action).toBe("create");
  });

  test("enforces exact plan fingerprint guard, TOCTOU re-verification, and missing-secret fail-closed on apply", () => {
    const inputCreate: HubReconcileInput = {
      desired: {
        itemId: "item-a",
        clientId: "cursor",
        targetPath: "/tmp/cursor.json",
        targetKey: "alpha",
        enabled: true,
        desiredSha256: "sha-alpha",
      },
      record: null,
      observation: { supported: true, entryExists: false, observedSha256: null },
    };
    const inputForeign: HubReconcileInput = {
      desired: {
        itemId: "item-b",
        clientId: "claude-code",
        targetPath: "/tmp/claude.json",
        targetKey: "beta",
        enabled: true,
        desiredSha256: "sha-beta",
      },
      record: null,
      observation: { supported: true, entryExists: true, observedSha256: "sha-other" },
    };

    const plan1 = buildHubReconcilePlan([inputCreate, inputForeign]);
    const plan2 = buildHubReconcilePlan([inputForeign, inputCreate]);
    expect(plan1.planFingerprint).toBe(plan2.planFingerprint);

    let executedCount = 0;
    expect(() =>
      applyHubReconcilePlan(plan1, { planFingerprint: "0".repeat(64) }, () => {
        executedCount += 1;
        return "done";
      }),
    ).toThrow(HubPlanFingerprintMismatchError);
    expect(executedCount).toBe(0);

    // TOCTOU drift between plan and apply must fail closed with zero writes.
    const driftedInputs: HubReconcileInput[] = [
      {
        ...inputCreate,
        observation: { supported: true, entryExists: true, observedSha256: "sha-raced-foreign" },
      },
      inputForeign,
    ];
    expect(() =>
      applyHubReconcilePlan(
        plan1,
        { planFingerprint: plan1.planFingerprint, reverifyInputs: driftedInputs },
        () => {
          executedCount += 1;
          return "done";
        },
      ),
    ).toThrow(HubPlanFingerprintMismatchError);
    expect(executedCount).toBe(0);

    // Missing secret ref blocks entire apply fail-closed with zero writes.
    const blockedPlan = buildHubReconcilePlan([
      inputCreate,
      {
        ...inputCreate,
        desired: {
          ...inputCreate.desired,
          itemId: "item-secret-missing",
          targetKey: "gamma",
          missingSecretRefs: ["hubsec_00112233445566778899aabbccddeeff"],
        },
      },
    ]);
    expect(() =>
      applyHubReconcilePlan(blockedPlan, { planFingerprint: blockedPlan.planFingerprint }, () => {
        executedCount += 1;
        return "done";
      }),
    ).toThrow(HubMissingSecretRefError);
    expect(executedCount).toBe(0);

    // Exact plan fingerprint executes only mutating items and skips foreign/noop items.
    const outcome = applyHubReconcilePlan(
      plan1,
      { planFingerprint: plan1.planFingerprint, reverifyInputs: [inputCreate, inputForeign] },
      item => `${item.action}:${item.itemId}`,
    );
    expect(outcome.executed.map(e => e.result)).toEqual(["create:item-a"]);
    expect(outcome.skipped.map(s => `${s.classifiedState}:${s.itemId}`)).toEqual(["foreign:item-b"]);
  });
});
