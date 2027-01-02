import { clientWriteRefusal } from "../features/kill-switches";
import { handleClientApply, handleClientPrepare } from "./client-operations";
import { handleCodexAppRestart, handleCodexSettingsApply, handleRoutingRestore } from "./codex-operations";
import {
  FILE_EDITOR_OPERATIONS,
  FILE_EDITOR_PROTOCOL_VERSION,
  errorResponse,
  okResponse,
  type FileEditorRequest,
  type FileEditorResponse,
} from "./file-editor-protocol";

export async function dispatchFileEditorRequest(request: FileEditorRequest, signal: AbortSignal): Promise<FileEditorResponse> {
  if (signal.aborted) return errorResponse(request.id, "CANCELLED", "worker is shutting down", true);
  try {
    switch (request.op) {
      case "worker.ping":
        return okResponse(request.id, {
          protocolVersion: FILE_EDITOR_PROTOCOL_VERSION,
          operations: [...FILE_EDITOR_OPERATIONS],
          pid: process.pid,
          engine: "ts",
          writesDisabled: clientWriteRefusal() !== null,
        });
      case "client.prepare":
        return handleClientPrepare(request.id, request.params);
      case "client.apply":
        return await handleClientApply(request.id, request.params);
      case "routing.restore":
        return await handleRoutingRestore(request.id, request.params);
      case "codex-app.restart":
        return await handleCodexAppRestart(request.id, request.params);
      case "codex-settings.apply":
        return await handleCodexSettingsApply(request.id, request.params);
    }
  } catch (error) {
    return errorResponse(request.id, "INTERNAL_ERROR", error instanceof Error ? error.message : String(error), false);
  }
}
