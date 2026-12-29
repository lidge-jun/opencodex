import { expect, test } from "bun:test";
import {
  buildOverviewRows,
  countOverviewRows,
  type OverviewSources,
} from "../src/pages/integrations/overview-clients";
import { FILE_INTEGRATION_CLIENTS, type IntegrationStatus } from "../src/pages/integrations/integration-api";
import type { NativeStatus } from "../src/pages/integrations/native-api";

/**
 * The overview's whole job is to not lie about what is applied, so these tests
 * pin the mappings that are easy to get subtly wrong: an unsettled source that
 * looks absent, a Codex routing state read off the wrong field, and a Desktop
 * profile that exists but is not the one Desktop serves.
 */

function fileStatus(overrides: Partial<IntegrationStatus> = {}): IntegrationStatus {
  return {
    clientId: "hermes",
    state: "absent",
    installed: true,
    configPath: "/tmp/home/.hermes/config.yaml",
    snapshotCount: 0,
    retentionDegraded: false,
    ...overrides,
  };
}

function codexNative(overrides: Partial<NativeStatus> = {}): NativeStatus {
  return {
    clientId: "codex",
    state: "current",
    installed: true,
    configPath: "/tmp/codex/config.toml",
    desiredEnabled: true,
    unifiedState: "on",
    disableBlocked: null,
    ...overrides,
  };
}

function sources(overrides: Partial<OverviewSources> = {}): OverviewSources {
  return {
    clients: [],
    clientsSettled: true,
    codex: null,
    keyCount: null,
    keyPhase: "settled",
    claude: null,
    claudeDesktop: null,
    grok: null,
    cursor: null,
    native: null,
    nativeSettled: true,
    ...overrides,
  };
}

function rowById(built: ReturnType<typeof buildOverviewRows>, id: string) {
  const found = built.rows.find(row => row.id === id);
  if (!found) throw new Error(`no row for ${id}`);
  return found;
}

test("a null source is unknown, never absent, and is counted in neither total", () => {
  const built = buildOverviewRows(sources());
  for (const id of ["codex", "claude", "claudeDesktop", "grok", "cursor"]) {
    expect(rowById(built, id).state).toBe("unknown");
  }
  const counts = countOverviewRows(built.rows);
  expect(counts.detected).toBe(0);
  expect(counts.applied).toBe(0);
  // Five, not six: keys is a credential surface and never a client row.
  expect(counts.unknown).toBe(5);
});

test("Codex uses native unifiedState for its badge", () => {
  // Routing health remains useful detail, but it cannot create a second badge
  // vocabulary that disagrees with the native integration endpoint.
  const notInjected = buildOverviewRows(
    sources({ codex: { routingInjected: false, status: "protected" }, native: [codexNative({ unifiedState: "modified" })] }),
  );
  expect(rowById(notInjected, "codex").state).toBe("modified");
  expect(rowById(notInjected, "codex").applied).toBe(false);

  const injected = buildOverviewRows(
    sources({ codex: { routingInjected: true, status: "at-risk" }, native: [codexNative()] }),
  );
  expect(rowById(injected, "codex").state).toBe("on");
  expect(rowById(injected, "codex").applied).toBe(true);

  const broken = buildOverviewRows(
    sources({ codex: { routingInjected: true, status: "error" }, native: [codexNative({ unifiedState: "modified" })] }),
  );
  expect(rowById(broken, "codex").state).toBe("modified");
});

test("Codex keeps desired switch state separate from observed routing", () => {
  const cleanupPending = buildOverviewRows(sources({
    codex: { routingInjected: true, status: "native" },
    native: [{
      clientId: "codex",
      state: "absent",
      installed: true,
      configPath: "/live/codex/config.toml",
      desiredEnabled: false,
      unifiedState: "off",
      disableBlocked: null,
    }],
  }));
  expect(rowById(cleanupPending, "codex")).toMatchObject({
    state: "off",
    applied: false,
    installed: true,
    toggleOn: false,
    togglePath: "/live/codex/config.toml",
  });

  const disabled = buildOverviewRows(sources({
    codex: { routingInjected: false, status: "native" },
    native: [{
      clientId: "codex",
      state: "absent",
      installed: true,
      configPath: "/live/codex/config.toml",
      desiredEnabled: false,
      disableBlocked: null,
    }],
  }));
  expect(rowById(disabled, "codex")).toMatchObject({
    state: "off",
    applied: false,
    toggleOn: false,
  });
});

