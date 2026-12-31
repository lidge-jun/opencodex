import {
  MAX_ACP_LINE_BYTES,
  MAX_ACP_PROMPT_BYTES,
  initializeFrame,
  sessionNewFrame,
  sessionPromptFrame,
  setConfigOptionFrame,
  type agyDisabledTools,
  type JsonRpcId,
} from "../adapters/agy-acp/acp";
import {
  currentSelection,
  effortLabels,
  findSelector,
  matchValue,
  parseConfigOptions,
  type AcpConfigOption,
} from "../adapters/agy-acp/options";
import { buildDelegationPrompt } from "./prompt";
import { isAgyOrchestratorModel } from "./orchestrator-model";
import type { AgyDelegationExecutionMode, AgyDelegationTaskRequest } from "./types";

type Pending = "initialize" | "session/new" | "set_mode" | "set_model" | "set_thought" | "prompt";

function findModeSelector(state: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  const select = state.filter(option => option.type === "select");
  const byCategory = select.filter(option => option.category === "mode");
  if (byCategory.length === 1) return byCategory[0];
  if (byCategory.length > 1) return undefined;
  const byId = select.filter(option => option.id === "mode");
  return byId.length === 1 ? byId[0] : undefined;
}

export function createAcpNegotiation(params: {
  request: AgyDelegationTaskRequest;
  effectiveMode: AgyDelegationExecutionMode;
  workspacePath: string;
  workspaceName: string;
  cliVersion: NonNullable<Parameters<typeof agyDisabledTools>[0]>;
  progress: (phase: string) => void;
  send: (frame: Record<string, unknown>) => void;
  finish: (kind: "failed" | "invalid_request", code: string, message: string) => void;
  isSettled: () => boolean;
}) {
  const { request, effectiveMode, workspacePath, workspaceName, cliVersion, progress, send, finish } = params;
  const outstanding = new Map<JsonRpcId, Pending>();
  let nextId = 1;
  let sessionId: string | undefined;
  let state: AcpConfigOption[] = [];
  let selectedModel: string | undefined;
  let requestedModelValue: string | undefined;
  let prompting = false;

  const sendRequest = (kind: Pending, build: (id: JsonRpcId) => Record<string, unknown>): void => {
    const id = nextId++;
    outstanding.set(id, kind);
    send(build(id));
  };

  const select = (kind: "set_mode" | "set_model" | "set_thought", selector: AcpConfigOption, value: string): void => {
    sendRequest(kind, id => setConfigOptionFrame(id, sessionId!, selector.id, value));
  };

  const sendPrompt = (): void => {
    if (params.isSettled() || !sessionId) return;
    const modeSelector = findModeSelector(state);
    if (!modeSelector && effectiveMode !== "default") {
      return finish("failed", "agy_mode_unconfirmed", "Antigravity CLI dropped the authorized execution mode selector before prompting.");
    }
    if (modeSelector) {
      const matched = matchValue(modeSelector.values, [effectiveMode]);
      if (!matched.ok || currentSelection(modeSelector)?.value !== matched.value.value) {
        return finish("failed", "agy_mode_unconfirmed", effectiveMode === "default"
          ? "Antigravity CLI changed from default execution mode before prompting."
          : "Antigravity CLI changed the authorized execution mode before prompting.");
      }
    }
    const modelSelector = findSelector(state, "model");
    selectedModel = modelSelector.ok ? currentSelection(modelSelector.selector)?.value : undefined;
    if (request.model && (!requestedModelValue || selectedModel !== requestedModelValue)) {
      finish("failed", "agy_model_unconfirmed", "Antigravity CLI changed or dropped the requested model before prompting.");
      return;
    }
    const prompt = buildDelegationPrompt(request, workspaceName);
    if (Buffer.byteLength(prompt, "utf8") > MAX_ACP_PROMPT_BYTES) {
      finish("invalid_request", "agy_prompt_too_large", "The delegated task prompt exceeds the ACP prompt byte limit.");
      return;
    }
    const frame = sessionPromptFrame(nextId, sessionId, prompt);
    const line = `${JSON.stringify(frame)}\n`;
    if (Buffer.byteLength(line, "utf8") > MAX_ACP_LINE_BYTES) {
      finish("invalid_request", "agy_prompt_too_large", "The delegated task prompt exceeds the ACP frame limit.");
      return;
    }
    prompting = true;
    progress("running");
    sendRequest("prompt", id => sessionPromptFrame(id, sessionId!, prompt));
  };

  const afterModelSelected = (): void => {
    if (request.reasoningEffort && !isAgyOrchestratorModel(selectedModel ?? request.model)) {
      const labels = effortLabels(request.reasoningEffort);
      const found = findSelector(state, "thought_level");
      const match = found.ok && labels ? matchValue(found.selector.values, labels) : undefined;
      if (!found.ok || !match?.ok) {
        return finish("invalid_request", "agy_effort_not_offered", "The requested reasoningEffort is not offered by this Antigravity CLI.");
      }
      if (currentSelection(found.selector)?.value !== match.value.value) {
        return select("set_thought", found.selector, match.value.value);
      }
    }
    sendPrompt();
  };

  const afterModeSelected = (): void => {
    const modelSelector = findSelector(state, "model");
    if (modelSelector.ok) {
      selectedModel = currentSelection(modelSelector.selector)?.value;
    }
    if (request.model) {
      if (!modelSelector.ok) {
        finish("invalid_request", "agy_model_not_offered", "The Antigravity CLI did not expose a model selector.");
        return;
      }
      const matched = matchValue(modelSelector.selector.values, [request.model]);
      if (!matched.ok) {
        finish("invalid_request", "agy_model_not_offered", "The requested model is not offered by this Antigravity CLI.");
        return;
      }
      requestedModelValue = matched.value.value;
      if (currentSelection(modelSelector.selector)?.value !== matched.value.value) {
        return select("set_model", modelSelector.selector, requestedModelValue);
      }
    }
    afterModelSelected();
  };

  const openSession = (r: Record<string, unknown>): void => {
    if (typeof r.sessionId !== "string" || !r.sessionId) {
      return finish("failed", "agy_acp_protocol", "Antigravity CLI did not return a session identifier.");
    }
    sessionId = r.sessionId;
    state = parseConfigOptions(r.configOptions) ?? [];
    const modeSelector = findModeSelector(state);
    if (!modeSelector && effectiveMode !== "default") {
      return finish("invalid_request", "agy_mode_not_offered", "The Antigravity CLI did not expose a mode selector.");
    }
    if (modeSelector) {
      const matched = matchValue(modeSelector.values, [effectiveMode]);
      if (!matched.ok && effectiveMode !== "default") {
        return finish("invalid_request", "agy_mode_not_offered", `The requested mode "${effectiveMode}" is not offered by this Antigravity CLI.`);
      }
      if (matched.ok && currentSelection(modeSelector)?.value !== matched.value.value) {
        return select("set_mode", modeSelector, matched.value.value);
      }
    }
    afterModeSelected();
  };

  const acceptReply = (kind: Exclude<Pending, "prompt">, r: Record<string, unknown>): void => {
    if (kind === "initialize") {
      if (r.protocolVersion !== 1) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI returned an unsupported ACP protocol version.");
        return;
      }
      progress("initializing");
      sendRequest("session/new", id => sessionNewFrame(id, workspacePath, undefined, [], "session", cliVersion));
      return;
    }
    if (kind === "session/new") return openSession(r);

    const parsedState = parseConfigOptions(r.configOptions);
    if (!parsedState) {
      const option = kind === "set_mode" ? "mode" : kind === "set_model" ? "model" : "reasoning effort";
      return finish("failed", "agy_acp_protocol", `Antigravity CLI returned invalid config options after setting ${option}.`);
    }
    state = parsedState;
    if (kind === "set_mode") {
      const modeSelector = findModeSelector(state);
      const matched = modeSelector ? matchValue(modeSelector.values, [effectiveMode]) : { ok: false as const };
      if (!modeSelector || !matched.ok || currentSelection(modeSelector)?.value !== matched.value.value) {
        finish("failed", "agy_mode_unconfirmed", "Antigravity CLI did not confirm the requested execution mode.");
        return;
      }
      afterModeSelected();
      return;
    }
    if (kind === "set_model") {
      const modelSelector = findSelector(state, "model");
      if (modelSelector.ok) {
        selectedModel = currentSelection(modelSelector.selector)?.value;
      }
      if (request.model) {
        const matched = modelSelector.ok ? matchValue(modelSelector.selector.values, [request.model]) : { ok: false as const };
        if (!matched.ok || selectedModel !== matched.value.value) {
          finish("failed", "agy_model_unconfirmed", "Antigravity CLI did not confirm the requested model.");
          return;
        }
      }
      afterModelSelected();
      return;
    }
    if (request.reasoningEffort) {
      const labels = effortLabels(request.reasoningEffort);
      const found = findSelector(state, "thought_level");
      const matched = found.ok && labels ? matchValue(found.selector.values, labels) : { ok: false as const };
      if (!found.ok || !matched.ok || currentSelection(found.selector)?.value !== matched.value.value) {
        finish("failed", "agy_effort_unconfirmed", "Antigravity CLI did not confirm the requested reasoning effort.");
        return;
      }
    }
    sendPrompt();
  };

  return {
    get sessionId() { return sessionId; },
    get prompting() { return prompting; },
    get selectedModel() { return selectedModel; },
    initialize(clientVersion: string) {
      sendRequest("initialize", id => initializeFrame(id, clientVersion));
    },
    takePending(id: JsonRpcId) {
      const kind = outstanding.get(id);
      if (kind) outstanding.delete(id);
      return kind;
    },
    updateOptions(options: unknown) {
      state = parseConfigOptions(options) ?? state;
    },
    acceptReply,
  };
}
