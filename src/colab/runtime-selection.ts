import { ColabRequestError } from "./errors";
import { colabRegistrations, type ColabHardware, type ColabRuntimeSpec } from "./google-api";
import type { LedgerRow } from "./ledger";

export const MINUTE_MS = 60_000;
export interface RuntimeView {
  id: string;
  variant: "CPU" | "GPU" | "TPU";
  accelerator: string | null;
  highMemory: boolean;
  state: "starting" | "ready" | "stopping" | "unknown";
  createdAt: string;
  idleMinutes: number;
  idleReleaseAt: string | null;
  runningJobs: number;
  sessions: string[];
}

export interface ColabSession {
  tail: Promise<void>;
  waiting: number;
  stuck?: boolean;
}

export interface OwnRuntime {
  readonly id: string;
  readonly account: string;
  readonly registrationId: string;
  readonly hardware: ColabHardware;
  readonly createdAt: number;
  idleMinutes: number;
  confirmed: boolean;
  state: "starting" | "ready" | "stopping";
  ready: Promise<void>;
  readonly sessions: Map<string, ColabSession>;
  readonly jobs: Map<string, "run" | "start">;
  readonly clients: Map<string | null, ClientUse>;
  transfers: number;
  lastUsedAt: number;
  releaseWish?: ReleaseWish;
  readonly gone: AbortController;
  releasing?: Promise<boolean>;
}

export type ReleaseWish = "always" | { whileOnlyUsedBy: string };

export interface ClientUse {
  prepared: number;
  ran: number;
}

export interface RuntimeSeeker {
  client: string;
  session: string;
  alone: boolean;
}

export interface HardwareWish {
  accelerator?: string;
  highMemory?: boolean;
}

const codeJobs = (runtime: OwnRuntime): number => [...runtime.jobs.values()].filter(kind => kind === "run").length;

const hardwareName = (hardware: ColabHardware): string => hardware.accelerator ?? hardware.variant;

export function fits(hardware: ColabHardware, { accelerator, highMemory }: HardwareWish): boolean {
  return (accelerator === undefined || hardwareName(hardware).toLowerCase() === accelerator.toLowerCase())
    && (highMemory !== true || hardware.highMemory);
}

function hardwareList(specs: ColabRuntimeSpec[]): string {
  return [...new Set(specs.map(spec => `${hardwareName(spec)}${spec.highMemory ? " with high memory" : ""}`))].join(", ") || "none";
}

export function chooseHardware(specs: ColabRuntimeSpec[], wish: HardwareWish): ColabHardware {
  const accelerator = wish.accelerator ?? "CPU";
  const eligible = specs.filter(spec => spec.eligible);
  const named = specs.filter(spec => fits(spec, { accelerator }));
  if (named.length === 0) throw new ColabRequestError("invalid_body", `Google Colab has no such hardware. This account can use: ${hardwareList(eligible)}.`);
  const matching = named.filter(spec => spec.highMemory === (wish.highMemory === true));
  const chosen = matching.length > 0 ? matching : wish.highMemory === true ? [] : named;
  if (chosen.length === 0) throw new ColabRequestError("invalid_body", `This hardware has no high-memory runtime. This account can use: ${hardwareList(eligible)}.`);
  const usable = chosen.find(spec => spec.eligible);
  if (!usable) throw new ColabRequestError("not_eligible", `This account's Colab plan does not include this hardware. It can use: ${hardwareList(eligible)}.`);
  return { variant: usable.variant, accelerator: usable.accelerator, highMemory: usable.highMemory };
}

export function runtimeView(runtime: Pick<LedgerRow, "id" | "hardware" | "createdAt" | "idleMinutes">, own?: OwnRuntime): RuntimeView {
  const { id, hardware, createdAt } = runtime;
  const idle = own?.state === "ready" && own.jobs.size === 0 && own.transfers === 0;
  return {
    id,
    variant: hardware.variant,
    accelerator: hardware.accelerator,
    highMemory: hardware.highMemory,
    state: own?.state ?? "unknown",
    createdAt: new Date(createdAt).toISOString(),
    idleMinutes: own?.idleMinutes ?? runtime.idleMinutes,
    idleReleaseAt: idle ? new Date(own.lastUsedAt + own.idleMinutes * MINUTE_MS).toISOString() : null,
    runningJobs: own ? codeJobs(own) : 0,
    sessions: own ? [...own.sessions.keys()] : [],
  };
}

export function pickRuntime(
  runtimes: ReadonlyMap<string, OwnRuntime>,
  stopping: ReadonlySet<string>,
  wish: HardwareWish,
  { client, session, alone }: RuntimeSeeker,
  usedOnlyBy: (runtime: OwnRuntime, client: string | null) => boolean,
): OwnRuntime | undefined {
  const { account, saved } = colabRegistrations();
  const own = [...runtimes.values()].filter(runtime => saved.get(runtime.account) === runtime.registrationId);
  const lastRun = Math.max(0, ...own.map(runtime => runtime.clients.get(client)?.ran ?? 0));
  const rank = (runtime: OwnRuntime): number[] => {
    const { prepared = 0, ran = 0 } = runtime.clients.get(client) ?? {};
    return [prepared > lastRun ? prepared : 0, Number(runtime.sessions.has(session)), ran, Number(runtime.state === "ready"), runtime.lastUsedAt];
  };
  return own
    .filter(runtime => runtime.state !== "stopping" && !stopping.has(runtime.id) && runtime.account === account && codeJobs(runtime) === 0 && !runtime.releaseWish && fits(runtime.hardware, wish)
      && ![...runtime.sessions.values()].some(({ stuck }) => stuck)
      && (!alone || usedOnlyBy(runtime, client)))
    .map(runtime => ({ runtime, rank: rank(runtime) }))
    .sort((a, b) => b.rank.map((value, index) => value - a.rank[index]!).find(difference => difference !== 0) ?? 0)[0]?.runtime;
}
