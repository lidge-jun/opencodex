import { describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { RemoteWorkspaceHub, RemoteWorkspacePairingRateLimitError, parseRemoteWorkspaceHubState, type RemoteWorkspaceHubState, type RemoteWorkspaceHubStateStore } from "../../src/remote-control/workspace-hub";
import { RemoteWorkspaceHubAgentConnection } from "../../src/remote-control/workspace-agent-connection";
import { REMOTE_WORKSPACE_AGENT_PROTOCOL_VERSION, serializeRemoteWorkspaceAgentMessage } from "../../src/remote-control/workspace-agent-protocol";
import { generateRemoteControlIdentityKeyPair } from "../../src/remote-control/crypto";

class MemoryStore implements RemoteWorkspaceHubStateStore {
  state: RemoteWorkspaceHubState | null = null;
  writes = 0;

  load(): RemoteWorkspaceHubState | null {
    return this.state ? structuredClone(this.state) : null;
  }

  save(state: RemoteWorkspaceHubState): void {
    this.state = structuredClone(state);
    this.writes += 1;
  }
}

function pairedHub(now = Date.parse("2026-09-03T12:00:00.000Z")) {
  const store = new MemoryStore();
  const hub = new RemoteWorkspaceHub(store, () => now);
  const deviceIdentity = generateRemoteControlIdentityKeyPair();
  const grant = hub.createPairingGrant();
  const paired = hub.pairDevice({
    code: grant.code.replaceAll("-", " ").toLowerCase(),
    name: "Computer 2",
    platform: "linux-x64",
    publicKey: deviceIdentity.publicKey,
    roots: [{ id: randomUUID(), label: "Project" }],
  });
  return { hub, store, deviceIdentity, paired, now };
}

describe("remote workspace hub registry", () => {
  test("pairs one named OCX-only device without persisting its bearer token", () => {
    const state = pairedHub();
    expect(state.paired.device).toMatchObject({
      name: "Computer 2",
      platform: "linux-x64",
      online: false,
      roots: [{ label: "Project" }],
    });
    expect(state.paired.deviceToken).toStartWith("ocxrw_");
    expect(state.paired.hubPublicKey).toBe(state.hub.identity().publicKey);
    expect(state.hub.authenticateDeviceToken(state.paired.deviceToken)?.id).toBe(state.paired.device.id);
    expect(JSON.stringify(state.store.state)).not.toContain(state.paired.deviceToken);
    expect(JSON.stringify(state.hub.listDevices())).not.toContain("publicKey");
    expect(JSON.stringify(state.hub.listDevices())).not.toContain("tokenHash");
  });

  test("consumes pairing codes once and enforces unique device names", () => {
    const state = pairedHub();
    expect(() => state.hub.pairDevice({
      code: "not-a-code",
      name: "Computer 3",
      platform: "linux-x64",
      publicKey: generateRemoteControlIdentityKeyPair().publicKey,
      roots: [{ id: randomUUID(), label: "Project" }],
    })).toThrow("invalid or expired");

    const grant = state.hub.createPairingGrant();
    expect(() => state.hub.pairDevice({
      code: grant.code,
      name: "computer 2",
      platform: "windows-x64",
      publicKey: generateRemoteControlIdentityKeyPair().publicKey,
      roots: [{ id: randomUUID(), label: "Other" }],
    })).toThrow("already in use");
    expect(() => state.hub.pairDevice({
      code: grant.code,
      name: "Computer 3",
      platform: "windows-x64",
      publicKey: generateRemoteControlIdentityKeyPair().publicKey,
      roots: [{ id: randomUUID(), label: "Other" }],
    })).toThrow("invalid or expired");
  });

  test("bounds invalid pairing attempts by hashed source, expiry, and map capacity", () => {
    let now = Date.parse("2026-09-03T12:00:00.000Z");
    const hub = new RemoteWorkspaceHub(new MemoryStore(), () => now);
    const invalid = (source: string) => hub.pairDevice({ code: "AAAA-BBBB-CCCC" }, source);
    for (let attempt = 1; attempt < 10; attempt += 1) {
      expect(() => invalid("peer:192.0.2.10")).toThrow("invalid or expired");
    }
    let limited: unknown;
    try { invalid("peer:192.0.2.10"); } catch (error) { limited = error; }
    expect(limited).toBeInstanceOf(RemoteWorkspacePairingRateLimitError);
    expect(limited).toMatchObject({ reason: "source", retryAfterSeconds: 600 });

    for (let attempt = 1; attempt < 10; attempt += 1) {
      expect(() => invalid("peer:192.0.2.11")).toThrow("invalid or expired");
    }
    const identity = generateRemoteControlIdentityKeyPair();
    const grant = hub.createPairingGrant();
    expect(hub.pairDevice({
      code: grant.code,
      name: "Computer 2",
      platform: "linux-x64",
      publicKey: identity.publicKey,
      roots: [{ id: randomUUID(), label: "Project" }],
    }, "peer:192.0.2.11").device.name).toBe("Computer 2");
    expect(() => invalid("peer:192.0.2.11")).toThrow("invalid or expired");

    now += 10 * 60_000 + 1;
    const afterExpiry = hub.createPairingGrant();
    expect(hub.pairDevice({
      code: afterExpiry.code,
      name: "Computer 3",
      platform: "linux-x64",
      publicKey: generateRemoteControlIdentityKeyPair().publicKey,
      roots: [{ id: randomUUID(), label: "Other" }],
    }, "peer:192.0.2.10").device.name).toBe("Computer 3");

    const capped = new RemoteWorkspaceHub(new MemoryStore(), () => now);
    for (let source = 0; source < 1_024; source += 1) {
      expect(() => capped.pairDevice({ code: "AAAA-BBBB-CCCC" }, `peer:${source}`))
        .toThrow("invalid or expired");
    }
    let capacity: unknown;
    try { capped.pairDevice({ code: "AAAA-BBBB-CCCC" }, "peer:overflow"); }
    catch (error) { capacity = error; }
    expect(capacity).toBeInstanceOf(RemoteWorkspacePairingRateLimitError);
    expect(capacity).toMatchObject({ reason: "capacity", retryAfterSeconds: 1 });
  });

  test("tracks online presence, replaces reconnects, and revokes the device", () => {
    const state = pairedHub();
    const closes: string[] = [];
    const connection = new RemoteWorkspaceHubAgentConnection({
      deviceId: state.paired.device.id,
      devicePublicKey: state.deviceIdentity.publicKey,
      hubIdentity: state.hub.identity(),
      socket: {
        send: () => {},
        close: (_code, reason) => closes.push(reason),
      },
    });
    state.hub.attachConnection(state.paired.device.id, connection);
    expect(state.hub.listDevices()[0]).toMatchObject({ online: false });
    connection.receive(serializeRemoteWorkspaceAgentMessage({
      version: REMOTE_WORKSPACE_AGENT_PROTOCOL_VERSION,
      type: "presence",
      capabilities: ["workspace.read", "workspace.write"],
    }));
    expect(state.hub.listDevices()[0]).toMatchObject({ online: true, lastSeenAt: "2026-09-03T12:00:00.000Z" });
    expect(state.hub.connection(state.paired.device.id)).toBe(connection);
    expect(state.hub.revokeDevice(state.paired.device.id)).toBe(true);
    expect(state.hub.listDevices()).toEqual([]);
    expect(connection.isOnline()).toBe(false);
    expect(state.store.state?.devices).toEqual([]);
    expect(state.hub.authenticateDeviceToken(state.paired.deviceToken)).toBeNull();
    expect(closes).toEqual(["remote workspace device was revoked"]);
  });

  test("refuses mismatched persisted hub identity keys", () => {
    const first = generateRemoteControlIdentityKeyPair();
    const second = generateRemoteControlIdentityKeyPair();
    expect(() => parseRemoteWorkspaceHubState({
      version: 1,
      identity: { publicKey: first.publicKey, privateKey: second.privateKey },
      devices: [],
    })).toThrow("does not match");
  });

  test("failed revocation stays truthful and retry removes the original token across reloads", () => {
    const { hub, store, deviceIdentity, paired } = pairedHub();
    const closes: string[] = [];
    const connection = new RemoteWorkspaceHubAgentConnection({
      deviceId: paired.device.id,
      devicePublicKey: deviceIdentity.publicKey,
      hubIdentity: hub.identity(),
      socket: { send() {}, close: (_code, reason) => closes.push(reason) },
    });
    hub.attachConnection(paired.device.id, connection);
    connection.receive(serializeRemoteWorkspaceAgentMessage({
      version: 1, type: "presence", capabilities: ["workspace.read"],
    }));
    const before = hub.listDevices();
    const durableBefore = store.load();
    const save = spyOn(store, "save").mockImplementation(() => {
      expect(hub.listDevices()).toEqual(before);
      expect(hub.connection(paired.device.id)).toBe(connection);
      throw new Error("injected hub save failure");
    });
    try {
      expect(() => hub.revokeDevice(paired.device.id)).toThrow("injected hub save failure");
      expect(hub.listDevices()).toEqual(before);
      expect(store.load()).toEqual(durableBefore);
      expect(hub.authenticateDeviceToken(paired.deviceToken)?.id).toBe(paired.device.id);
      expect(new RemoteWorkspaceHub(store).authenticateDeviceToken(paired.deviceToken)?.id).toBe(paired.device.id);
      expect(connection.isOnline()).toBe(true);
      expect(closes).toEqual([]);
    } finally {
      save.mockRestore();
    }
    expect(hub.revokeDevice(paired.device.id)).toBe(true);
    expect(hub.authenticateDeviceToken(paired.deviceToken)).toBeNull();
    expect(hub.connection(paired.device.id)).toBeNull();
    expect(connection.isOnline()).toBe(false);
    expect(closes).toEqual(["remote workspace device was revoked"]);
    const writes = store.writes;
    expect(hub.revokeDevice(paired.device.id)).toBe(false);
    expect(store.writes).toBe(writes);
    const reloaded = new RemoteWorkspaceHub(store);
    expect(reloaded.listDevices()).toEqual([]);
    expect(reloaded.authenticateDeviceToken(paired.deviceToken)).toBeNull();
    expect(reloaded.revokeDevice(paired.device.id)).toBe(false);
  });
});

test("presence reduces availability without changing the durable enrollment grant", () => {
  const state = pairedHub();
  const advertised: unknown[] = [];
  const connection = new RemoteWorkspaceHubAgentConnection({
    deviceId: state.paired.device.id,
    devicePublicKey: state.deviceIdentity.publicKey,
    hubIdentity: state.hub.identity(),
    capabilities: ["workspace.read", "workspace.write"],
    onCapabilities: capabilities => state.hub.updateDeviceCapabilities(state.paired.device.id, capabilities),
    socket: { send: value => { advertised.push(JSON.parse(value)); }, close() {} },
  });
  state.hub.attachConnection(state.paired.device.id, connection);
  connection.receive(serializeRemoteWorkspaceAgentMessage({
    version: 1, type: "presence", capabilities: ["workspace.read"],
  }));
  expect(state.hub.listDevices()[0]?.capabilities).toEqual(["workspace.read"]);
  expect(state.store.state?.devices[0]?.capabilities).toEqual(["workspace.read", "workspace.write"]);
  expect(advertised[0]).toMatchObject({ capabilities: ["workspace.read"] });
  state.hub.detachConnection(state.paired.device.id, connection);

  const reconnect = new RemoteWorkspaceHubAgentConnection({
    deviceId: state.paired.device.id,
    devicePublicKey: state.deviceIdentity.publicKey,
    hubIdentity: state.hub.identity(),
    capabilities: ["workspace.read", "workspace.write"],
    socket: { send() {}, close() {} },
  });
  state.hub.attachConnection(state.paired.device.id, reconnect);
  reconnect.receive(serializeRemoteWorkspaceAgentMessage({
    version: 1, type: "presence", capabilities: ["workspace.read", "workspace.write", "workspace.exec"],
  }));
  expect(reconnect.capabilities()).toEqual(["workspace.read", "workspace.write"]);
  expect(state.hub.listDevices()[0]?.capabilities).toEqual(["workspace.read", "workspace.write"]);
  expect(state.store.state?.devices[0]?.capabilities).toEqual(["workspace.read", "workspace.write"]);
  state.hub.closeAllConnections();
});
