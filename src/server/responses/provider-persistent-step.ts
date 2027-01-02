import { persistentProtocol, type PersistentProtocol } from "../../adapters/persistent-protocol";
import { buildToolNameTransforms } from "../../adapters/anthropic-wire";
import { TurnReasoning } from "../../adapters/openai-responses/turn-reasoning";
import { PERSISTENT_DEFAULT_EFFORT, reviewOutputTokens, samePersistentDestination } from "../../config/provider-persistent";
import { captureConfigGeneration } from "../../lib/state-store-sweeper";
import { estimateTokens } from "../../lib/token-estimate";
import { isReplayRefusalResponse, markResponseNonReplayable } from "../../lib/upstream-retry";
import { isKeyInCooldown } from "../../providers/api-key-cooldowns";
import { OPENCODE_GO_SESSION_HEADER } from "../../providers/opencode-go-transport";
import { routedProviderConfig } from "../../providers/routed-config";
import { sameProviderContinuationOwner } from "../../responses/provider-continuation";
import { anthropicReplayTransportIdentity } from "../../responses/anthropic-replay-binding";
import type { RouteResult } from "../../router";
import { namespacedToolName, type OcxParsedRequest, type OcxProviderContinuationOwner } from "../../types";
import type { PersistentVerification } from "../../usage/persistent-verification";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { comboToolLoopRouteIdentity } from "./combo-tool-loop-pin";
import { applyReasoningDisplayPolicy } from "./core-normalize";
import type { ResponsesRequestContext } from "./core-options";
import type { PersistentDispatch } from "./provider-persistent-authority";
import { permitsPersistentTool } from "./provider-persistent-context";
import { historyHash, INITIAL_CHECK_RECEIPT, minimumReplayBytes, persistentOwner, STEER_RECEIPT, verifyHistory } from "./provider-persistent-history";
import { requestsDecision } from "./provider-persistent-questions";
import { matchesReviewRequest } from "./provider-persistent-review";
import { RESPONSE_CANCELLED } from "./provider-persistent-steer";
import { consumeSummary, type SummaryReplay } from "./provider-persistent-summary";
import { denied, finishTurn, parkSteer, record, type State, type Turn } from "./provider-persistent-turns";

const MAX_TOOL_IDS = 16_384;

function servesSavedRow({ providerName, provider }: RouteResult, saved: RouteResult["provider"] | undefined): boolean {
  if (!saved) return false;
  try {
    const { headers: fixed, responsesPath, chatCompletionsPath } = routedProviderConfig(providerName, saved);
    const expected = { ...saved, headers: fixed, responsesPath, chatCompletionsPath };
    const headers = { ...provider.headers };
    if (!fixed?.[OPENCODE_GO_SESSION_HEADER]) delete headers[OPENCODE_GO_SESSION_HEADER];
    return samePersistentDestination({ ...provider, adapter: saved.adapter, headers }, expected);
  } catch {
    return false;
  }
}

