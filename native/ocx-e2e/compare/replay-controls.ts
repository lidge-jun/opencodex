import { compareTraces } from "../verifier/comparator";
import { buildBaselineR01Trace, recordedRequest } from "../verifier/negative-controls";
import { parseSseText } from "../verifier/sse-spec-parser";
import type { ScenarioTrace } from "../verifier/types";
import {
  deduplicateReplayMismatches,
  REPLAY_STAGES,
  type ReplayComparisonInput,
  type ReplayDeduplicationReport,
  type ReplayStage,
} from "./fingerprint";
import { findSecrets, type Secret } from "./secrets";

export interface ReplayControlOutcome {
  stage: ReplayStage;
  expectedStage: ReplayStage;
  actualStage: ReplayStage | null;
  fingerprintId: string | null;
  leakedSecrets: string[];
  leakedPrompts: string[];
  passed: boolean;
}

export interface ReplayControlsSummary {
  passed: boolean;
  controls: ReplayControlOutcome[];
  dedupControl: {
    passed: boolean;
    totalComparisons: number;
    uniqueBuckets: number;
    bucketCount: number;
    leakedSecrets: string[];
    leakedPrompts: string[];
  };
}

const PROMPT_SENTINELS = [
  "PROMPT_SENTINEL_CONFIDENTIAL_ALPHA",
  "PROMPT_SENTINEL_CUSTOM_KEY_BETA",
  "PROMPT_SENTINEL_DELTA_GAMMA",
] as const;

const SYNTHETIC_SECRETS: readonly Secret[] = [
  { name: "synthetic-api-key", text: "sk-synth-secret-replay-9988776655" },
  { name: "synthetic-admin-token", text: "adm-synth-token-replay-1122334455" },
];

function makeBaseTrace(engine: "ts" | "rust", promptSuffix: string): ScenarioTrace {
  const base = buildBaselineR01Trace(engine);
  const body = {
    model: "m1",
    stream: true,
    temperature: 1,
    input: [{ role: "user", content: `${PROMPT_SENTINELS[0]}-${promptSuffix}` }],
    metadata: { [PROMPT_SENTINELS[1]]: `${PROMPT_SENTINELS[2]}-${promptSuffix}` },
  };
  base.assigned = {
    enginePort: engine === "ts" ? 4100 : 4101,
    upstreamPort: engine === "ts" ? 4200 : 4201,
    adminToken: SYNTHETIC_SECRETS[1]!.text,
    packageVersion: null,
  };
  base.upstream.dispatches[0] = {
    ...base.upstream.dispatches[0]!,
    ...recordedRequest(body, {
      "content-type": "application/json",
      "x-custom-secret-hdr": `${PROMPT_SENTINELS[1]}-${promptSuffix}`,
    }),
  };
  return base;
}

function setSse(trace: ScenarioTrace, raw: string): void {
  trace.turns[0]!.rawBodyText = raw;
  trace.turns[0]!.rawBodyBase64 = Buffer.from(raw).toString("base64");
  trace.turns[0]!.sse = parseSseText(raw);
}

function seedStageBug(stage: ReplayStage, promptSuffix: string): { ts: ScenarioTrace; rust: ScenarioTrace } {
  const ts = makeBaseTrace("ts", promptSuffix);
  const rust = makeBaseTrace("rust", promptSuffix);
  const dispatch = rust.upstream.dispatches[0]!;

  if (stage === "ingress") {
    const mutated = {
      ...(dispatch.body as Record<string, unknown>),
      metadata: { [PROMPT_SENTINELS[1]]: `mutated-${SYNTHETIC_SECRETS[0]!.text}` },
    };
    dispatch.body = mutated;
    dispatch.bodyBase64 = Buffer.from(JSON.stringify(mutated)).toString("base64");
  } else if (stage === "route") {
    dispatch.target = "p2";
    dispatch.path = "/p2/v1/responses";
    rust.upstream.dispatchesByTarget = { p1: 0, p2: 1 };
  } else if (stage === "key-order") {
    const raw = JSON.stringify({
      stream: true,
      model: "m1",
      temperature: 1,
      input: [{ role: "user", content: `${PROMPT_SENTINELS[0]}-${promptSuffix}` }],
      metadata: { [PROMPT_SENTINELS[1]]: `${PROMPT_SENTINELS[2]}-${promptSuffix}` },
    });
    dispatch.body = JSON.parse(raw);
    dispatch.bodyBase64 = Buffer.from(raw).toString("base64");
  } else if (stage === "number-format") {
    const raw = Buffer.from(dispatch.bodyBase64, "base64").toString("utf8").replace('"temperature":1', '"temperature":1.0');
    dispatch.body = JSON.parse(raw);
    dispatch.bodyBase64 = Buffer.from(raw).toString("base64");
  } else if (stage === "sse-event-missing") {
    const raw = rust.turns[0]!.rawBodyText.replace(
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_r01","delta":" second"}\n\n',
      "",
    );
    setSse(rust, raw);
  } else if (stage === "double-terminal") {
    const extra = 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_r01","status":"completed","output":[]}}\n\n';
    const raw = rust.turns[0]!.rawBodyText.replace("data: [DONE]\n\n", extra + "data: [DONE]\n\n");
    setSse(rust, raw);
  } else if (stage === "usage-missing") {
    const raw = rust.turns[0]!.rawBodyText.replace(',"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}', "");
    setSse(rust, raw);
    rust.management.logs[0]!.inputTokens = null;
    rust.management.logs[0]!.outputTokens = null;
    rust.management.logs[0]!.totalTokens = null;
  } else if (stage === "extra-dispatch") {
    rust.upstream.dispatches.push({ ...structuredClone(dispatch), seq: 2 });
    rust.upstream.dispatchesByTarget.p1 = 2;
    rust.upstream.receivedRequests = 2;
  }
  return { ts, rust };
}

