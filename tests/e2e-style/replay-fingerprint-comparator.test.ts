import { describe, expect, test } from "bun:test";
import type { Difference } from "../../native/ocx-e2e/compare/diff";
import {
  canonicalizeReplayPointer,
  classifyReplayProblem,
  classifyReplayStage,
  deduplicateReplayMismatches,
  REPLAY_STAGES,
  replayFingerprint,
} from "../../native/ocx-e2e/compare/fingerprint";
import { runReplayFingerprintControls } from "../../native/ocx-e2e/compare/replay-controls";
import { findSecrets } from "../../native/ocx-e2e/compare/secrets";

function makeDiff(
  pointer: string,
  a: Difference["a"],
  b: Difference["b"],
  isOrder = false,
): Difference {
  return { pointer, a, b, isOrder, isWhole: false, lastItems: [] };
}

describe("replay fingerprint comparator", () => {
  test("classifies every checkpoint stage across trace and record pointers", () => {
    const cases: Array<[Difference, (typeof REPLAY_STAGES)[number]]> = [
      [makeDiff("/upstream/dispatches/0/body/keyOrder/", { type: "value", value: ["a", "b"] }, { type: "value", value: ["b", "a"] }, true), "key-order"],
      [makeDiff("/upstream/dispatches/0/body/temperature", { type: "value", value: { $number: "1" } }, { type: "value", value: { $number: "1.0" } }), "number-format"],
      [makeDiff("/client/t1/ends/1", { type: "value", value: "[DONE]" }, { type: "value", value: "response.completed" }), "double-terminal"],
      [makeDiff("/client/t1/terminalCount", { type: "value", value: 1 }, { type: "value", value: 2 }), "double-terminal"],
      [makeDiff("/client/t1/events/4", { type: "value", value: { type: "response.output_text.delta" } }, { type: "absent" }), "sse-event-missing"],
      [makeDiff("/client/t1/done", { type: "value", value: "data: [DONE]\n\n" }, { type: "value", value: null }), "sse-event-missing"],
      [makeDiff("/upstream/dispatches/1", { type: "absent" }, { type: "value", value: { seq: 2 } }), "extra-dispatch"],
      [makeDiff("/upstream/p1/1", { type: "absent" }, { type: "value", value: { method: "POST" } }), "extra-dispatch"],
      [makeDiff("/upstream/p2", { type: "absent" }, { type: "value", value: [{ method: "POST" }] }), "extra-dispatch"],
      [makeDiff("/upstream/receivedRequests", { type: "value", value: 1 }, { type: "value", value: 2 }), "extra-dispatch"],
      [makeDiff("/management/logs/0/totalTokens", { type: "value", value: 15 }, { type: "value", value: null }), "usage-missing"],
      [makeDiff("/state/after/values/usage.jsonl/0/totalTokens", { type: "value", value: 15 }, { type: "value", value: 0 }), "usage-missing"],
      [makeDiff("/upstream/dispatches/0/target", { type: "value", value: "p1" }, { type: "value", value: "p2" }), "route"],
      [makeDiff("/upstream/dispatchesByTarget/p2", { type: "value", value: 0 }, { type: "value", value: 1 }), "route"],
      [makeDiff("/upstream/dispatches/0/body/input/0/content", { type: "value", value: "hello" }, { type: "value", value: "mutated" }), "ingress"],
    ];

    for (const [diff, expectedStage] of cases) {
      expect(classifyReplayStage(diff).stage).toBe(expectedStage);
    }
    expect(classifyReplayProblem("client t1 ends differently: \"response.completed\" and \"response.completed\", \"response.completed\"")?.stage).toBe("double-terminal");
    expect(classifyReplayProblem("A: secret \"api-key\" appears in client t1")).toBeNull();
    expect(classifyReplayProblem("A: the escapes in client t1 are nested too deeply to search them for secrets")).toBeNull();

    // compareRecords double-terminal problem must win over accompanying extra event diff.
    const recordDoubleTerm = deduplicateReplayMismatches([
      {
        caseId: "R01",
        differences: [makeDiff("/client/t1/events/2", { type: "absent" }, { type: "value", value: { type: "response.completed" } })],
        problems: ['client t1 ends differently: "response.completed" and "response.completed", "response.completed"'],
      },
    ]);
    expect(recordDoubleTerm.buckets[0]?.stage).toBe("double-terminal");
    expect(recordDoubleTerm.buckets[0]?.canonicalPointer).toBe("/invariant/double-terminal");
  });

  test("canonicalizes pointers and codes to allowlisted protocol tokens with zero prompt or secret bytes", () => {
    const secretKey = "synth-secret-header-token-12345";
    const promptKey = "user_private_prompt_property";
    expect(canonicalizeReplayPointer(`/upstream/dispatches/7/headers/${secretKey}/0`)).toBe("/upstream/dispatches/*/headers/?/*");
    expect(canonicalizeReplayPointer(`/upstream/dispatches/3/body/tools/0/parameters/properties/${promptKey}`)).toBe("/upstream/dispatches/*/body/tools/*/parameters/properties/?");
    expect(canonicalizeReplayPointer("/client/t12/events/9/data/response/usage/total_tokens")).toBe("/client/*/events/*/data/response/usage/total_tokens");
    expect(canonicalizeReplayPointer(`/dashboard/reads/GET ~1api~1secret-${secretKey}`)).toBe("/dashboard/reads/?");

    for (const pointer of [
      `/upstream/dispatches/0/${secretKey}`,
      `/client/t1/${secretKey}`,
      `/management/${secretKey}`,
      `/${secretKey}/nested`,
    ]) {
      const fp = replayFingerprint(makeDiff(pointer, { type: "value", value: "a" }, { type: "value", value: "b" }));
      expect(JSON.stringify(fp)).not.toContain(secretKey);
    }
  });

  test("collapses 100 identical root-cause mismatches with varied prompts into 1 deterministic bucket", () => {
    const secrets = [{ name: "api-key", text: "synth-live-secret-999999" }];
    const inputs = Array.from({ length: 100 }, (_, i) => ({
      caseId: `replay-${secrets[0]!.text}-${i}`,
      differences: [
        makeDiff(
          `/client/t${i + 1}/events/${(i % 5) + 1}`,
          { type: "value", value: { delta: `SECRET_PROMPT_${i}_${secrets[0]!.text}` } },
          { type: "absent" },
        ),
        makeDiff(
          `/upstream/dispatches/0/body/metadata/user_key_${i}`,
          { type: "value", value: `prompt-body-${i}` },
          { type: "value", value: `prompt-body-alt-${i}` },
        ),
      ],
    }));

    const first = deduplicateReplayMismatches(inputs);
    const second = deduplicateReplayMismatches(inputs);
    expect(first).toEqual(second);
    expect(first.totalComparisons).toBe(100);
    expect(first.totalMismatches).toBe(100);
    expect(first.uniqueBuckets).toBe(1);
    expect(first.buckets[0]!.stage).toBe("sse-event-missing");
    expect(first.buckets[0]!.count).toBe(100);
    expect(first.buckets[0]!.caseCount).toBe(100);
    expect(first.buckets[0]!.id).toMatch(/^fp_[0-9a-f]{16}$/);

    const serialized = JSON.stringify(first);
    expect(findSecrets(secrets, [{ name: "buckets", text: serialized }])).toEqual([]);
    expect(serialized).not.toContain("SECRET_PROMPT_");
    expect(serialized).not.toContain("user_key_");
  });

  test("withholds secret-leaking and nested-escape comparisons without emitting buckets or leaking case text", () => {
    const secret = "synth-withheld-leak-777777";
    const report = deduplicateReplayMismatches([
      {
        caseId: `bad-${secret}`,
        hasLeak: true,
        differences: [makeDiff("/client/t1/body/error/message", { type: "value", value: secret }, { type: "value", value: "x" })],
        problems: ['A: secret "api-key" appears in client t1'],
      },
      {
        caseId: `record-nested-${secret}`,
        differences: [],
        problems: [
          "A: the escapes in client t1 are nested too deeply to search them for secrets",
          "everything else is left out of this report, because it could show the secret",
        ],
      },
    ]);

    expect(report.withheldComparisons).toBe(2);
    expect(report.totalMismatches).toBe(0);
    expect(report.uniqueBuckets).toBe(0);
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  test("seeded negative controls pass all 8 replay checkpoints and leak zero secret or prompt bytes", () => {
    const summary = runReplayFingerprintControls();
    expect(summary.passed).toBe(true);
    expect(summary.controls.map((c) => c.stage)).toEqual([...REPLAY_STAGES]);
    for (const control of summary.controls) {
      expect(control.passed).toBe(true);
      expect(control.actualStage).toBe(control.expectedStage);
      expect(control.fingerprintId).toMatch(/^fp_[0-9a-f]{16}$/);
      expect(control.leakedSecrets).toEqual([]);
      expect(control.leakedPrompts).toEqual([]);
    }
    expect(summary.dedupControl.passed).toBe(true);
    expect(summary.dedupControl.uniqueBuckets).toBe(1);
    expect(summary.dedupControl.bucketCount).toBe(100);
    expect(summary.dedupControl.leakedSecrets).toEqual([]);
    expect(summary.dedupControl.leakedPrompts).toEqual([]);
  });

  test("fingerprint id is invariant to differing prompt values at the same canonical stage", () => {
    const a = replayFingerprint(makeDiff("/upstream/dispatches/0/body/metadata/secret_a", { type: "value", value: "alpha" }, { type: "value", value: "beta" }));
    const b = replayFingerprint(makeDiff("/upstream/dispatches/4/body/metadata/secret_b", { type: "value", value: "gamma-long-prompt" }, { type: "value", value: "delta" }));
    expect(a.stage).toBe("ingress");
    expect(a.id).toBe(b.id);
    expect(a.key).toBe(b.key);
  });
});
