import { readFileSync } from "node:fs";
import { repoPath } from "./repo-root";

/**
 * Source-only inventory for cross-owner wiring assertions. Files are read, not
 * executed. responses-core-modules.test.ts compares the inventory to the source import graph.
 */
export const RESPONSES_CORE_MODULES = [
  "core.ts",
  "core-pipeline.ts",
  // Reached from core-pipeline.ts and adapter-dispatch.ts: the routed compact readable-history guard (#9893).
  "compact-readable-guard.ts",
  "hosted-advisor-spend.ts",
  "image-context-recovery.ts",
  "compaction-retention.ts",
  // Reached from core-pipeline.ts: opt-in routed compaction history budgeting and rapid-loop refusal (#10078).
  "compaction-loop-guard.ts",
  "compaction-protection.ts",
  "core-options.ts",
  "native-response-control.ts",
  "native-continuation-refusal.ts",
  "native-continuation-send.ts",
  // Reached from passthrough dispatch, request transport, and native continuations: configuration_update effort logging (#9578).
  "configuration-update-effort.ts",
  "native-tool-results.ts",
  "native-response-output.ts",
  "native-response-json.ts",
  "native-injection-protocol.ts",
  "native-injection-replay.ts",
  // Reached from passthrough dispatch: the physical replay guard for a native reset/EOF replacement (#8292).
  "native-replay-guard.ts",
  // Reached from passthrough delivery: opt-in estimated usage for providers that omit it (#7427).
  "estimated-usage.ts",
  // Reached from request preparation and compact: hard-lock side-request reroute of routed sessions.
  "hard-lock-session-provenance.ts",
  "hard-lock-side-reroute.ts",
  // Reached from request normalization: routed roster guidance while the hard lock blocks.
  "hard-lock-roster-guidance.ts",
  "native-steering.ts",
  "native-steering-settings.ts",
  "native-steering-policy.ts",
  "native-steering-replay.ts",
  "codex-ws-caller.ts",
  "codex-ws-cooldown.ts",
  "codex-ws-correlation.ts",
  // Reached from native dispatch: acknowledged-prefix state and its physical-send accounting.
  "codex-ws-send-accounting.ts",
  "core-lifetime.ts",
  "core-replay.ts",
  "anthropic-replay-ownership.ts",
  "native-reasoning-strip.ts",
  "core-errors.ts",
  "core-opaque-recovery.ts",
  "core-codex-account.ts",
  "core-combo-failure.ts",
  "core-auth.ts",
  "core-normalize.ts",
  "core-combo.ts",
  "combo-admission.ts",
  "combo-jev-decision.ts",
  "combo-child-attempt.ts",
  "combo-failure-advance.ts",
  // Reached from core-combo.ts: the per-target send-budget scope moved out of it (#9163).
  "combo-send-budget-scope.ts",
  "combo-target-binding.ts",
  // Reached from core.ts: the keepalive head a slow streaming combo selection commits (#8326).
  "combo-selection-keepalive.ts",
  "deferred-send-reporter.ts",
  "combo-admission-snapshot.ts",
  "combo-requested-effort.ts",
  "core-combo-native.ts",
  // Reached from core-combo.ts: tool-loop continuations stay on the lane's previous target (#7298).
  "combo-tool-loop-pin.ts",
  "command-code-decision-refusal.ts",
  // Reached from core-pipeline.ts, run-turn-execution.ts and chat-completions.ts: HTTP refusals for Codex (App Server).
  "codex-app-server-refusal.ts",
  // Reached from run-turn-execution.ts: Claude Code refusals before a CLI launch.
  "claude-cli-run-turn-refusal.ts",
  // Reached from run-turn-execution.ts and chat-completions.ts: failures and budgets of local agent turns.
  "local-agent-failure.ts",
  "codex-tool-delivery.ts",
  // Reached from core-combo.ts: opt-in JEV session pin keeps a session on its decided target (#7525).
  "jev-session-pin.ts",
  // Reached from core-combo.ts: the JEV model backend's internal decision turn.
  "jev-model-invoke.ts",
  // Reached from core-combo.ts: JEV effort choices and resolved native quota identity.
  "jev-combo-choice.ts",
  // Reached from core-combo.ts: JEV subscription-fallback admission and cooldown recovery gating.
  "jev-subscription-gate.ts",
  // Reached from core-normalize.ts, request-prepare.ts and core-codex-account.ts: JEV subscription quota pacing.
  "jev-quota-pacing-apply.ts",
  // Reached from core-combo.ts: the operator deniedModels policy inside a Combo ladder (#9218).
  "combo-model-denial.ts",
  // Reached from core-combo.ts: the fallback-policy guard on primary and JEV reselection hops (#9218).
  "combo-hop-check.ts",
  "request-prepare.ts",
  // Direct provider turn admission, transcript integrity, compaction and local continuation.
  "provider-persistent.ts",
  "provider-persistent-admission.ts",
  "provider-persistent-authority.ts",
  "provider-persistent-checks.ts",
  "provider-persistent-clock.ts",
  "provider-persistent-delivery.ts",
  "provider-persistent-context.ts",
  "provider-persistent-continuity.ts",
  "provider-persistent-evidence.ts",
  "provider-persistent-history.ts",
  "provider-persistent-languages.ts",
  "provider-persistent-questions.ts",
  "provider-persistent-request.ts",
  "provider-persistent-review.ts",
  "provider-persistent-steer.ts",
  "provider-persistent-step.ts",
  "provider-persistent-stream.ts",
  "provider-persistent-summary.ts",
  "provider-persistent-turns.ts",
  "request-prepare-routing.ts",
  "request-prepare-subagent.ts",
  "request-prepare-auth.ts",
  // Reached from request-prepare.ts: leaving the Antigravity direct lane on a reroute (#9218).
  "request-prepare-direct-lane.ts",
  "input-admission-response.ts",
  "codex-daybreak-wire.ts",
  "replay-owner.ts",
  // Reached from request-prepare.ts and compact.ts: the eager Codex MCP catalog diagnostic (#8133).
  "codex-tool-catalog.ts",
  // Reached from codex-tool-catalog.ts: the rendered Code Mode exec section parser.
  "code-mode-collab-surface.ts",
  "turn-membership.ts",
  "policy-request-scope.ts",
  "skills-snapshot.ts",
  "shadow-follow-conversation.ts",
  "shadow-target-availability.ts",
  "compaction-routing.ts",
  "main-hard-lock-routing.ts",
  "mandatory-tool-choice.ts",
  "compaction-recovery.ts",
  // Reached from compaction-recovery.ts: pre-turn model-switch V2 compaction 429 Retry-After omission (#9543).
  "compaction-preturn-fallback.ts",
  "compaction-recovery-policy.ts",
  "memory-models.ts",
  "request-transport.ts",
  "transport-copilot-negotiation.ts",
  "transport-oauth-selection.ts",
  "transport-adapter-binding.ts",
  "transport-oauth-dispatch.ts",
  "recovery-attempt-primitives.ts",
  // Reached from request-transport.ts: opt-in DeepSeek upload-backed image replay.
  "deepseek-image-files.ts",
  "request-sidecar-auth.ts",
  "response-effects.ts",
  "response-tool-ownership.ts",
  "request-send-budget.ts",
  "request-spend.ts",
  "spend-send-settlement.ts",
  "request-spend-target.ts",
  "account-auto-pause-recovery.ts",
  "passthrough-execution.ts",
  "passthrough-dispatch.ts",
  "passthrough-tool-inspection.ts",
  "passthrough-send-recovery.ts",
  "passthrough-reset-recovery.ts",
  "upstream-host-circuit.ts",
  "pre-send.ts",
  "passthrough-build-error.ts",
  // Reached from passthrough-dispatch.ts: exact-URL OpenGateway empty-completion recovery.
  "passthrough-completion.ts",
  "opengateway-completion-guard.ts",
  "outbound-request-body.ts",
  "bare-namespace-aliases.ts",
  "passthrough-observations.ts",
  "passthrough-key-rotation.ts",
  // Reached from passthrough/adapter dispatch, compact and runTurn: local spend-ledger refusal mapping.
  "spend-storage-error.ts",
  // Reached from passthrough dispatch: local pacing refusals retain 429 and Retry-After.
  "pacing-overload.ts",
  // Reached from core.ts, the Combo loop and the physical send: Combo admission checked again at the send.
  "send-admission.ts",
  // Reached from http-send.ts and the Codex WebSocket exchange: each send's wire record (#9434).
  "attempt-wire-marks.ts",
  "reset-replay.ts",
  "passthrough-delivery.ts",
  "passthrough-quota-outcomes.ts",
  "passthrough-sse-rewrites.ts",
  "passthrough-buffered-json.ts",
  "passthrough-json-delivery.ts",
  "passthrough-plaintext-sse.ts",
  // Reached from passthrough-delivery.ts: buffered combo children must honor a required tool_choice (#7456).
  "combo-required-tool-contract.ts",
  // Reached from passthrough-delivery.ts: streaming combo children enforce the caller's required tool (#7456).
  "combo-required-tool-stream.ts",
  "combo-required-tool-fulfillments.ts",
  "buffered-sse-json.ts",
  "terminal-error-redaction.ts",
  "non-replayable-error.ts",
  "native-terminal-replay.ts",
  "sidecar-execution.ts",
  "sidecar-send-budget.ts",
  "completion-policy.ts",
  "run-turn-execution.ts",
  "adapter-dispatch.ts",
  "adapter-send.ts",
  "adapter-credential-recovery.ts",
  "adapter-body-recovery.ts",
  "adapter-failure-response.ts",
  // Reached from adapter-dispatch.ts: the non-2xx upstream message this proxy composes (#8352).
  "adapter-failure-message.ts",
  "antigravity-validation-refusal.ts",
  "antigravity-model-denial-recovery.ts",
  "antigravity-fault-rotation.ts",
  "adapter-continuation.ts",
  "continuation-failures.ts",
  "adapter-delivery.ts",
  "anthropic-image-context.ts",
  "anthropic-thinking-recovery.ts",
  "advisor-slot.ts",
  // Reached from advisor-slot.ts: shared question bounds/clip helper for opt-in question-only consultation text (#7526).
  "advisor-question.ts",
  "advisor-retention.ts",
  "advisor-plan-slot.ts",
  "policy-refusal.ts",
  // Reached from core-pipeline.ts: the Antigravity ACP use-policy preflight (plan 080, #8480).
  "agy-acp-preflight.ts",
  // Reached from core-pipeline.ts: the Mistral Vibe ACP use-policy preflight, which wraps the Antigravity one (#9569).
  "vibe-acp-preflight.ts",
] as const;

export type ResponsesCoreModule = typeof RESPONSES_CORE_MODULES[number];

export function readResponsesCoreModule(name: ResponsesCoreModule): string {
  return readFileSync(repoPath("src", "server", "responses", name), "utf8");
}

/** Preserve cross-site source assertions without reading only the thin facade. */
export function readResponsesCoreSource(): string {
  return RESPONSES_CORE_MODULES.map(readResponsesCoreModule).join("\n");
}