test("Claude Desktop uses native unifiedState for its badge", () => {
  const desktopNative = [{
    clientId: "claude-desktop" as const,
    state: "current" as const,
    unifiedState: "on" as const,
    installed: true,
    configPath: "/tmp/desktop",
    desiredEnabled: true,
    disableBlocked: null,
  }];
  const served = buildOverviewRows(
    sources({ native: desktopNative, claudeDesktop: { desiredEnabled: true, installed: true, applied: true, stale: false, activeProfile: true } }),
  );
  expect(rowById(served, "claudeDesktop").state).toBe("on");

  const modifiedNative = [{ ...desktopNative[0]!, unifiedState: "modified" as const }];
  const modifiedProfile = buildOverviewRows(
    sources({ native: modifiedNative, claudeDesktop: { desiredEnabled: true, installed: true, applied: true, stale: false, activeProfile: false } }),
  );
  expect(rowById(modifiedProfile, "claudeDesktop").state).toBe("modified");

  const drifted = buildOverviewRows(
    sources({ native: desktopNative, claudeDesktop: { desiredEnabled: true, installed: true, applied: true, stale: true, activeProfile: true } }),
  );
  expect(rowById(drifted, "claudeDesktop").state).toBe("modified");

  // Undeterminable must not downgrade a healthy applied profile.
  const unknownProfile = buildOverviewRows(
    sources({ native: desktopNative, claudeDesktop: { desiredEnabled: true, installed: true, applied: true, stale: false, activeProfile: null } }),
  );
  expect(rowById(unknownProfile, "claudeDesktop").state).toBe("on");

  // Desired OFF with the gateway gone is absent.
  const desiredOff = buildOverviewRows(
    sources({
      native: [{ ...desktopNative[0]!, desiredEnabled: false, state: "absent", unifiedState: "off" as const }],
      claudeDesktop: { desiredEnabled: false, installed: true, applied: false, stale: false, activeProfile: false },
    }),
  );
  expect(rowById(desiredOff, "claudeDesktop")).toMatchObject({
    state: "off",
    applied: false,
    toggleOn: false,
    detailKey: "integrations.detail.desktopDesiredOff",
  });
});

test("Claude Desktop: desired-off with a still-selected gateway is stale cleanup-pending", () => {
  const desktopNative = [{
    clientId: "claude-desktop" as const,
    state: "current" as const,
    installed: true,
    configPath: "/tmp/desktop",
    desiredEnabled: false,
    disableBlocked: null,
  }];
  const leftoverGateway = buildOverviewRows(
    sources({
      native: desktopNative,
      claudeDesktop: {
        desiredEnabled: false,
        installed: true,
        applied: true,
        stale: false,
        drift: true,
        driftReason: "desired_off_gateway_selected",
        activeProfile: true,
      },
    }),
  );
  expect(rowById(leftoverGateway, "claudeDesktop")).toMatchObject({
    state: "on",
    applied: true,
    toggleOn: false,
    detailKey: "integrations.detail.desktopDesiredOffCleanupPending",
  });
});

test("file clients keep their existing badge and applied semantics", () => {
  const rows = buildOverviewRows(sources({
    clients: [
      fileStatus({ clientId: "opencode", state: "current" }),
      fileStatus({ clientId: "pi", state: "stale" }),
      fileStatus({ clientId: "hermes", state: "conflict" }),
      fileStatus({ clientId: "openclaw", state: "absent" }),
      fileStatus({ clientId: "kimi", state: "absent", installed: false }),
      fileStatus({ clientId: "gajae", state: "unsafe" }),
    ],
  }));
  expect(rowById(rows, "opencode").applied).toBe(true);
  expect(rowById(rows, "pi").applied).toBe(true);
  expect(rowById(rows, "hermes").applied).toBe(false);
  // An uninstalled client collapses to the not-installed badge, as the badge
  // component already did, so the grid and the counts cannot disagree.
  expect(rowById(rows, "kimi").state).toBe("unavailable");
  expect(rowById(rows, "kimi").installed).toBe(false);
  expect(rowById(rows, "gajae").state).toBe("unavailable");

  const counts = countOverviewRows(rows.rows);
  expect(counts.detected).toBe(5);
  expect(counts.applied).toBe(2);
  expect(counts.stale).toBe(1);
});

