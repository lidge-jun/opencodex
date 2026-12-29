import { describe, expect, test } from "bun:test";
import * as contract from "../../src/integrations/client-contract";
import { GATEWAY_CLIENT_IDS as SERVER_GATEWAY_CLIENT_IDS } from "../../src/integrations/gateway-clients";
import { INTEGRATION_CLIENT_IDS } from "../../src/integrations/registry";
import { MANAGEMENT_ROUTES } from "../../src/server/management/route-registry";

describe("the shared client contract", () => {
  test("names every client the server has, once", () => {
    expect(new Set(contract.CLIENT_IDS).size).toBe(contract.CLIENT_IDS.length);
    expect([...contract.FILE_CLIENT_IDS].sort()).toEqual([...INTEGRATION_CLIENT_IDS].sort());
    expect([...contract.GATEWAY_CLIENT_IDS].sort()).toEqual([...SERVER_GATEWAY_CLIENT_IDS].sort());
    const native = MANAGEMENT_ROUTES.filter(route => route.method === "PUT" && route.path.startsWith("/api/native-integrations/"))
      .map(route => route.path.split("/").at(-1)!);
    expect([...contract.NATIVE_CLIENT_IDS].sort() as string[]).toEqual(native.sort());
    expect(["pi", "codex", "agy", "cursor", "nobody"].map(contract.clientFamily)).toEqual(["file", "native", "gateway", "observed", undefined]);
  });

  test("addresses an Aside profile in the path and a Hermes profile in the query", () => {
    const aside = { clientId: "aside", profile: 2 };
    const hermes = { clientId: "hermes", profile: "work" };
    expect([
      contract.fileClientRequest(aside), contract.fileRecoverRequest(aside), contract.fileHistoryRequest(aside), contract.fileHistoryRemoveRequest(aside, "a b"),
      contract.fileClientRequest(hermes), contract.fileRecoverRequest(hermes), contract.fileHistoryRequest(hermes), contract.fileHistoryRemoveRequest(hermes, "a b"),
    ].map(request => request.path.replace("/api/client-integrations", ""))).toEqual([
      "/aside/profiles/2", "/aside/profiles/2/recover", "/aside/profiles/2/journal", "/aside/profiles/2/journal?opId=a%20b",
      "/hermes?profile=work", "/recover?client=hermes&profile=work", "/journal?client=hermes&profile=work", "/journal?client=hermes&profile=work&opId=a%20b",
    ]);
  });

  test("never drops a selector or a required profile", () => {
    // Without the throw the request would change another configuration than the one that was named.
    expect(() => contract.fileSwitchRequest({ clientId: "pi", profile: "work" }, { enabled: true })).toThrow("pi has no profiles");
    expect(() => contract.fileRecoverRequest({ clientId: "pi", profile: 1 })).toThrow("pi has no profiles");
    for (const build of [
      () => contract.fileRecoverRequest({ clientId: "aside" }),
      () => contract.filePreviewRequest({ clientId: "aside" }, { operation: "apply" }),
      () => contract.fileRestoreRequest({ clientId: "aside" }, { opId: "op", confirmDrift: false }),
    ]) expect(build).toThrow("aside needs one profile");
  });

  test("knows which blocked clients can still be disconnected", () => {
    const can = (clientId: string, extra: object) => contract.canDisconnectClient({ clientId, state: "conflict", configPath: "/a", ...extra });
    expect(can("gemini-cli", { canDisconnect: true })).toBe(true);
    expect(can("gemini-cli", { lastOpId: "op", reason: "candidate-conflict" })).toBe(false);
    // Kilo sends no flag. Without an operation of ours there is nothing to take out.
    expect(can("kilo", { lastOpId: "op", reason: "candidate-conflict" })).toBe(true);
    expect(can("kilo", { reason: "candidate-conflict" })).toBe(false);
    expect(can("kilo", { lastOpId: "op", state: "unsafe", candidateFailurePath: "/b" })).toBe(true);
    expect(can("kilo", { lastOpId: "op", state: "unsafe", candidateFailurePath: "/a" })).toBe(false);
  });

  test("reads an older server's detailed state the way the current server projects it", () => {
    const file = (state: "absent" | "current" | "stale" | "conflict" | "unsafe", installed = true) => contract.fileClientState({ state, installed });
    expect([file("absent"), file("current"), file("stale"), file("conflict"), file("unsafe"), file("current", false)])
      .toEqual(["off", "on", "modified", "conflict", "unavailable", "unavailable"]);
    expect(contract.fileClientState({ state: "current", installed: true, unifiedState: "recovering" })).toBe("recovering");
    expect((["connected", "disconnected", "drifted"] as const).map(state => contract.gatewayClientState({ state }))).toEqual(["on", "off", "modified"]);
    const cursor = (installed: boolean, at: number | null) => contract.cursorClientState({ privateInference: { installed }, lastSeen: at === null ? null : { at } }, 1e12);
    expect([cursor(true, 1e12 - 1), cursor(true, 1e12 - contract.CURSOR_SEEN_WINDOW_MS), cursor(true, null), cursor(false, 1e12 - 1)])
      .toEqual(["on", "off", "off", "unavailable"]);
  });
});
