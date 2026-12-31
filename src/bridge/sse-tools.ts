import { UNDECLARED_TOOL_CALL_MESSAGE } from "../lib/client-error-body";
import { classifyError, type OcxErrorPayload } from "../lib/errors";
import { coerceIntegerToolArguments } from "../lib/tool-argument-integers";
import { mayBecomePatchEnvelope } from "../responses/apply-patch-envelope";
import { mayBecomeCodeModeShellInput } from "../responses/code-mode-shell-input";
import { ProgressiveFreeformInputReader } from "../responses/progressive-freeform-input";
import { rememberAndSerializeExtraContent, rememberExtraContentForReplay } from "../responses/thought-signature-replay";
import { declaresCodeModeExec, normalizeDeclaredToolName, type AdapterEvent } from "../types";
import { toolCallArgumentsCouldBeJson, toolCallArgumentsUsable, undeclaredToolCallMessageFor, undeclaredToolError, type OutputItem } from "./internal";
import type { SseReasoning } from "./sse-reasoning";
import type { SseState } from "./sse-state";
import { freeformInput, isUndeclaredTool, parseArgsObj, toolKind, type ToolCatalog } from "./tool-input";

export class SseTools {
  constructor(
    private readonly state: SseState,
    private readonly reasoning: SseReasoning,
    private readonly catalog: ToolCatalog,
  ) {}

  private fail(failure: OcxErrorPayload) {
    this.state.emit("response.failed", {
      response: {
        ...this.state.responseSnapshot("failed", this.state.ledger.output),
        error: failure,
        last_error: failure,
      },
    });
    this.state.reportTerminal("failed");
    return true;
  }

  start(event: Extract<AdapterEvent, { type: "tool_call_start" }>): boolean {
    const effectiveName = normalizeDeclaredToolName(event.name, this.state.options.declaredToolNames, undefined, this.state.options.bareCustomToolNames);
    const codeModeHelperName = effectiveName === "exec" && event.name !== effectiveName
      ? event.name
      : undefined;
    if (isUndeclaredTool(effectiveName, this.state.options)) {
      const { status, errorType } = undeclaredToolError(this.state.options.comboAttempt);
      const failure = classifyError(status, errorType, UNDECLARED_TOOL_CALL_MESSAGE);
      if (!this.state.options.comboAttempt) failure.message = undeclaredToolCallMessageFor(event.name);
      return this.fail(failure);
    }
    const { realName, ns, freeform, toolSearch } = toolKind(effectiveName, this.catalog);
    const itemId = toolSearch ? this.state.outputItemId("tool_search_call", "tsc") : freeform ? this.state.outputItemId("custom_tool_call", "ctc") : this.state.outputItemId("function_call", "fc");
    const item = toolSearch
      ? { type: "tool_search_call", id: itemId, call_id: event.id, execution: "client", arguments: {}, status: "in_progress" }
      : freeform
      ? { type: "custom_tool_call", id: itemId, call_id: event.id, name: realName, ...(ns ? { namespace: ns } : {}), input: "", status: "in_progress" }
      : { type: "function_call", id: itemId, call_id: event.id, name: realName, arguments: "", status: "in_progress", ...(ns ? { namespace: ns } : {}) };
    this.state.emit("response.output_item.added", { output_index: this.state.outputIndex, item });
    this.state.currentToolCall = { itemId, outputIndex: this.state.outputIndex, callId: event.id, name: realName, args: "", argsBytes: 0, namespace: ns, freeform, toolSearch, codeModeHelperName, providerMetadata: event.providerMetadata };
    this.state.budget.openCall(event.id);
    return false;
  }

