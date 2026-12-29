import type { AdmissionLease } from "../lib/admission";
import {
  tryAcquireNativeMainProfileClaim as tryAcquireLifecycleNativeMainProfileClaim,
  tryClaimNativeMainProfileForTurn as tryClaimLifecycleNativeMainProfileForTurn,
} from "../server/lifecycle";
import {
  MAIN_CODEX_ACCOUNT_ID,
  MainAccountTokenRefreshError,
  MainAuthJsonChangedDuringRefreshError,
} from "./main-account";
import { isNativeMainTrafficBlocked } from "./native-profile-startup";
import { NativeProfileError } from "./native-profile-types";

export interface NativeMainTurnClaimDeps {
  /** Test seams for the synchronous precheck/claim/postcheck transition. */
  isTrafficBlocked?: typeof isNativeMainTrafficBlocked;
  claimTurn?: typeof tryClaimLifecycleNativeMainProfileForTurn;
}

export function tryClaimNativeMainProfileForTurn(
  lease?: AdmissionLease,
  deps: NativeMainTurnClaimDeps = {},
): boolean {
  const isBlocked = deps.isTrafficBlocked ?? isNativeMainTrafficBlocked;
  const claimTurn = deps.claimTurn ?? tryClaimLifecycleNativeMainProfileForTurn;
  if (isBlocked()) return false;
  if (!claimTurn(lease)) return false;
  if (!isBlocked()) return true;

  // Recovery became visible between the precheck and lifecycle claim. This
  // request must not read auth.json. Keep the caller-owned turn claimed until
  // normal request cleanup: optional routed work may continue, and releasing
  // the whole turn here would let shutdown/profile switching overlap it.
  return false;
}

/** Acquire standalone ownership only when both native-main gates admit work. */
export function tryAcquireNativeMainProfileClaim(): AdmissionLease | null {
  if (isNativeMainTrafficBlocked()) return null;
  const claim = tryAcquireLifecycleNativeMainProfileClaim();
  if (!claim) return null;
  if (!isNativeMainTrafficBlocked()) return claim;
  claim.release();
  return null;
}

export interface NativeMainCredentialAdmissionDeps {
  /** Test seam for the synchronous admission precheck. */
  readonly acquireNativeMain?: () => AdmissionLease | null;
}

const NO_EXCLUDED_ACCOUNT_IDS: ReadonlySet<string> = new Set();
const NATIVE_MAIN_EXCLUDED_ACCOUNT_IDS: ReadonlySet<string> = new Set([MAIN_CODEX_ACCOUNT_ID]);
const RELEASE_NOTHING = () => {};

export async function withNativeMainCredentialAdmission<T>(
  operation: (
    excludeAccountIds: ReadonlySet<string>,
    releaseMainLease?: () => void,
  ) => Promise<T>,
  deps: NativeMainCredentialAdmissionDeps = {},
): Promise<T> {
  const lease = (deps.acquireNativeMain ?? tryAcquireNativeMainProfileClaim)();
  if (!lease) return operation(NATIVE_MAIN_EXCLUDED_ACCOUNT_IDS, RELEASE_NOTHING);
  let released = false;
  const releaseMainLease = () => {
    if (released) return;
    released = true;
    lease.release();
  };
  try {
    return await operation(NO_EXCLUDED_ACCOUNT_IDS, releaseMainLease);
  } catch (error) {
    // The Pool-only retry never reads the native-main credential; release first
    // so a profile drain is not kept waiting behind Pool network work.
    releaseMainLease();
    if (!isNativeMainCredentialUnavailableError(error)) throw error;
    return await operation(NATIVE_MAIN_EXCLUDED_ACCOUNT_IDS, RELEASE_NOTHING);
  } finally {
    releaseMainLease();
  }
}

export function isNativeMainCredentialUnavailableError(error: unknown): boolean {
  if (error instanceof NativeProfileError) {
    return error.code === "NATIVE_MAIN_CLAIM_BUSY"
      || error.code === "NATIVE_MAIN_CLAIM_UNAVAILABLE";
  }
  return error instanceof MainAuthJsonChangedDuringRefreshError
    || error instanceof MainAccountTokenRefreshError;
}
