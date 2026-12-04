import { expect, test } from "bun:test";
import { observeStandingStartupRefusal } from "../../src/cli/startup-refusal-status";
import { startupOwnershipRefusal } from "../../src/cli/start-owner-fence";
import { proxyDownRestartHint } from "../../src/cli/doctor";

test("status reports the refusal ocx start would meet now, with the start error's own text", async () => {
  const refused = await observeStandingStartupRefusal(undefined, async onUnknown => { onUnknown("pid-probe-failed"); return { kind: "unknown" }; });
  expect(refused).toEqual({ reason: "pid-probe-failed", message: startupOwnershipRefusal("pid-probe-failed") });
  expect(refused!.message).toContain("delete");
  expect(await observeStandingStartupRefusal(undefined, async () => ({ kind: "unknown" }))).toEqual({ reason: null, message: startupOwnershipRefusal() });
});

test("no refusal is reported when the owner is absent or live, the observation fails, or only its time ran out", async () => {
  expect(await observeStandingStartupRefusal(undefined, async () => ({ kind: "absent" }))).toBeNull();
  expect(await observeStandingStartupRefusal(undefined, async () => ({ kind: "live" }))).toBeNull();
  expect(await observeStandingStartupRefusal(undefined, async () => { throw new Error("probe failed"); })).toBeNull();
  expect(await observeStandingStartupRefusal(undefined, async onUnknown => { onUnknown("probe-budget-exhausted"); return { kind: "unknown" }; })).toBeNull();
});

test("doctor names the refusal and its recovery step instead of a restart command", () => {
  const message = startupOwnershipRefusal("pid-identity-unverified");
  const hint = proxyDownRestartHint({ proxyRunning: false, port: 10100, serviceViable: true, startupRefusal: message })!;
  expect(hint).toContain(message);
  expect(hint).not.toContain("ocx service start");
  expect(proxyDownRestartHint({ proxyRunning: false, port: 10100, serviceViable: true, startupRefusal: null })).toContain("ocx service start");
  expect(proxyDownRestartHint({ proxyRunning: true, port: 10100, serviceViable: true, startupRefusal: message })).toBeNull();
});
