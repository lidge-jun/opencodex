import type { ServerWebSocket } from "bun";
import { REQUEST_CONTAINER_RETRY_SECONDS } from "../inbound-body-admission";
import { noteSettledRequestBytes } from "../memory-watchdog";
import { requestContainerBudget, RequestContainerCapacityError } from "../request-container-budget";
import { NativeSteeringError } from "../responses/native-steering";
import { buildWsErrorFrame, sendJsonFrame, type WsData } from "../ws-bridge";

export function admitNativeControlFrame(
  ws: ServerWebSocket<WsData>,
  frame: Record<string, unknown>,
  containers: number,
  rawBytes: number,
): boolean {
  const control = ws.data.nativeControl;
  const create = frame.type === "response.create";
  const preflight = control && (!create || frame.previous_response_id != null);
  const controlOwner = preflight && (!create || control.willContinue(frame)) ? ws.data.nativeControlTurn : undefined;
  const charge = preflight ? requestContainerBudget.tryCharge(containers, controlOwner) : undefined;
  if (charge === null) {
    if (controlOwner && !requestContainerBudget.fitsWithoutOthers(containers, controlOwner)) {
      sendJsonFrame(ws, buildWsErrorFrame(413, {
        type: "invalid_request_error",
        code: "inbound_body_too_large",
        message: "This native response control frame exceeds the shared request limit for its running turn, even with no other requests active. Reduce the frame or cancel the turn; retrying it unchanged will not succeed.",
      }));
      return true;
    }
    const busy = new RequestContainerCapacityError();
    sendJsonFrame(ws, buildWsErrorFrame(503, { type: "server_error", code: busy.code, message: busy.message },
      new Headers({ "Retry-After": String(REQUEST_CONTAINER_RETRY_SECONDS) })));
    return true;
  }
  let accepted = false;
  try {
    if (ws.data.nativeControlDisabled && frame.type !== "response.create") throw new NativeSteeringError("native_control_unavailable_on_link", "Native response control is unavailable on a Remote Link WebSocket.");
    if (frame.type === "response.inject") {
      if (!ws.data.nativeControl?.inject) throw new NativeSteeringError("injection_not_supported", "Native injection is disabled or unavailable on this route.");
      ws.data.nativeControl.inject(frame);
      accepted = true;
      ws.data.responsesActivity?.acceptResults(frame.input);
      return true;
    }
    if (frame.type === "response.steer") {
      if (!ws.data.nativeControl) throw new NativeSteeringError("steering_not_supported", ws.data.nativeSteeringUnavailable ?? "Native steering transport is unavailable; the route may be unsupported or using HTTP fallback.");
      ws.data.nativeControl.steer(frame);
      accepted = true;
      return true;
    }
    if (ws.data.nativeControl?.continue(frame)) {
      accepted = true;
      ws.data.responsesActivity?.acceptResults(frame.input);
      return true;
    }
  } catch (error) {
    sendJsonFrame(ws, buildWsErrorFrame(400, {
      type: "invalid_request_error",
      code: error instanceof NativeSteeringError ? error.code : "native_steering_error",
      message: error instanceof NativeSteeringError ? error.message : "Native steering transport failed; delivery may be unknown. Do not automatically replay input.",
    }));
    return true;
  } finally {
    if (accepted) noteSettledRequestBytes(rawBytes);
    if (charge && accepted && ws.data.nativeControlTurn) ws.data.nativeControlTurn.attach(charge);
    else charge?.release();
  }
  return false;
}
