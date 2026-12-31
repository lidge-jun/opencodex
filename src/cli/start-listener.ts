import { currentServingCommand } from "../config/serving-runtimes";
import { admitUpdateRestartChild } from "./update-restart-child";
import { clientStartupRefusalMessage, inspectClientRotationRecoveryGate } from "../client/state";
import { loadConfig } from "../config";
import { SpendLedgerOwnerError } from "../lib/spend-ledger-owner";
import { HomeLeaseError } from "../runtime/home-lease";
import { saveSelectedPort } from "./start-config-write";
import { AuxiliaryListenerBindError, findAvailablePort, isAddrInUse, PortUnavailableError, shouldPersistSelectedPort, waitForPortAvailable } from "../server/ports";
import { createReadinessGate } from "../server/readiness";
import { StartOwnershipRollbackUncertainError } from "./start-ownership-publication";
import { startConnectedClientWithOwnershipFence } from "./client-start-fence";
import { createLocalAttestationSecret } from "../lib/local-management-attestation";

export class StartCommandExit extends Error {
  constructor(readonly exitCode: number) {
    super(`start command exited with code ${exitCode}`);
    this.name = "StartCommandExit";
  }
}

async function prepareListener(config: ReturnType<typeof loadConfig>, preferred: number, hardPin: boolean) {
  const reservedLoopbackPort = config.unauthenticatedLoopbackListener?.enabled
    ? config.unauthenticatedLoopbackListener.port
    : undefined;
  if (reservedLoopbackPort !== undefined && preferred === reservedLoopbackPort) {
    throw new Error(
      `Port ${preferred} is reserved for unauthenticatedLoopbackListener; choose a different proxy port.`,
    );
  }
  await (await import("./auxiliary-listener-preflight")).assertAuxiliaryListenerPortsAvailable(config);
  if (hardPin && preferred > 0) {
    const { reclaimListenPort } = await import("../server/port-reclaim");
    await reclaimListenPort(preferred, config.hostname ?? "127.0.0.1", {
      timeoutMs: 60_000,
      intervalMs: 100,
      scanIntervalMs: 500,
      killOcxHolders: false,
      dropTcpRows: true,
    });
  }
  return reservedLoopbackPort;
}

export function reportBusyPort(preferred: number) {
  console.error(`❌ Port ${preferred} is busy and its holder did not identify as opencodex.`);
  console.error("   Starting on another port would leave Codex pointed at a proxy you did not ask for.");
  console.error("   Stop whatever holds that port, or start on a free one with 'ocx start --port <port>'.");
}

export type BoundStart = Awaited<ReturnType<typeof startListener>>;

export async function startListener(initialPort: number, requestedPort: number | undefined, siblingStart: boolean,
  updateRestartChild: ReturnType<typeof admitUpdateRestartChild>,
  listen: (serverModule: typeof import("../server"), port: number, options: { localAttestationSecret: string; readinessGate: ReturnType<typeof createReadinessGate> }) => ReturnType<typeof import("../server").startServer>,
  retry: () => Promise<number>) {
  let port = initialPort;
  const serverModule = await import("../server");
  const readinessGate = createReadinessGate();
  const localAttestationSecret = createLocalAttestationSecret();
  const config = loadConfig();
  await (await import("../plugins/loader")).loadAndReportOcxPlugins();
  let server: ReturnType<typeof serverModule.startServer>;
  for (let attempt = 0; ; attempt++) {
    try {
      if (updateRestartChild && siblingStart) throw new Error("update_restart_sibling_refused");
      updateRestartChild?.check(port, loadConfig().hostname ?? "");
      server = listen(serverModule, port, { localAttestationSecret, readinessGate });
      if (updateRestartChild) {
        try { updateRestartChild.check(port, server.hostname); }
        catch (error) {
          try { await server.stop(true); }
          catch (rollback) { throw new StartOwnershipRollbackUncertainError([error, rollback]); }
          throw error;
        }
      }
      break;
    } catch (err) {
      try { await serverModule.waitForFailedStartRollback(err); }
      catch (rollbackError) {
        throw new StartOwnershipRollbackUncertainError([err, rollbackError]);
      }
      if (err instanceof SpendLedgerOwnerError || err instanceof HomeLeaseError) {
        console.error(`❌ ${err.message}`);
        throw new StartCommandExit(1);
      }
      if (err instanceof AuxiliaryListenerBindError || !isAddrInUse(err) || attempt >= 2) throw err;
      if (requestedPort !== undefined) {
        console.log(`⚠️  Port ${port} was taken while starting; waiting to retry the same port...`);
        const hostname = config.hostname ?? "127.0.0.1";
        const freed = await waitForPortAvailable(port, hostname, { timeoutMs: 3_000, intervalMs: 50 });
        if (!freed) {
          console.error(`❌ Port ${port} stayed busy; refusing to hop to an ephemeral port.`);
          throw new StartCommandExit(1);
        }
        continue;
      }
      console.log(`⚠️  Port ${port} was taken while starting; picking another...`);
      port = await retry();
    }
  }
  return { server, serverModule, port, readinessGate, localAttestationSecret, config };
}

export async function selectPort(requestedPort: number | undefined, options: { sibling?: boolean },
  retryPolicy: (hardPin: boolean) => { preferRetryMs: number; allowEphemeralFallback: boolean },
  checkHolder: (preferred: number, selected: number, hardPin: boolean, hostname?: string) => Promise<void>) {
  const config = loadConfig();
  const preferred = requestedPort ?? config.port ?? 10100;
  const hardPin = requestedPort !== undefined && requestedPort > 0;
  const reservedLoopbackPort = await prepareListener(config, preferred, hardPin);
  try {
    const selected = await findAvailablePort(preferred, config.hostname ?? "127.0.0.1", {
      ...retryPolicy(hardPin), preferRetryIntervalMs: 50,
      ...(reservedLoopbackPort !== undefined ? { reservedPort: reservedLoopbackPort } : {}),
    });
    if (selected !== preferred) await checkHolder(preferred, selected, hardPin, config.hostname);
    if (shouldPersistSelectedPort(config.port, selected, preferred, options)) {
      saveSelectedPort(selected, config.port);
    }
    return selected;
  } catch (err) {
    if (err instanceof PortUnavailableError) {
      console.error(`❌ ${err.message}`);
      console.error("   Stop whatever holds that port, or change config.port, then retry.");
      throw new StartCommandExit(1);
    }
    throw err;
  }
}

export function startRuntimeRecord(bound: BoundStart, startTime: ReturnType<typeof import("../client/stop-teardown-owner").readClientStopProcessStart>) {
  return {
    pid: process.pid,
    port: bound.port,
    hostname: bound.server.hostname,
    attestationSecret: bound.localAttestationSecret,
    startTime,
    command: currentServingCommand(),
  };
}

export async function startConnectedProxy(gate: ReturnType<typeof inspectClientRotationRecoveryGate>, options: Parameters<typeof startConnectedClientWithOwnershipFence>[0]) {
  if (gate.kind === "recovery-required" || gate.kind === "unsafe") throw new Error(clientStartupRefusalMessage(gate.reason));
  await startConnectedClientWithOwnershipFence(options);
}
