import { create } from "@bufbuild/protobuf";
import { debugProviderDiagnostic } from "../../lib/debug";
import type { CursorForegroundShellOwner } from "./native-foreground-shell";
import {
  DiagnosticsErrorSchema, DiagnosticsResultSchema, McpErrorSchema, McpResultSchema,
  RequestContextResultSchema, RequestContextSchema, RequestContextSuccessSchema,
  type ExecServerMessage, type McpToolDefinition,
} from "./gen/agent_pb";
import {
  deleteExec, grepExec, lsExec, readExec, rejectDeleteExecForApplyPatch, rejectDeleteExecForPolicy,
  rejectGrepExecForPolicy, rejectLsExecForPolicy, rejectReadExecForPolicy, rejectWriteExecForApplyPatch,
  rejectWriteExecForPolicy, writeExec,
} from "./native-exec-fs";
import { fetchExec, rejectFetchExecForPolicy, type CursorNativeNetworkDeps } from "./native-exec-network";
import {
  backgroundShellSpawnExec, rejectBackgroundShellSpawnExecForPolicy, rejectShellExecForPolicy,
  rejectShellStreamExecForPolicy, rejectWriteShellStdinExecForPolicy, shellExec, shellStreamExec, writeShellStdinExec,
} from "./native-exec-shell";
import {
  computerUseExec, listMcpResourcesExec, mcpExec, readMcpResourceExec, recordScreenExec, type CursorNativeToolDeps,
} from "./native-exec-tools";
import { execBytes, execStreamCloseBytes, execThrowBytes } from "./native-exec-common";
import { OCX_RESPONSES_TOOL_PROVIDER } from "./tool-definitions";
import { cursorPlainNativeExecFallback } from "./tool-wording";

export * from "./blob-store";
export { cursorNativeExecRedirectHint } from "./tool-wording";

export type CursorNativeExecDeps = CursorNativeNetworkDeps & CursorNativeToolDeps;

/** Execution context for a Cursor stream: executors plus MCP tool definitions advertised to Cursor. */
export interface CursorNativeExecContext extends CursorNativeExecDeps {
  sessionId?: string;
  foregroundShellOwner?: CursorForegroundShellOwner;
  signal?: AbortSignal;
  mcpToolDefs?: McpToolDefinition[];
  clientToolDefs?: McpToolDefinition[];
  unsafeAllowNativeLocalExec?: boolean;
  rejectNativeFileMutations?: boolean;
  structuredEditAvailable?: boolean;
  nativeExecRedirectHint?: string;
  plainToolWording?: boolean;
}

export function cursorUnsafeNativeLocalExecEnabled(input: Pick<CursorNativeExecContext, "unsafeAllowNativeLocalExec"> = {}): boolean {
  return input.unsafeAllowNativeLocalExec === true;
}

function rejectLocalExecByPolicy(execMsg: ExecServerMessage, deps: CursorNativeExecContext): Uint8Array[] | undefined {
  switch (execMsg.message.case) {
    case "readArgs": return [rejectReadExecForPolicy(execMsg, deps.nativeExecRedirectHint)];
    case "writeArgs": return [rejectWriteExecForPolicy(execMsg, deps.nativeExecRedirectHint, deps.plainToolWording)];
    case "deleteArgs": return [rejectDeleteExecForPolicy(execMsg, deps.nativeExecRedirectHint, deps.plainToolWording)];
    case "lsArgs": return [rejectLsExecForPolicy(execMsg, deps.nativeExecRedirectHint)];
    case "grepArgs": return [rejectGrepExecForPolicy(execMsg, deps.nativeExecRedirectHint)];
    case "shellArgs": return [rejectShellExecForPolicy(execMsg, deps.nativeExecRedirectHint)];
    case "shellStreamArgs": return rejectShellStreamExecForPolicy(execMsg, deps.nativeExecRedirectHint);
    case "backgroundShellSpawnArgs": return [rejectBackgroundShellSpawnExecForPolicy(execMsg, deps.nativeExecRedirectHint)];
    case "writeShellStdinArgs": return [rejectWriteShellStdinExecForPolicy(execMsg, deps.nativeExecRedirectHint)];
    case "fetchArgs": return [rejectFetchExecForPolicy(execMsg, deps.nativeExecRedirectHint)];
    default: return undefined;
  }
}