test("an owned Kilo block remains switch-on while a later candidate conflicts", () => {
  const rows = buildOverviewRows(sources({ clients: [
    fileStatus({ clientId: "kilo", state: "conflict", reason: "candidate-conflict", lastOpId: "owned-operation" }),
    fileStatus({ clientId: "hermes", state: "conflict", reason: "foreign-edit", lastOpId: "other-operation" }),
  ] }));
  expect(rowById(rows, "kilo")).toMatchObject({ state: "conflict", applied: true });
  expect(rowById(rows, "hermes").applied).toBe(false);

  const laterUnsafe = buildOverviewRows(sources({ clients: [fileStatus({
    clientId: "kilo", state: "unsafe", reason: "unparseable", configPath: "/tmp/kilo.jsonc",
    candidateFailurePath: "/tmp/kilo.json", lastOpId: "owned-operation",
  })] }));
  expect(rowById(laterUnsafe, "kilo").applied).toBe(true);
  const selectedUnsafe = buildOverviewRows(sources({ clients: [fileStatus({
    clientId: "kilo", state: "unsafe", reason: "unparseable", configPath: "/tmp/config.json",
    candidateFailurePath: "/tmp/config.json", lastOpId: "owned-operation",
  })] }));
  expect(rowById(selectedUnsafe, "kilo").applied).toBe(false);
});

test("every client counts toward the summary, not just the file clients", () => {
  const rows = buildOverviewRows(sources({
    clients: [fileStatus({ clientId: "opencode", state: "current" })],
    codex: { routingInjected: true, status: "at-risk" },
    keyCount: 2,
    claude: { enabled: true },
    claudeDesktop: { desiredEnabled: true, installed: true, applied: true, stale: true, activeProfile: true },
    native: [{
      clientId: "codex",
      state: "current",
      installed: true,
      configPath: "/tmp/codex/config.toml",
      desiredEnabled: true,
      disableBlocked: null,
    }, {
      clientId: "claude-desktop",
      state: "current",
      installed: true,
      configPath: "/tmp/desktop",
      desiredEnabled: true,
      disableBlocked: null,
    }, {
      clientId: "claude",
      state: "current",
      installed: true,
      configPath: "/tmp/config",
      desiredEnabled: true,
      disableBlocked: null,
    }, {
      clientId: "grok",
      state: "current",
      installed: true,
      configPath: "/tmp/grok",
      desiredEnabled: true,
      disableBlocked: null,
    }],
    grok: { present: true, models: [{}, {}] },
    cursor: {
      privateInference: { installed: true, path: "/Applications/Cursor Private Inference.app", version: "3.18.25" },
      regularCursor: { installed: false, path: null },
      gateway: { baseUrl: "http://127.0.0.1:10100/v1", apiKeyMode: "placeholder", placeholder: "opencodex-loopback" },
      lastSeen: { at: Date.now() - 60_000, userAgent: "Cursor/3.18.25" },
      models: [],
      guideUrl: "https://example.invalid/guide",
    },
  }));
  const counts = countOverviewRows(rows.rows);
  // codex + claude + desktop + grok + cursor + opencode. Keys are deliberately absent:
  // an issued credential is not an applied client.
  expect(counts.applied).toBe(6);
  expect(counts.stale).toBe(1);
  expect(counts.unknown).toBe(0);
});