  delta(event: Extract<AdapterEvent, { type: "tool_call_delta" }>) {
    const call = this.state.currentToolCall;
    if (!call) return;
    ({ value: call.args, bytes: call.argsBytes } = this.state.ledger.appendStringDirect(
      call.args,
      call.argsBytes,
      event.arguments,
      "tool_args",
      call.callId,
    ));
    if (!call.freeform && !call.toolSearch) {
      if (toolCallArgumentsCouldBeJson(call.args)) {
        this.state.emit("response.function_call_arguments.delta", {
          item_id: call.itemId, output_index: call.outputIndex,
          delta: event.arguments,
        });
      }
    }
    if (call.freeform && !call.codeModeHelperName) {
      const ownsFreeformGrammar = call.namespace === undefined
        || call.namespace === "functions";
      call.freeformReader ??= new ProgressiveFreeformInputReader();
      const full = call.freeformReader.update(
        call.args,
        ownsFreeformGrammar ? call.name : "",
      );
      if (full !== null) {
        const emitted = call.inputEmitted ?? "";
        const mayCompile = declaresCodeModeExec(this.state.options.declaredToolNames)
          && !call.namespace
          && call.name === "exec";
        const mayNormalize = ownsFreeformGrammar && call.name === "apply_patch";
        if (!((mayCompile || mayNormalize) && mayBecomePatchEnvelope(full))
          && !(mayCompile && mayBecomeCodeModeShellInput(call.args, full))
          && full.startsWith(emitted) && full.length > emitted.length) {
          this.state.emit("response.custom_tool_call_input.delta", {
            item_id: call.itemId, output_index: call.outputIndex,
            delta: full.slice(emitted.length),
          });
          call.inputEmitted = full;
        }
      }
    }
  }

  end(event: Extract<AdapterEvent, { type: "tool_call_end" }>): boolean {
    const call = this.state.currentToolCall;
    if (event.incomplete) {
      this.close("incomplete");
    } else if (call && !call.freeform && !call.toolSearch && !toolCallArgumentsUsable(call.args)) {
      this.close("incomplete");
      this.reasoning.flushHiddenReasoningEnvelope();
      return this.fail(classifyError(502, "upstream_error", "upstream stream produced malformed tool call arguments"));
    } else {
      this.close("completed");
    }
    return false;
  }

  private customInput(call: NonNullable<SseState["currentToolCall"]>) {
    return freeformInput(this.state.options.declaredToolNames, call.args, call.name, call.namespace, call.codeModeHelperName);
  }

  close(status: "completed" | "incomplete" = "completed") {
    const call = this.state.currentToolCall;
    if (!call) return;
    const argsStr = status === "incomplete" ? call.args || "{}" : coerceIntegerToolArguments(
      call.args || "{}",
      this.state.options.toolParameterSchemas?.get(call.name),
      call.namespace === undefined ? call.name : undefined,
    );
    if (status === "completed") {
      if (!call.freeform && !call.toolSearch) {
        this.state.emit("response.function_call_arguments.done", {
          item_id: call.itemId, output_index: call.outputIndex, arguments: argsStr,
        });
      }
      if (call.freeform) {
        this.state.emit("response.custom_tool_call_input.done", {
          item_id: call.itemId, output_index: call.outputIndex,
          ...(call.namespace ? { namespace: call.namespace } : {}),
          input: this.customInput(call),
        });
      }
    }
    void rememberExtraContentForReplay(call.callId, call.providerMetadata, this.state.replayCacheScope);
    const item = call.toolSearch
      ? {
          type: "tool_search_call", id: call.itemId,
          call_id: call.callId, execution: "client",
          arguments: parseArgsObj(call.args), status,
        }
      : call.freeform
      ? {
          type: "custom_tool_call", id: call.itemId,
          call_id: call.callId, name: call.name,
          ...(call.namespace ? { namespace: call.namespace } : {}),
          input: this.customInput(call), status,
        }
      : {
          type: "function_call", id: call.itemId,
          call_id: call.callId, name: call.name,
          arguments: argsStr, status,
          ...(call.namespace ? { namespace: call.namespace } : {}),
          ...(rememberAndSerializeExtraContent(call.callId, call.providerMetadata, this.state.replayCacheScope).extra ?? {}),
        };
    this.state.emit("response.output_item.done", { output_index: call.outputIndex, item });
    this.state.ledger.pushOutput(item as OutputItem);
    this.state.budget.closeCall(call.callId);
    this.state.outputIndex++;
    this.state.currentToolCall = null;
    if (this.reasoning.pendingSignatureAfterOutput) this.reasoning.flushHiddenReasoningEnvelope(item.id);
    this.reasoning.flushDeferredHiddenReasoning();
  }

  abort() {
    if (!this.state.currentToolCall) return;
    this.state.budget.closeCall(this.state.currentToolCall.callId);
    this.state.currentToolCall = null;
  }
}