export class PersistentStep {
  readonly generation = captureConfigGeneration();
  readonly signal: AbortSignal;
  readonly limit: NonNullable<OcxParsedRequest["_providerPersistent"]>;
  private readonly timer: ReturnType<typeof setTimeout>;
  private closed = false;
  private permits = 1;
  private verifying = false;
  // Object identity authorizes a tool-free review dispatch, never an incoming flag.
  private reviewer?: OcxParsedRequest;
  deliveredSteer = false;
  amended = false;
  private textOnly = false;
  task?: string[];
  private snapshot?: PersistentVerification;
  private transportCurrent?: () => boolean;
  private physicalCurrent?: () => boolean;
  private rejection?: string;
  private replayBytes = 0;
  private timedOut = false;
  toWireName = (name: string) => name;
  grantFailure: () => string | undefined = () => undefined;
  private destination?: RouteResult["provider"];
  private readonly protocol: PersistentProtocol;
  streaming = false;
  constructor(readonly turn: Turn, readonly provider: string, readonly adapter: string, readonly model: string,
    readonly maxTokens: number, private readonly clientSignal: AbortSignal, readonly compact: boolean, readonly steering: boolean, private readonly userInput: boolean,
    private readonly isAdmitted: () => boolean, readonly replay?: SummaryReplay) {
    this.protocol = persistentProtocol(adapter)!;
    this.limit = { modelId: model, effort: turn.policy.effort, maxOutputTokens: maxTokens, reviewTokens: reviewOutputTokens(adapter, maxTokens) };
    if (adapter === "openai-responses") this.limit.turnReasoning = turn.reasoning ??= new TurnReasoning();
    const deadline = new AbortController();
    this.signal = AbortSignal.any([clientSignal, deadline.signal]);
    this.timer = setTimeout(() => {
      this.timedOut = true;
      deadline.abort();
    }, Math.max(0, turn.deadline - Date.now()));
    this.timer.unref();
    this.signal.addEventListener("abort", this.abort, { once: true });
    if (this.signal.aborted) this.abort();
  }
  get signed() { return this.protocol.signed; }
  get summaryOnly() { return this.replay?.fixed || this.replay?.phase === "standalone_turn"; }
  get requestedEffort() { return this.replay?.fixed ? this.limit.effort : "persistent"; }
  private updateSnapshot(state: State) {
    if (!this.snapshot) return;
    const { checks, sends, continuations } = this.turn;
    const tracked = checks && checks.status !== "inactive";
    this.snapshot.total = tracked ? checks.total : 0;
    this.snapshot.completed = tracked ? checks.total - checks.remaining : 0;
    this.snapshot.calls = sends;
    this.snapshot.continuations = continuations;
    const review = this.turn.review;
    if (review && (!tracked || checks.status === "satisfied")) {
      this.snapshot.reviews = review.reviews;
      this.snapshot.state = review.decision === "BLOCKED" && (state === "failed" || state === "completed") ? "paused"
        : !["running", "tools", "completed"].includes(state) ? "failed"
        : review.decision === "COMPLETE" ? "reviewed" : state === "completed" ? "paused" : "pending";
      return;
    }
    this.snapshot.state = !tracked ? "unchecked"
      : checks.failure || !["running", "tools", "completed"].includes(state) ? "failed"
      : checks.status === "satisfied" ? "satisfied"
      : state === "completed" ? "paused" : "pending";
  }
  private abort = () => this.close(this.expired() ? "expired" : "cancelled");
  expired() { return this.timedOut || Date.now() >= this.turn.deadline; }

  inactiveReason(): string | undefined {
    if (this.expired() || this.turn.state === "expired") return "deadline reached";
    if (this.closed || this.signal.aborted || this.turn.state !== "running") return "turn stopped";
    if (captureConfigGeneration() !== this.generation) return "configuration changed during dispatch";
    return undefined;
  }

  authorityFailure(): string | undefined {
    const reason = this.inactiveReason();
    if (reason) return reason;
    const withdrawn = this.grantFailure();
    if (withdrawn) return withdrawn;
    try {
      if (!this.isAdmitted() || (this.physicalCurrent && !this.physicalCurrent())) return "authorization expired or was revoked";
      if (this.transportCurrent && !this.transportCurrent()) return "the provider transport changed";
    } catch {
      return "cannot verify the active authorization";
    }
    return undefined;
  }

  refusal(): string | undefined {
    return this.authorityFailure() ?? this.budgetFailure();
  }

  budgetFailure(): string | undefined {
    if (this.turn.sends >= this.turn.policy.maxRequests) return "call budget reached";
    if (this.turn.inputBytes >= this.turn.policy.maxInputBytes) return "request byte budget reached";
    return undefined;
  }

  toolRefusal(): string | undefined {
    if (this.turn.review && this.turn.sends + 2 > this.turn.policy.maxRequests) return "call budget cannot cover tool result and review";
    return this.refusal() ?? (this.turn.inputBytes + this.replayBytes > this.turn.policy.maxInputBytes
      ? "request byte budget cannot cover the existing history" : undefined);
  }

