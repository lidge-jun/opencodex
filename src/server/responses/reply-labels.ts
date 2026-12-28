import { CODEX_EXCLUDE_STREAM_FIELDS_HEADER } from "../../codex/forward-transport-headers";
import { clientFacingModelText } from "../../lib/error-destination";
import type { OcxConfig } from "../../types";
import { addRequestLog, type RequestLogContext, type RequestLogEntry } from "../request-log";
import { finalReplyLabel, fixedSelection } from "./reply-label-evidence";
import { replyIdentity } from "./reply-label-history";
import { decorateReply } from "./reply-label-output";

/** Called only for the top-level authenticated HTTP Responses ingress. */
export function captureReplyLabel(request: Request, requestId: string, config: OcxConfig) {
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
    decorate(response: Response, route: RequestLogContext) {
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
