/**
 * Account rules for one client request to an ACP adapter.
 *
 * A turn may move to another account after a 429 or quota refusal only while the client has received
 * nothing for the current request. Otherwise the reply would be stitched together from two sessions.
 * While tool calls wait for their results, the account cannot change at all.
 */
import { featureDisabled } from "../../features/kill-switches";
import type { AdapterEvent } from "../../types";

/** The adapter asked for an account change that the rules forbid. */
export class AcpAccountSwitchError extends Error {}

export type AcpSwitchDecision =
  | { allowed: true }
  | { allowed: false; reason: "output_emitted" | "awaiting_tool_result" | "no_attempt" | "pool_disabled" };

export interface AcpAccountSwitchGuard {
  /** Start an attempt and get its emitter. Events of an earlier attempt are dropped from then on. */
  begin(account: string): (event: AdapterEvent) => void;
  /** Ask to retry on another account after a 429 or quota refusal. Approval ends the attempt and covers one begin(). */
  authorizeSwitch(failure: "rate_limited"): AcpSwitchDecision;
  /** Hold the current account while its tool calls wait. Returns that account. */
  lock(): string;
  /** Tie this request to the account of the parked turn it answers. */
  pin(account: string): void;
  /** The results reached the parked turn. Its account stays current, and a refusal may be authorized again. */
  delivered(): void;
  /** The parked turn is over. A request without an attempt may choose any account. */
  unpin(): void;
}

/** Account whose output a client request has already received. */
const outputAccount = new WeakMap<object, string>();

const isOutput = (event: AdapterEvent): boolean =>
  event.type !== "heartbeat" || event.replayUnsafe === true || event.preflightReady === true;

export function createAcpAccountSwitchGuard(options: {
  emit: (event: AdapterEvent) => void;
  /**
   * An object that lives as long as the client request, such as its send budget. Guards that share it
   * hold the request on the account that produced output, for requests that run the adapter more than once.
   */
  request?: object;
}): AcpAccountSwitchGuard {
  const requestKey = options.request ?? {};
  const poolDisabled = featureDisabled("acp-pool");
  let account: string | undefined;
  let attempt = 0;
  let running = false;
  let locked = false;
  let approved = false;

  return {
    begin(next) {
      if (locked && next !== account) {
        throw new AcpAccountSwitchError("The account is locked while tool results are pending.");
      }
      if (running && !approved) {
        throw new AcpAccountSwitchError("Another attempt needs an authorized account switch.");
      }
      if (outputAccount.has(requestKey) && outputAccount.get(requestKey) !== next) {
        throw new AcpAccountSwitchError("The client already received output from another account.");
      }
      account = next;
      running = true;
      approved = false;
      const mine = ++attempt;
      return event => {
        if (mine !== attempt) return;
        if (isOutput(event)) outputAccount.set(requestKey, next);
        options.emit(event);
      };
    },
    authorizeSwitch() {
      if (poolDisabled) return { allowed: false, reason: "pool_disabled" };
      if (locked) return { allowed: false, reason: "awaiting_tool_result" };
      if (!running || approved) return { allowed: false, reason: "no_attempt" };
      if (outputAccount.has(requestKey)) return { allowed: false, reason: "output_emitted" };
      attempt++;
      approved = true;
      return { allowed: true };
    },
    lock() {
      // After an approved switch the attempt is over, and the client never saw its calls.
      if (account === undefined || !running || approved) throw new AcpAccountSwitchError("No attempt is running.");
      locked = true;
      return account;
    },
    pin(next) {
      if (running && account !== next) {
        throw new AcpAccountSwitchError("The attempt already runs on another account.");
      }
      account = next;
      locked = true;
    },
    delivered() {
      if (!running) throw new AcpAccountSwitchError("Begin the attempt before delivering tool results.");
      locked = false;
    },
    unpin() {
      locked = false;
      if (!running) account = undefined;
    },
  };
}