function checkNoLeaks(report: ReplayDeduplicationReport): { leakedSecrets: string[]; leakedPrompts: string[] } {
  const serialized = JSON.stringify(report);
  const leakedSecrets = findSecrets(SYNTHETIC_SECRETS, [{ name: "replay-report", text: serialized }]);
  const leakedPrompts = PROMPT_SENTINELS.filter((sentinel) => serialized.includes(sentinel));
  return { leakedSecrets, leakedPrompts };
}

function compareSeeded(stage: ReplayStage, promptSuffix: string, caseId: string): ReplayComparisonInput {
  const { ts, rust } = seedStageBug(stage, promptSuffix);
  const cmp = compareTraces(ts, rust);
  return { caseId, differences: cmp.differences, problems: cmp.problems, hasLeak: cmp.hasLeak };
}

/**
 * Verifies every replay checkpoint produces its exact stage fingerprint,
 * collapses 100 varied-prompt identical root causes to 1 bucket, and leaks 0 secret/prompt bytes.
 */
export function runReplayFingerprintControls(): ReplayControlsSummary {
  const controls: ReplayControlOutcome[] = REPLAY_STAGES.map((stage) => {
    const input = compareSeeded(stage, `single-${stage}`, `ctrl-${stage}`);
    const report = deduplicateReplayMismatches([input]);
    const actualStage = report.buckets[0]?.stage ?? null;
    const { leakedSecrets, leakedPrompts } = checkNoLeaks(report);
    const passed =
      report.uniqueBuckets === 1
      && actualStage === stage
      && leakedSecrets.length === 0
      && leakedPrompts.length === 0;
    return {
      stage,
      expectedStage: stage,
      actualStage,
      fingerprintId: report.buckets[0]?.id ?? null,
      leakedSecrets,
      leakedPrompts,
      passed,
    };
  });

  const batch: ReplayComparisonInput[] = [];
  for (let i = 0; i < 100; i++) {
    batch.push(compareSeeded("sse-event-missing", `varied-prompt-${i}-${"x".repeat(i % 17)}`, `case-${i}`));
  }
  const dedupReport = deduplicateReplayMismatches(batch);
  const dedupLeaks = checkNoLeaks(dedupReport);
  const dedupPassed =
    dedupReport.totalComparisons === 100
    && dedupReport.totalMismatches === 100
    && dedupReport.uniqueBuckets === 1
    && dedupReport.buckets[0]?.count === 100
    && dedupReport.buckets[0]?.stage === "sse-event-missing"
    && dedupLeaks.leakedSecrets.length === 0
    && dedupLeaks.leakedPrompts.length === 0;

  return {
    passed: controls.every((item) => item.passed) && dedupPassed,
    controls,
    dedupControl: {
      passed: dedupPassed,
      totalComparisons: dedupReport.totalComparisons,
      uniqueBuckets: dedupReport.uniqueBuckets,
      bucketCount: dedupReport.buckets[0]?.count ?? 0,
      leakedSecrets: dedupLeaks.leakedSecrets,
      leakedPrompts: dedupLeaks.leakedPrompts,
    },
  };
}