export async function handleCursorNativeExec(execMsg: ExecServerMessage, deps: CursorNativeExecContext = {}): Promise<Uint8Array[]> {
  const execCase = execMsg.message.case;
  if (deps.plainToolWording && !deps.nativeExecRedirectHint) {
    deps = { ...deps, nativeExecRedirectHint: cursorPlainNativeExecFallback([...(deps.clientToolDefs ?? []), ...(deps.mcpToolDefs ?? [])]) };
  }
  if (execCase === "requestContextArgs") {
    const tools = [...(deps.mcpToolDefs ?? []), ...(deps.clientToolDefs ?? [])];
    return [execBytes(execMsg, "requestContextResult", create(RequestContextResultSchema, {
      result: { case: "success", value: create(RequestContextSuccessSchema, { requestContext: create(RequestContextSchema, { tools }) }) },
    }))];
  }
  if (!cursorUnsafeNativeLocalExecEnabled(deps)) {
    const denied = rejectLocalExecByPolicy(execMsg, deps);
    if (denied) return denied;
  }
  if (execCase === "readArgs") return [readExec(execMsg)];
  if (execCase === "writeArgs") return [deps.rejectNativeFileMutations ? rejectWriteExecForApplyPatch(execMsg, deps.structuredEditAvailable === true, deps.plainToolWording) : writeExec(execMsg)];
  if (execCase === "deleteArgs") return [deps.rejectNativeFileMutations ? rejectDeleteExecForApplyPatch(execMsg, deps.structuredEditAvailable === true, deps.plainToolWording) : deleteExec(execMsg)];
  if (execCase === "lsArgs") return [lsExec(execMsg)];
  if (execCase === "grepArgs") return [grepExec(execMsg)];
  if (execCase === "shellArgs") return [shellExec(execMsg, deps.nativeExecRedirectHint)];
  if (execCase === "shellStreamArgs") return shellStreamExec(execMsg, deps.foregroundShellOwner, deps.signal, deps.nativeExecRedirectHint);
  if (execCase === "backgroundShellSpawnArgs") {
    if (deps.foregroundShellOwner?.isClosed || deps.signal?.aborted) {
      return [rejectBackgroundShellSpawnExecForPolicy(execMsg, "Cursor background shell cancelled.")];
    }
    return [backgroundShellSpawnExec(execMsg, deps.sessionId ?? "")];
  }
  if (execCase === "writeShellStdinArgs") return [writeShellStdinExec(execMsg, deps.sessionId ?? "")];
  if (execCase === "fetchArgs") return [await fetchExec(execMsg, deps)];
  if (execCase === "mcpArgs" && execMsg.message.value.providerIdentifier === OCX_RESPONSES_TOOL_PROVIDER) {
    return [execBytes(execMsg, "mcpResult", create(McpResultSchema, {
      result: {
        case: "error",
        value: create(McpErrorSchema, { error: "Cursor requested a client Responses tool through the native exec channel; bridge suspension is not implemented." }),
      },
    }))];
  }
  if (execCase === "mcpArgs") return [await mcpExec(execMsg, deps)];
  if (execCase === "listMcpResourcesExecArgs") return [await listMcpResourcesExec(execMsg, deps)];
  if (execCase === "readMcpResourceExecArgs") return [await readMcpResourceExec(execMsg, deps)];
  if (execCase === "computerUseArgs") return [await computerUseExec(execMsg, deps)];
  if (execCase === "recordScreenArgs") return [await recordScreenExec(execMsg, deps)];
  if (execCase === "diagnosticsArgs") {
    return [execBytes(execMsg, "diagnosticsResult", create(DiagnosticsResultSchema, {
      result: {
        case: "error",
        value: create(DiagnosticsErrorSchema, {
          path: execMsg.message.value.path,
          error: "Diagnostics are not supported by the opencodex Cursor transport.",
        }),
      },
    }))];
  }
  debugProviderDiagnostic("cursor", "unknown-exec-case", { execCase: execCase ?? "unknown", execId: execMsg.execId });
  return [
    execThrowBytes(execMsg, "Unknown exec message variant; this client does not implement it."),
    execStreamCloseBytes(execMsg),
  ];
}
