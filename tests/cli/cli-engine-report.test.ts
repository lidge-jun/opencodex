import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITIES } from "../../src/cli/capabilities";
import { skipsCodexShimAutoRestore } from "../../src/cli/preflight-exemptions";
import { findCommand } from "../../src/cli/registry";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-engine-report-"));
});

afterEach(() => {
  removeTreeWithRetry(root);
});

describe("ocx engine report", () => {
  test("is registered in CLI registry, capabilities, and preflight exemptions", () => {
    const cmd = findCommand("engine");
    expect(cmd).toBeDefined();
    expect(cmd?.usage).toContain("report");
    const cap = CAPABILITIES.find(item => item.command.join(" ") === "engine report");
    expect(cap).toBeDefined();
    expect(cap?.mutates).toBe(false);
    expect(skipsCodexShimAutoRestore("engine", ["engine", "report", "--json"])).toBe(true);
  });

  test("emits a redacted diagnostic report and strips planted secrets, headers, and raw home paths", async () => {
    const { runEngineCommand } = await import("../../src/cli/engine-report");
    const plantedUser = "alice_secret_user_99";
    const plantedCustomHome = `/srv/${plantedUser}/private-workspace`;
    const plantedConfigDir = join(root, "home");
    mkdirSync(plantedConfigDir, { recursive: true });
    writeFileSync(join(plantedConfigDir, "service-start-refusals.json"), JSON.stringify({ count: 3, lastAt: 1_700_000_000_000 }));

    const plantedApiKey = ["sk", "proj", "TestPlantedSecretKey9876543210abcdef"].join("-");
    const plantedAdminToken = `ocx_admin_${"A".repeat(43)}`;
    const plantedBearer = [
      "eyJ" + "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0",
      "PlantedJwtSigValue123456",
    ].join(".");
    const plantedHeaderSecret = "super-secret-header-value-7788";
    const plantedUrlCreds = "proxyuser:proxypass999";
    const plantedQuerySecret = "sig_secret_query_4455";
    const plantedWinRoot = `D:\\Work\\${plantedUser}\\`;

    const deps = {
      configDir: plantedConfigDir,
      homeRoots: [`${plantedCustomHome}/`, `/home/${plantedUser}/`, plantedWinRoot],
      usernames: [plantedUser],
      readConfig: () => ({
        source: "file",
        config: { port: 10100, shutdownTimeoutMs: 7_500, engine: "ts" },
      } as never),
      readServiceStatus: async () => ({
        schemaVersion: 1 as const,
        platform: "linux" as const,
        supported: true,
        backend: "systemd" as const,
        label: "opencodex-proxy.service",
        installed: true,
        enabled: true,
        running: false,
        viable: true,
        stale: false,
        conflict: false,
        serving: { probed: true, ok: false, port: 10100 },
        summary: `service failed with Authorization: Bearer ${plantedBearer}, x-api-key: ${plantedHeaderSecret}, url https://${plantedUrlCreds}@proxy.example:8443/v1?sig=${plantedQuerySecret}#frag and https://${plantedUrlCreds}@proxy.internal:8443, retrying`,
        logPath: `C:/Users/${plantedUser}/.opencodex/service.log`,
        ownershipLease: `held in d:\\work\\${plantedUser}\\cfg and ${plantedCustomHome}/.opencodex/lock`,
        desktopLogin: `key=${plantedApiKey} path=/tmp/${plantedUser}/state`,
      }),
      observeStartupRefusal: async () => ({
        reason: "pid-identity-unverified" as const,
        message: `Refused at /home/${plantedUser}/.opencodex with ${plantedAdminToken}`,
      }),
    };

    const jsonLines: string[] = [];
    const humanLines: string[] = [];
    const errors: string[] = [];
    const exitJson = await runEngineCommand(["report", "--json"], {
      deps,
      stdout: line => jsonLines.push(line),
      stderr: line => errors.push(line),
    });
    expect(exitJson).toBe(0);
    expect(errors).toEqual([]);
    const serializedJson = jsonLines.join("\n");
    const report = JSON.parse(serializedJson);

    expect(report.schema).toBe("ocx.engine.report/1");
    expect(report.runtime.engine).toBe("ts");
    expect(report.runtime.platform).toBeTruthy();
    expect(report.runtime.arch).toBeTruthy();
    expect(report.state.storeCount).toBeGreaterThan(0);
    expect(report.state.defaultRollbackFloor).toBe("2.97.0");
    expect(report.shutdown.configuredTimeoutMs).toBe(7_500);
    expect(report.shutdown.stopExitWaitMs).toBe(10_500);
    expect(report.exitCodes.stateRefused).toBe(78);
    expect(report.exitCodes.desktopRestart).toBe(75);
    expect(report.exitCodes.windowsWrapperStayOut).toBe(42);
    expect(report.refusals.serviceStartRefusalBackoff).toEqual({ count: 3, lastAt: 1_700_000_000_000 });
    expect(report.refusals.standingStartupRefusal?.reason).toBe("pid-identity-unverified");

    const exitHuman = await runEngineCommand(["report"], {
      deps,
      stdout: line => humanLines.push(line),
      stderr: line => errors.push(line),
    });
    expect(exitHuman).toBe(0);
    const serializedHuman = humanLines.join("\n");

    for (const rendered of [serializedJson, serializedHuman]) {
      expect(rendered).not.toContain(plantedUser);
      expect(rendered).not.toContain(plantedCustomHome);
      expect(rendered).not.toContain(plantedApiKey);
      expect(rendered).not.toContain(plantedAdminToken);
      expect(rendered).not.toContain(plantedBearer);
      expect(rendered).not.toContain(plantedHeaderSecret);
      expect(rendered).not.toContain(plantedUrlCreds);
      expect(rendered).not.toContain(plantedQuerySecret);
    }

    const throwErrors: string[] = [];
    const exitThrown = await runEngineCommand(["report"], {
      deps: {
        ...deps,
        readServiceStatus: async () => {
          throw new Error(`boom at /home/${plantedUser}/secret with https://${plantedUrlCreds}@host?sig=${plantedQuerySecret}`);
        },
      },
      stdout: () => {},
      stderr: line => throwErrors.push(line),
    });
    expect(exitThrown).toBe(1);
    const thrownText = throwErrors.join("\n");
    expect(thrownText).not.toContain(plantedUser);
    expect(thrownText).not.toContain(plantedUrlCreds);
    expect(thrownText).not.toContain(plantedQuerySecret);

    const exitBad = await runEngineCommand(["unknown"], {
      deps,
      stdout: () => {},
      stderr: line => errors.push(line),
    });
    expect(exitBad).toBe(64);
    expect(errors.join("\n")).toContain("Usage: ocx engine report");
  });

  test("redacts sensitive queries and credentials on bracketed IPv6 URLs and home-path URLs", async () => {
    const { runEngineCommand } = await import("../../src/cli/engine-report");
    const plantedConfigDir = join(root, "ipv6-home");
    mkdirSync(plantedConfigDir, { recursive: true });
    const ipv6Token = "ipv6_query_secret_9911";
    const ipv6Frag = "ipv6_frag_secret_2233";
    const ipv6Creds = "v6user:v6pass8877";
    const fileQuerySecret = "home_url_query_secret_5544";
    const homeRoot = "/srv/alice_v6_user/work";

    const deps = {
      configDir: plantedConfigDir,
      homeRoots: [homeRoot],
      usernames: ["alice_v6_user"],
      readConfig: () => ({ source: "file", config: { port: 10100, engine: "ts" } } as never),
      readServiceStatus: async () => ({
        schemaVersion: 1 as const,
        platform: "linux" as const,
        supported: true,
        backend: "systemd" as const,
        label: "opencodex-proxy.service",
        installed: true,
        enabled: true,
        running: false,
        viable: true,
        stale: false,
        conflict: false,
        serving: { probed: true, ok: false, port: 10100 },
        summary: `connect http://[::1]:8080/v1?token=${ipv6Token}#${ipv6Frag} and https://${ipv6Creds}@[2001:db8::1]:8443/v1?sig=${ipv6Token} and file://${homeRoot}/state.db?sig=${fileQuerySecret}`,
        logPath: "/var/log/ocx.log",
        ownershipLease: null,
        desktopLogin: null,
      }),
      observeStartupRefusal: async () => null,
    };

    const jsonLines: string[] = [];
    const textLines: string[] = [];
    expect(await runEngineCommand(["report", "--json"], { deps, stdout: line => jsonLines.push(line), stderr: () => {} })).toBe(0);
    expect(await runEngineCommand(["report"], { deps, stdout: line => textLines.push(line), stderr: () => {} })).toBe(0);

    for (const rendered of [jsonLines.join("\n"), textLines.join("\n")]) {
      expect(rendered).toContain("http://[::1]:8080/v1");
      expect(rendered).toContain("https://[2001:db8::1]:8443/v1");
      expect(rendered).toContain("file://[HOME]/state.db");
      expect(rendered).not.toContain(ipv6Token);
      expect(rendered).not.toContain(ipv6Frag);
      expect(rendered).not.toContain(ipv6Creds);
      expect(rendered).not.toContain(fileQuerySecret);
      expect(rendered).not.toContain(homeRoot);
    }
  });
});
