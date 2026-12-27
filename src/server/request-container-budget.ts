import type { AdmissionLease } from "../lib/admission";
import { countJsonContainers, MAX_JSON_BODY_CONTAINERS } from "../lib/json-container-count";

/** Objects and arrays that all charged requests in progress may hold together. */
export const MAX_ACTIVE_REQUEST_CONTAINERS = 4_000_000;
/** A request up to this size is not charged. Ordinary sessions stay well below it. */
export const UNCHARGED_REQUEST_CONTAINERS = 20_000;

export class RequestContainerCapacityError extends Error {
  readonly code = "server_busy";

  constructor() {
    super("OpenCodex is busy with other large requests. Retry after one of them completes.");
    this.name = "RequestContainerCapacityError";
  }
}

export interface RequestContainerMetrics { charged: number; peak: number; refused: number }

export function createRequestContainerBudget(capacity: number = MAX_ACTIVE_REQUEST_CONTAINERS) {
  const state: RequestContainerMetrics = { charged: 0, peak: 0, refused: 0 };
  /** Containers currently charged to one owner, such as a running turn's lease. */
  const ownerCharges = new WeakMap<object, number>();
  return {
    /**
     * Null when it does not fit. A new request that is alone always fits, but a running turn's
     * own earlier charges still count against its next frame; `fitsWithoutOthers` tells the two
     * refusals apart.
     */
    tryCharge(containers: number, owner?: object): AdmissionLease | null {
      if (containers <= UNCHARGED_REQUEST_CONTAINERS) return { release() {} };
      if (state.charged > 0 && state.charged + containers > capacity) {
        state.refused += 1;
        return null;
      }
      state.charged += containers;
      state.peak = Math.max(state.peak, state.charged);
      if (owner) ownerCharges.set(owner, (ownerCharges.get(owner) ?? 0) + containers);
      let held = true;
      return {
        release() {
          if (!held) return;
          held = false;
          state.charged -= containers;
          if (!owner) return;
          const remaining = (ownerCharges.get(owner) ?? 0) - containers;
          if (remaining > 0) ownerCharges.set(owner, remaining);
          else ownerCharges.delete(owner);
        },
      };
    },
    /**
     * True when a frame of `containers` fits once every charge not owned by `owner` releases.
     * A frame that is alone always fits, so an owner holding no charge can always wait.
     */
    fitsWithoutOthers(containers: number, owner?: object): boolean {
      if (containers <= UNCHARGED_REQUEST_CONTAINERS) return true;
      const own = owner ? ownerCharges.get(owner) ?? 0 : 0;
      return own === 0 || own + containers <= capacity;
    },
    metrics: (): Readonly<RequestContainerMetrics> => ({ ...state }),
  };
}

export const requestContainerBudget = createRequestContainerBudget();

/**
 * The turn that owns each admitted client request. A request the proxy builds for a retry, a combo
 * target or a translation is another Request without an owner, so it is never charged again.
 */
const owners = new WeakMap<Request, { attach(lease: AdmissionLease): void }>();

export function bindRequestContainerOwner(req: Request, turn: { attach(lease: AdmissionLease): void }): void {
  owners.set(req, turn);
}

/** The size in bytes from which a body has to be counted. Shorter text cannot hold that many containers. */
export function countRequestContainersFrom(req: Request, limit: number): number {
  return owners.has(req) ? Math.min(limit, UNCHARGED_REQUEST_CONTAINERS) : limit;
}

/** Charge a counted body to its turn, once, before it is parsed. The charge ends with the turn. */
export function chargeRequestContainers(req: Request, containers: number, budget = requestContainerBudget): void {
  const turn = owners.get(req);
  if (!turn) return;
  const charge = budget.tryCharge(containers);
  if (!charge) throw new RequestContainerCapacityError();
  owners.delete(req);
  turn.attach(charge);
}

/** Charge JSON text that is only a part of the request, such as a multipart field. */
export function chargeRequestContainersOf(req: Request, text: string): void {
  chargeRequestContainers(req, countJsonContainers(text, UNCHARGED_REQUEST_CONTAINERS) ?? MAX_JSON_BODY_CONTAINERS);
}

/** A reader's caller answers its own errors, but this one belongs to the admitted turn around it. */
export function rethrowRequestContainerCapacity(error: unknown): void {
  if (error instanceof RequestContainerCapacityError) throw error;
}