test("an unsettled file list renders unknown rows instead of dropping them", () => {
  const built = buildOverviewRows(sources({ clients: [], clientsSettled: false }));
  expect(built.rows).toHaveLength(FILE_INTEGRATION_CLIENTS.length + 5);
  expect(rowById(built, "cline")).toMatchObject({ hash: "integrations/cline", labelKey: "integrations.tab.cline", state: "unknown" });
  expect(rowById(built, "commandcode")).toMatchObject({ hash: "integrations/commandcode", labelKey: "integrations.tab.commandcode", state: "unknown" });
  expect(rowById(built, "kilo")).toMatchObject({ hash: "integrations/kilo", labelKey: "integrations.tab.kilo", state: "unknown" });
  expect(rowById(built, "droid")).toMatchObject({ hash: "integrations/droid", labelKey: "integrations.tab.droid", state: "unknown" });
  expect(rowById(built, "omp").state).toBe("unknown");
  expect(rowById(built, "mcode").state).toBe("unknown");
  expect(rowById(built, "zcode").state).toBe("unknown");
  expect(rowById(built, "prime").state).toBe("unknown");
  expect(rowById(built, "aside").state).toBe("unknown");
  expect(rowById(built, "raycast")).toMatchObject({
    hash: "integrations/raycast",
    labelKey: "integrations.tab.raycast",
    state: "unknown",
  });
  expect(rowById(built, "kimi").state).toBe("unknown");
  expect(rowById(built, "dsh")).toMatchObject({
    hash: "integrations/dsh",
    labelKey: "integrations.tab.dsh",
    state: "unknown",
  });

  // Once settled, a client the server omitted is genuinely gone.
  const settled = buildOverviewRows(sources({ clients: [], clientsSettled: true }));
  expect(settled.rows).toHaveLength(5);
  expect(settled.rows.some(row => row.hash === "integrations/keys")).toBe(false);
});

test("each row points at its own tab", () => {
  const rows = buildOverviewRows(sources({ clientsSettled: false }));
  expect(rowById(rows, "codex").hash).toBe("integrations/codex");
  expect(rowById(rows, "claude").hash).toBe("claude/code");
  expect(rowById(rows, "claudeDesktop").hash).toBe("claude/desktop");
  expect(rowById(rows, "grok").hash).toBe("integrations/grok");
  expect(rowById(rows, "hermes").hash).toBe("integrations/hermes");
  expect(rowById(rows, "omp").hash).toBe("integrations/omp");
  expect(rowById(rows, "dsh").hash).toBe("integrations/dsh");
});

test.each(["modified", "conflict"] as const)("a Claude that is switched on and %s keeps its switch on", unifiedState => {
  const claude = codexNative({ clientId: "claude", state: unifiedState === "modified" ? "stale" : "conflict", unifiedState });
  const row = rowById(buildOverviewRows(sources({ native: [claude], claude: { enabled: true } })), "claude");
  expect(row).toMatchObject({ state: unifiedState, toggleOn: true, applied: unifiedState === "modified" });
  const off = rowById(buildOverviewRows(sources({ native: [{ ...claude, desiredEnabled: false }], claude: { enabled: false } })), "claude");
  expect(off.toggleOn).toBe(false);
});

test("the Claude Code switch follows the saved intent while its badge reports the settings file", () => {
  const claude = (unifiedState: NonNullable<NativeStatus["unifiedState"]>, desiredEnabled = true) => {
    const built = buildOverviewRows(sources({
      claude: { enabled: desiredEnabled },
      native: [codexNative({ clientId: "claude", unifiedState, desiredEnabled })],
    }));
    return { row: rowById(built, "claude"), applied: countOverviewRows(built.rows).applied };
  };
  // A click has to switch these off, so the switch must not look off already.
  for (const state of ["on", "modified", "conflict", "recovering", "unavailable"] as const) {
    expect(claude(state).row).toMatchObject({ state, toggleOn: true });
  }
  expect(claude("off", false).row).toMatchObject({ state: "off", toggleOn: false, applied: false });
  // A modified block is still applied and counts as such, as for every other client.
  expect(claude("modified").row.applied).toBe(true);
  expect(claude("modified").applied).toBe(claude("on").applied);
  expect(claude("conflict").row.applied).toBe(false);
});
