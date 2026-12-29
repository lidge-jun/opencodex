import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  RemoteControlClientHandshake,
  acceptRemoteControlClientHello,
  generateRemoteControlIdentityKeyPair,
} from "../../src/remote-control/crypto";

function handshakeFixture() {
  const account = generateRemoteControlIdentityKeyPair();
  const device = generateRemoteControlIdentityKeyPair();
  const sessionId = randomUUID();
  const deviceId = randomUUID();
  const client = RemoteControlClientHandshake.create({
    sessionId,
    deviceId,
    commandProfile: "codex",
    capabilities: ["terminal.input", "terminal.output", "terminal.resize"],
    accountPrivateKey: account.privateKey,
  });
  return { account, device, sessionId, deviceId, client };
}

describe("Paseo-style remote control prototype", () => {
  test("rejects a host authenticated with a different pinned device key", () => {
    const fixture = handshakeFixture();
    const accepted = acceptRemoteControlClientHello(fixture.client.hello, {
      expectedSessionId: fixture.sessionId,
      expectedDeviceId: fixture.deviceId,
      devicePrivateKey: fixture.device.privateKey,
      accountPublicKey: fixture.account.publicKey,
      allowedCapabilities: ["terminal.input"],
    });
    const otherDevice = generateRemoteControlIdentityKeyPair();
    expect(() => fixture.client.complete(accepted.hello, otherDevice.publicKey))
      .toThrow("host identity verification failed");
    accepted.cipher.destroy();
  });

  test("rejects a valid-length corrupted host signature", () => {
    const fixture = handshakeFixture();
    const accepted = acceptRemoteControlClientHello(fixture.client.hello, {
      expectedSessionId: fixture.sessionId,
      expectedDeviceId: fixture.deviceId,
      devicePrivateKey: fixture.device.privateKey,
      accountPublicKey: fixture.account.publicKey,
      allowedCapabilities: ["terminal.input"],
    });
    const signature = Buffer.from(accepted.hello.signature, "base64url");
    signature[0]! ^= 1;
    expect(() => fixture.client.complete({
      ...accepted.hello, signature: signature.toString("base64url"),
    }, fixture.device.publicKey)).toThrow("host identity verification failed");
    accepted.cipher.destroy();
  });

  test("authenticates both endpoints, encrypts both directions, and rejects replay", () => {
    const fixture = handshakeFixture();
    const accepted = acceptRemoteControlClientHello(fixture.client.hello, {
      expectedSessionId: fixture.sessionId,
      expectedDeviceId: fixture.deviceId,
      devicePrivateKey: fixture.device.privateKey,
      accountPublicKey: fixture.account.publicKey,
      allowedCapabilities: ["terminal.input", "terminal.output", "terminal.resize"],
    });
    const clientCipher = fixture.client.complete(accepted.hello, fixture.device.publicKey);

    const first = clientCipher.encrypt(new TextEncoder().encode("private terminal input"));
    expect(new TextDecoder().decode(accepted.cipher.decrypt(first))).toBe("private terminal input");
    expect(() => accepted.cipher.decrypt(first)).toThrow("replayed or out-of-order");

    const authenticated = clientCipher.encrypt(new TextEncoder().encode("authenticated frame"));
    const tamperedCiphertext = Uint8Array.from(authenticated);
    tamperedCiphertext[tamperedCiphertext.length - 1]! ^= 1;
    expect(() => accepted.cipher.decrypt(tamperedCiphertext)).toThrow();
    expect(new TextDecoder().decode(accepted.cipher.decrypt(authenticated))).toBe("authenticated frame");

    const reply = accepted.cipher.encrypt(new TextEncoder().encode("private terminal output"));
    expect(new TextDecoder().decode(clientCipher.decrypt(reply))).toBe("private terminal output");

    const tampered = { ...fixture.client.hello, commandProfile: "claude" as const };
    expect(() => acceptRemoteControlClientHello(tampered, {
      expectedSessionId: fixture.sessionId,
      expectedDeviceId: fixture.deviceId,
      devicePrivateKey: fixture.device.privateKey,
      accountPublicKey: fixture.account.publicKey,
      allowedCapabilities: ["terminal.input"],
    })).toThrow("account identity verification failed");
  });
});
