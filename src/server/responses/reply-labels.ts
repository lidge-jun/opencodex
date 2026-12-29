import { CODEX_EXCLUDE_STREAM_FIELDS_HEADER } from "../../codex/forward-transport-headers";
import { clientFacingModelText } from "../../lib/error-destination";
import type { OcxConfig } from "../../types";
import type { DataPlaneAdmission } from "../auth-cors";
import { addRequestLog, type RequestLogContext, type RequestLogEntry } from "../request-log";
import { finalReplyLabel, fixedSelection } from "./reply-label-evidence";
import { replyIdentity } from "./reply-label-history";
import { decorateReply } from "./reply-label-output";

type ReplyLabelHooks = {
  onRequestBodyParsed?: (body: unknown) => void;
  record?: (row: RequestLogEntry) => void;
  decorate(response: Response): Response;
};
const inactive: ReplyLabelHooks = { decorate: response => response };

/** Called only for the top-level authenticated HTTP Responses ingress, after its log surface is known. */
export function captureReplyLabel(
  request: Request, requestId: string, config: OcxConfig, admission: DataPlaneAdmission, route: RequestLogContext,
): ReplyLabelHooks {
  if (!config.routedReplyLabels?.enabled || admission.kind !== "loopback" || route.surface) return inactive;
  let identity: ReturnType<typeof replyIdentity>;
  let inspected = false;
  let entry: RequestLogEntry | undefined;
  return {
    onRequestBodyParsed(body: unknown) {
      // A fallback or combo may invoke the hook again with a concrete target.
      if (inspected) return;
      inspected = true;
      identity = replyIdentity(request.headers, body);
    },
    record(row: RequestLogEntry) {
      entry = row;
      addRequestLog(row);
    },
    decorate(response: Response) {
      const owner = identity;
      // A fixed selection must not wait for closing frames that cannot change.
      if (!owner || request.signal.aborted || fixedSelection(route, owner.selector)) return response;
      const header = response.headers.get("openai-model");
      return decorateReply(response, () => {
        const settings = config.routedReplyLabels;
        if (!entry || request.signal.aborted || !settings?.enabled) return;
        return finalReplyLabel(entry, requestId, request.headers, owner.selector, header, settings.locale);
      }, request.headers.get(CODEX_EXCLUDE_STREAM_FIELDS_HEADER), [owner.selector, clientFacingModelText(undefined)]);
    },
  };
}