  bind(ctx: ResponsesRequestContext, route: RouteResult, parsed: OcxParsedRequest): Response | undefined {
    const reason = this.refusal();
    if (reason) return denied(ctx, reason);
    if (resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, "responses", route.staticPolicy).adapter !== this.adapter) {
      return denied(ctx, "this provider serves the model over another protocol");
    }
    const identity = comboToolLoopRouteIdentity(route);
    const revision = historyHash(route.provider.apiKeySelectionRevision ?? null);
    if (this.turn.selection && this.turn.selection !== revision) return denied(ctx, "the selected pool entry changed");
    if (route.routeKind !== "explicit-provider" || route.routeReason !== "explicit-provider-namespace"
      || route.providerName !== this.provider || route.modelId !== this.model || parsed.modelId !== this.model
      || !servesSavedRow(route, ctx.config.providers[this.provider])
      || route.combo || route.credentialDomainRewrite
      || (this.turn.route !== undefined && this.turn.route !== identity)
      || !!parsed._compactionRequest !== !!this.turn.window.remote || parsed._advisorGuard || parsed._memoryModelPhase || !parsed.stream
      || (parsed.options.reasoning ?? PERSISTENT_DEFAULT_EFFORT) !== this.limit.effort || parsed.options.thinkingEnabled === false
      || parsed.options.maxOutputTokens !== this.limit.maxOutputTokens || parsed.options.serviceTier) {
      return denied(ctx, "the selected route, effort or limits changed");
    }
    this.turn.route = identity;
    this.turn.selection = revision;
    const destination = route.provider;
    const transport = anthropicReplayTransportIdentity(destination);
    const selected = destination._apiKeyAttempt?.entryId;
    this.transportCurrent = () => (!selected || !isKeyInCooldown(this.provider, selected))
      && anthropicReplayTransportIdentity(destination) === transport;
    if (this.signed) this.toWireName = buildToolNameTransforms(route.provider).toWire;
    this.destination = destination;
    parsed._providerPersistent = this.limit;
    applyReasoningDisplayPolicy(parsed, route.provider, "responses");
    if (this.compact) parsed._summaryProhibitsToolCalls = true;
    return undefined;
  }

  decline(ctx: Pick<ResponsesRequestContext, "logCtx">, detail: string): Response {
    this.rejection = detail;
    return denied(ctx, detail);
  }

  noteFailure(response: Response): void {
    if (isReplayRefusalResponse(response)) this.turn.cause ??= "lost connection";
    else if (response.status >= 400 && response.status <= 599) this.turn.cause ??= response.status;
  }

  stopReason(): string | undefined {
    return this.expired() ? "deadline reached" : this.rejection;
  }

  failure(ctx: ResponsesRequestContext, response: Response): Response {
    const detail = this.stopReason();
    if (detail) {
      void response.body?.cancel().catch(() => {});
      return denied(ctx, detail);
    }
    markResponseNonReplayable(response);
    return response;
  }

  refuse(reason: string): never {
    this.rejection = reason;
    throw new Error("OpenCodex Persistent: " + reason);
  }

  private serving(parsed: OcxParsedRequest, grant: PersistentDispatch | undefined) {
    const owner = persistentOwner(parsed);
    const reason = this.refusal();
    if (reason) this.refuse(reason);
    if (!grant || (this.turn.dispatch && !grant.accepts(this.turn.dispatch))) {
      this.refuse("the serving credential or account selection changed");
    }
    let current: boolean;
    try { current = grant.current(); } catch { this.refuse("cannot verify the serving credential"); }
    if (!current) this.refuse("the serving credential changed before dispatch");
    const scope = parsed._reasoningReplayScope;
    if (!this.permits || !scope || this.signed && scope.current?.adapterName !== this.adapter
      || !owner || owner.adapterName !== this.adapter || owner.modelId !== this.model || owner.providerName !== this.provider
      || (this.turn.owner && !sameProviderContinuationOwner(this.turn.owner, owner))
      || (this.turn.queuedSteer && (!this.steering || this.turn.queuedSteer.owner !== historyHash(owner)))
      || this.signed && parsed._stripReasoningEncryptedContent || (parsed.options.reasoning ?? PERSISTENT_DEFAULT_EFFORT) !== this.limit.effort) {
      this.refuse("the serving identity or replay authority changed");
    }
    return { owner, dispatch: grant };
  }

  /** Google adapters reserve spend before the wire guard runs, so dispatch setup calls this too. */
  estimateSpend(parsed: OcxParsedRequest, raw: unknown, logCtx: ResponsesRequestContext["logCtx"]): void {
    if (this.requestedEffort !== "persistent" || typeof raw !== "string") return;
    logCtx.spendInputEstimateTokens = Math.max(1, estimateTokens(raw, this.model));
    logCtx.spendOutputCeilingTokens = (this.reviewer === parsed ? parsed._providerPersistent! : this.limit).maxOutputTokens;
  }

  prepareSend(parsed: OcxParsedRequest, raw: unknown, logCtx: ResponsesRequestContext["logCtx"],
    grant: PersistentDispatch | undefined, sent: { url: string; provider: RouteResult["provider"] }): () => void {
    if (this.requestedEffort === "persistent" && !this.closed) {
      this.snapshot ??= { state: "unchecked", completed: 0, total: 0, calls: 0, continuations: 0 };
      logCtx.persistentVerification = this.snapshot;
      this.updateSnapshot("running");
    }
    const { owner, dispatch } = this.serving(parsed, grant);
    if (typeof raw !== "string" || !this.destination) this.refuse("expected a serialized request");
    const bytes = Buffer.byteLength(raw);
    if (bytes + this.turn.inputBytes > this.turn.policy.maxInputBytes) {
      this.close("exhausted");
      this.refuse("request byte budget reached");
    }
    const wire: unknown = JSON.parse(raw);
    const privateLeg = this.reviewer === parsed;
    if (!!this.reviewer !== privateLeg || privateLeg !== !!parsed._providerPersistent?.independentReview) {
      this.refuse("unexpected review dispatch");
    }
    const limit = privateLeg ? parsed._providerPersistent! : this.limit;
    const destination = this.protocol.target ? sent.provider : this.destination;
    if (this.protocol.target && this.protocol.target(destination, limit) !== sent.url) this.refuse("unexpected request address");
    const issue = this.protocol.check(wire, limit, destination, parsed);
    if (issue || !record(wire)) this.refuse(issue ?? "invalid request");
    const body = this.protocol.view(wire, parsed, destination);
    if (privateLeg) {
      if (!this.turn.review || limit.modelId !== this.model || limit.effort !== this.limit.effort
        || limit.maxOutputTokens !== this.limit.reviewTokens
        || !matchesReviewRequest(body, parsed.context.messages[0]?.content)) this.refuse("invalid independent review request");
    } else this.prepareExecution(parsed, body, owner, bytes);
    this.estimateSpend(parsed, raw, logCtx);
    return () => {
      this.physicalCurrent = dispatch.current;
      this.turn.dispatch ??= dispatch.stamp;
      this.turn.inputBytes += bytes;
      delete this.turn.queuedSteer;
      this.turn.owner ??= { ...owner };
      this.permits--;
      this.turn.sends++;
      if (privateLeg) {
        this.turn.review!.reviews++;
        this.reviewer = undefined;
      } else if (this.verifying) this.turn.continuations++;
      this.updateSnapshot("running");
    };
  }

  private prepareExecution(parsed: OcxParsedRequest, body: Record<string, unknown>, owner: OcxProviderContinuationOwner, bytes: number) {
    if ((this.compact || (this.userInput || this.textOnly || this.turn.review?.noTools) && body.tools !== undefined) && (!record(body.tool_choice) || body.tool_choice.type !== "none")) {
      this.refuse("expected a response without tool calls");
    }
    this.acceptHistory(body);
    const checks = this.turn.checks;
    if (!this.compact) this.turn.review?.begin(parsed);
    else if (this.turn.review && !this.turn.window.steeredBeforeSummary) {
      if (this.turn.sends + 3 > this.turn.policy.maxRequests) {
        const limit = "call budget cannot cover compaction, answer and review";
        this.close("exhausted", limit);
        this.refuse(limit);
      }
      if (!this.task || !this.turn.review.compact(parsed, this.task)) this.refuse("cannot preserve the original evidence across compaction");
    }
    if (checks?.failure) {
      this.updateSnapshot("failed");
      this.refuse(checks.failure);
    }
    if (this.verifying && checks?.status === "pending"
      && bytes + this.turn.inputBytes + minimumReplayBytes(body) > this.turn.policy.maxInputBytes) {
      this.close("exhausted");
      this.refuse("request byte budget cannot cover a verification result");
    }
    this.limitTools(parsed, body);
    const used = this.rememberToolIds(body);
    this.limit.usedToolIds = { has: id => used.has(historyHash(id)) };
    this.replayBytes = bytes * 2 + this.turn.inputBytes > this.turn.policy.maxInputBytes
      ? minimumReplayBytes(body) : bytes;
    if (this.replay && !consumeSummary(this.replay, owner)) this.refuse("the summary owner changed or its receipt was used");
  }

  private acceptHistory(body: Record<string, unknown>): void {
    try {
      const offset = this.turn.history.prefix?.count;
      const steer = this.steering && !this.verifying;
      verifyHistory(this.turn.history, body, steer, this.toWireName, this.deliveredSteer);
      if (this.amended && !this.verifying && this.turn.review) {
        this.turn.history.lastResult = this.turn.history.lastAttempt = STEER_RECEIPT + this.turn.review.updates;
      }
      if (!this.verifying && !this.userInput && offset !== undefined) {
        this.turn.checks?.observe(body, offset, this.toWireName);
      }
    } catch (error) {
      this.refuse(error instanceof Error && error.message.startsWith("OpenCodex Persistent: ")
        ? error.message.slice("OpenCodex Persistent: ".length) : "invalid replay");
    }
  }

  private limitTools(parsed: OcxParsedRequest, body: Record<string, unknown>): void {
    const none = record(body.tool_choice) && body.tool_choice.type === "none";
    this.limit.singleTool = record(body.tool_choice) && body.tool_choice.disable_parallel_tool_use === true;
    const available = new Set(parsed.context.tools?.filter(permitsPersistentTool)
      .map(tool => this.toWireName(namespacedToolName(tool.namespace, tool.name))));
    this.limit.tools = new Set(!none && Array.isArray(body.tools)
      ? body.tools.map(tool => tool.name).filter(name => available.has(name)) : []);
    const review = this.turn.review;
    const checks = this.turn.checks;
    if (review || checks) this.limit.toolFailure = (events, visible, prose) => {
      const reason = review && visible && (prose === undefined || requestsDecision(prose, this.task?.join("\n")))
        ? "cannot combine a pause or approval with a tool"
        : checks?.toolFailure(events, visible)
          ?? review?.toolFailure(events, this.textOnly);
      if (reason) this.rejection = reason;
      return reason;
    };
  }

  private rememberToolIds(body: Record<string, unknown>): ReadonlySet<string> {
    // Keep tool id receipts until the turn ends, so no later window can run a call twice.
    const used = this.turn.toolIds ??= new Set<string>();
    if (Array.isArray(body.messages)) {
      for (const message of body.messages) {
        if (!Array.isArray(message.content)) continue;
        for (const block of message.content) if (block.type === "tool_use") {
          used.add(historyHash(block.id));
          if (used.size > MAX_TOOL_IDS) this.refuse("tool history capacity reached");
        }
      }
    }
    return used;
  }

  authorizeReview(request: OcxParsedRequest): string | undefined {
    const issue = this.refusal();
    if (issue) return issue;
    const { review, policy } = this.turn;
    if (!review || this.compact || this.userInput || this.permits || this.reviewer
      || policy.completionReview !== "independent" || review.reviews >= policy.maxContinuations + 1 + review.updates) {
      return "independent review is unavailable";
    }
    this.reviewer = request;
    this.permits++;
  }

  /** Codex shows the answer to its repeated request, so the reason has to outlive this one. */
  noteMissingCheck(): void {
    if (this.signal.aborted || this.stopReason() || this.authorityFailure()) return;
    const limit = this.budgetFailure();
    if (limit) this.close("exhausted", limit);
    else this.turn.cause ??= "no usable completion check";
  }

  isRevisedAnswerReview(request: OcxParsedRequest): boolean {
    return this.verifying && this.reviewer === request && !this.refusal();
  }

  private resumeRefusal(replayable: boolean, textOnly: boolean): { state?: State; issue: string } | { receipt: string } {
    const { review, history, policy, sends } = this.turn;
    const revoked = this.authorityFailure();
    if (revoked) return { issue: revoked };
    const receipt = history.lastResult ?? (review && history.lastAttempt) ?? (review && !history.progress && !review.resumed ? INITIAL_CHECK_RECEIPT : undefined);
    if (!review?.hasProgress || !receipt || !replayable || this.verifying || this.compact || this.userInput || this.permits
      || (!textOnly && (review.answerOnly || review.awaitingUser || this.turn.checks?.status === "satisfied"))
      || history.repeated || history.checkpoints.includes(receipt) || (!textOnly && !this.limit.tools?.size)) {
      return { state: "stalled", issue: "independent continuation needs verified progress and an eligible task" };
    }
    if (sends + (textOnly ? 2 : 3) > policy.maxRequests || this.turn.continuations >= policy.maxContinuations
      || this.turn.inputBytes + this.replayBytes > policy.maxInputBytes) {
      return { state: "exhausted", issue: this.turn.continuations >= policy.maxContinuations ? "continuation budget reached"
        : (sends + (textOnly ? 2 : 3) > policy.maxRequests ? "call" : "request byte") + " budget cannot cover an independent continuation" };
    }
    return { receipt };
  }

  canResume(replayable: boolean, textOnly: boolean): boolean {
    return "receipt" in this.resumeRefusal(replayable, textOnly);
  }

  claimResume(replayable: boolean, textOnly: boolean): string | undefined {
    const claim = this.resumeRefusal(replayable, textOnly);
    if ("issue" in claim) {
      if (claim.state) this.close(claim.state, claim.issue);
      return claim.issue;
    }
    const { receipt } = claim;
    const { review, history } = this.turn;
    review!.claim();
    this.turn.delivery?.resume();
    this.turn.unanswered = { prefix: history.prefix, compactedResult: history.compactedResult, checkpoints: [...history.checkpoints] };
    history.checkpoints.push(receipt);
    this.textOnly = textOnly;
    this.verifying = true;
    this.permits++;
  }

  claimRecheck(replayable: boolean, evidence = false): string | undefined {
    const revoked = this.authorityFailure();
    if (revoked) return revoked;
    const { lastResult, repeated, checkpoints } = this.turn.history;
    const checks = this.turn.checks?.status === "inactive" ? undefined : this.turn.checks;
    const receipt = lastResult ?? (evidence && checks?.fresh && !checkpoints.length ? INITIAL_CHECK_RECEIPT : undefined);
    if (!replayable || !receipt || repeated || checkpoints.includes(receipt) || this.compact || this.userInput || this.permits
      || (checks && (!checks.fresh || !this.limit.tools?.has(this.toWireName("exec_command"))))) {
      this.close("stalled");
      return "verification needs new progress";
    }
    const limit = this.budgetFailure() ?? (checks && this.turn.sends + 1 + checks.remaining + (this.turn.review ? 1 : 0) > this.turn.policy.maxRequests
      ? "call budget cannot cover the remaining checks" : undefined) ?? (this.turn.continuations >= this.turn.policy.maxContinuations
      ? "continuation budget reached" : undefined);
    if (limit) {
      this.close("exhausted", limit);
      return limit;
    }
    checks?.claim();
    checkpoints.push(receipt);
    this.permits++;
    this.verifying = true;
    return undefined;
  }

  noteOrdinaryAnswer(): void {
    if (this.userInput || this.compact || this.refusal()) return;
    this.turn.queuedSteer = parkSteer(this.turn);
  }

  pauseCancellation(): () => void {
    const { turn } = this;
    const count = turn.sends;
    return () => {
      if (turn.sends === count && (turn.state === "tools" || turn.state === "completed" && turn.queuedSteer)) {
        finishTurn(turn, "cancelled");
      }
    };
  }

  close(state: State = this.signal.aborted ? (this.expired() ? "expired" : "cancelled") : "failed", reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    if (state === "exhausted") this.turn.limit = reason.startsWith("call") ? "calls" : reason.startsWith("continuation") ? "continuations" : "bytes";
    this.updateSnapshot(state);
    delete this.physicalCurrent;
    delete this.task;
    delete this.reviewer;
    clearTimeout(this.timer);
    this.signal.removeEventListener("abort", this.abort);
    // Codex cuts the stream before a queued steer. Only a new user message can carry the work on.
    const { delivery, reasoning } = this.turn;
    const interrupted = state === "cancelled" && this.clientSignal.aborted && this.clientSignal.reason !== RESPONSE_CANCELLED && delivery
      && !this.turn.cause && !this.rejection && !this.budgetFailure() ? parkSteer(this.turn) : undefined;
    if (interrupted) {
      delete this.turn.review;
      delete this.turn.reasoning;
    }
    finishTurn(this.turn, state);
    if (interrupted) {
      this.turn.queuedSteer = interrupted;
      this.turn.delivery = delivery;
      this.turn.reasoning = reasoning;
    }
    if (this.turn.state !== "tools" && !this.turn.queuedSteer) delete this.turn.delivery;
  }
}
