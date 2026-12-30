import { UNDECLARED_TOOL_CALL_MESSAGE } from "../lib/client-error-body";
import { coerceIntegerToolArguments } from "../lib/tool-argument-integers";
import type { TranslatorBudget } from "../lib/translator-budget";
import { rememberAndSerializeExtraContent, rememberExtraContentForReplay } from "../responses/thought-signature-replay";
import { normalizeDeclaredToolName, type AdapterEvent, type OcxReasoningReplayScopeRef, type OcxProviderOpaqueToolCallMetadata } from "../types";
import { toolCallArgumentsUsable, undeclaredToolCallMessageFor, undeclaredToolError, uuid } from "./internal";
import type { createOutputLedger } from "./output-ledger";
import { freeformInput, isUndeclaredTool, parseArgsObj, toolKind, type ToolCatalog } from "./tool-input";

export interface JsonToolOptions extends ToolCatalog {
  declaredToolNames?: ReadonlySet<string>;
  bareCustomToolNames?: ReadonlySet<string>;
  enforceDeclaredToolNames?: boolean;
  comboAttempt?: boolean;
  toolParameterSchemas?: ReadonlyMap<string, Record<string, unknown>>;
  replayCacheScope?: OcxReasoningReplayScopeRef;
}

export class JsonTools {
  private id = "";
  private name = "";
  private helperName: string | undefined;
  private args = "";
  private metadata: OcxProviderOpaqueToolCallMetadata | undefined;
  private argsBytes = 0;
  undeclaredToolMessage: string | undefined;

  constructor(
    private readonly options: JsonToolOptions,
    private readonly budget: TranslatorBudget,
    private readonly ledger: ReturnType<typeof createOutputLedger>,
  ) {}

  get open() {
    return !!this.id;
  }

  start(event: Extract<AdapterEvent, { type: "tool_call_start" }>): Extract<AdapterEvent, { type: "error" }> | undefined {
    const { options } = this;
    const effectiveName = normalizeDeclaredToolName(event.name, options.declaredToolNames, undefined, options.bareCustomToolNames);
    if (isUndeclaredTool(effectiveName, options)) {
      const error = {
        type: "error" as const,
        message: UNDECLARED_TOOL_CALL_MESSAGE,
        ...undeclaredToolError(options.comboAttempt),
      };
      if (!options.comboAttempt) this.undeclaredToolMessage = undeclaredToolCallMessageFor(event.name);
      return error;
    }
    this.id = event.id;
    this.budget.openCall(event.id);
    this.name = effectiveName;
    this.helperName = effectiveName === "exec" && event.name !== effectiveName ? event.name : undefined;
    this.args = "";
    this.argsBytes = 0;
    this.metadata = event.providerMetadata;
  }

  delta(fragment: string) {
    ({ value: this.args, bytes: this.argsBytes } = this.ledger.appendStringDirect(
      this.args, this.argsBytes, fragment, "tool_args", this.id,
    ));
  }

  end(event: Extract<AdapterEvent, { type: "tool_call_end" }>): Extract<AdapterEvent, { type: "error" }> | undefined {
    if (event.incomplete) {
      this.flush("incomplete");
      return;
    }
    if (!toolCallArgumentsUsable(this.args) && this.id) {
      const { freeform, toolSearch } = toolKind(this.name, this.options);
      if (!freeform && !toolSearch) {
        this.flush("incomplete");
        return {
          type: "error",
          message: "upstream stream produced malformed tool call arguments",
          status: 502,
          errorType: "upstream_error",
        };
      }
    }
    this.flush();
  }

  flush(status: "completed" | "incomplete" = "completed") {
    if (!this.id) return;
    const { options, id, name, args, metadata } = this;
    const { realName, ns, freeform, toolSearch } = toolKind(name, options);
    const coercedArgs = coerceIntegerToolArguments(
      args, options.toolParameterSchemas?.get(name), ns === undefined ? realName : undefined,
    );
    void rememberExtraContentForReplay(id, metadata, options.replayCacheScope);
    if (toolSearch) {
      this.ledger.pushOutput({
        type: "tool_search_call", id: `tsc_${uuid()}`,
        call_id: id, execution: "client", arguments: parseArgsObj(coercedArgs), status,
      });
    } else if (freeform) {
      this.ledger.pushOutput({
        type: "custom_tool_call", id: `ctc_${uuid()}`,
        call_id: id, name: realName, ...(ns ? { namespace: ns } : {}),
        input: freeformInput(options.declaredToolNames, args, realName, ns, this.helperName), status,
      });
    } else {
      this.ledger.pushOutput({
        type: "function_call", id: `fc_${uuid()}`,
        call_id: id, name: realName, arguments: coercedArgs || "{}", status,
        ...(ns ? { namespace: ns } : {}),
        ...(rememberAndSerializeExtraContent(id, metadata, options.replayCacheScope).extra ?? {}),
      });
    }
    this.budget.closeCall(id);
    this.id = "";
    this.name = "";
    this.helperName = undefined;
    this.metadata = undefined;
    this.args = "";
    this.argsBytes = 0;
  }
}
