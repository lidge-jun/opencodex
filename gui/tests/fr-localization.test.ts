import { describe, expect, test } from "bun:test";
import { formatResetFuture } from "../src/components/QuotaBars";
import { formatUptime } from "../src/formatUptime";
import type { TKey } from "../src/i18n";
import { DICTS, LOCALES } from "../src/i18n/shared";
import { labSupplement } from "../src/i18n/lab-translations";
import { ROUTING_COMPATIBILITY_FIELD_LABELS } from "../src/i18n/routing-compatibility-labels";
import { visionReasoningLabel } from "../src/i18n/vision-reasoning-labels";
import { formatCreditDate, formatCreditDateTime } from "../src/intl-formatters";
import { formatCreatedDate } from "../src/pages/api-keys-utils";
import { statusCodeInfo } from "../src/status-codes";

const FR_CATALOG_URL = new URL("../src/i18n/fr.ts", import.meta.url);
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

/**
 * A value carrying no letters once its placeholders are removed has nothing to translate.
 * An em dash, a unit symbol and "{position} / {total}" are identical in every locale by
 * construction, so matching English is evidence of nothing. Deriving that from the value
 * keeps the allowlist below for real words instead of growing it each time the UI gains
 * another symbol.
 */
function carriesTranslatableWords(value: string): boolean {
  return /\p{L}/u.test(value.replace(/\{[a-zA-Z0-9_]+\}/g, " "));
}

const INTENTIONAL_ENGLISH = new Set<TKey>([
  "remoteLinkDiagnostics.colPort", // "Port" is the same word in French (a network port column).
  "usageV2.remoteLink", // Remote Link is the product name.
  "nav.claude", // Product name.
  "acctTable.pool.gemini", // Quota pool named after the product.
  "acctTable.pool.claudeGpt", // Quota pool named after the products.
  "acctTable.pool.argon", // Quota pool name used by the Antigravity quota API.
  "nav.codexSet", // Product name: the sidebar row reads "Codex" in every locale.
  "codexCliUpdate.tab", // Product name: the Codex CLI tab reads "Codex CLI" in every locale.
  "codexCliUpdate.provNpmGlobal", // "npm (global)": the tool name plus a word French spells the same.
  "codexCliUpdate.fieldNode", // Product name: Node.js.
  "kiroLogin.iam", // AWS product name, retained in the original spelling.
  // The vendor name, and the Pool 2 label that de and pt also keep: "pool" is the French UI term here.
  "sidecar.poolA",
  "sidecar.poolB",
  "provider.name.anthropic2",
  // A token count ("200k") reads the same in French; the 1M choice carries the translated "par défaut".
  "claude.contextAccounting200k",
  // Units, symbols, protocol values, machine labels, and product names.
  "integrations.cursor.noControl",
  "uptime.hour",
  "uptime.second",
  "quotaLive.unit", // The SI symbol for seconds, "s" in French too.
  // "auto" is the same word in French, and it labels a machine-derived alias source rather
  // than prose. Translating it would invent a difference the UI does not have.
  "models.aliasAuto",
  // "Zoom" is the ordinary French word for page zoom too.
  "zoom.label",
  // "Actions" is the ordinary French word for a row's action column, read only by screen readers.
  "api.colActions",
  // The GOAT product name, which the plan's 060 key table gives as "GOAT" in every locale.
  "remoteLink.child.kind.goat",
  "common.github",
  // Product names and ordinary French words whose correct spelling is identical to English.
  "remote.pairingCommandWindows",
  "remote.sessions",
  "remote.prompt",
  // A filename and a product name. "AGENTS.md" is the literal file Codex reads,
  // and translating "Plugins" would invent a difference French does not have.
  "codexSet.layer.agents-md",
  "codexSet.layer.plugins",
  // "{position} / {total}" is punctuation and two placeholders - no words to
  // translate. A French-specific variant would have to invent a difference.
  "codexSet.custom.navPosition",
  // Same string, same reason, in the base-variant picker. Listing it here rather
  // than writing a French spelling of "1 / 2" keeps the check meaningful for keys
  // that really do carry prose.
  "codexSet.base.position",
  // "Instructions" is the same word in French. Inventing a synonym to make this
  // check happy would be worse copy for a French reader.
  "codexSet.custom.bodyLabel",
  "common.ok",
  "nav.api",
  "nav.grok",
  "grok.title",
  "claude.pageTitle",
  // A literal Claude Desktop picker model id shown as the input placeholder; model ids are
  // identical in every locale.
  "claudeDesktop.firstParty.bindings.pickerPlaceholder",
  "claudeDesktop.title",
  "dash.backendAnthropic",
  "dash.backendOpenAI",
  "api.protocolResponses",
  "api.protocolChatCompletions",
  "api.protocolMessages",
  "provider.name.commandCodeAuth",
  "provider.name.commandCodeApi",
  "provider.name.orcaRouterApi",
  "provider.name.volcengine",
  "provider.name.volcengineCodingPlan",
  "provider.name.volcengineAgentPlan",
  "routing.unavailable",
  "routing.analyticsP50",
  "routing.analyticsP95",
  "routing.analyticsP99",
  "dash.mem.arrayBuffers",
  "dash.mem.perHour",
  "dash.shadowCallOriginal",
  "dash.backendAuto",
  "dash.updateVersionTransition",
  "prov.accountId",
  "models.shadowCallOriginal",
  // One-glyph marker plus a model id in a narrow column; the meaning lives in the translated
  // tooltip (`logs.badge.interceptedHelperTitle`), not in the glyph.
  "logs.badge.interceptedHelper",
  "models.v2Mode_v1",
  "models.v2Mode_default",
  "models.v2Mode_v2",
  "logs.filter.surface.claude",
  "logs.filter.surface.codex",
  "logs.filter.surface.grok",
  "logs.badge.claude",
  "logs.badge.grok",
  "logs.col.estimatedCost",
  "logs.detail.ttft",
  "storage.card.home",
  "storage.cleanup.preset",
  "modal.badge.oauth",
  "modal.accountsCodexAuthLink",
  "modal.apiKeyTransportBearer",
  "modal.baseUrlPlaceholder",
  "integrations.tab.codex",
  "integrations.tab.orca",
  "integrations.tab.claude",
  "integrations.tab.grok",
  // Product name for the remote hub; French keeps the same word.
  "connection.pairing.hub",
  // Cursor product names and the two field labels Cursor's own gateway form renders in English.
  "integrations.tab.cursor",
  "integrations.cursor.title",
  "integrations.cursor.privateInference",
  "integrations.cursor.baseUrl",
  "integrations.tab.opencode",
  "integrations.tab.pi",
  "integrations.tab.gentleShell", // Product name, retained in the original spelling.
  "integrations.tab.omp",
  "integrations.tab.hermes",
  "integrations.tab.openclaw",
  "integrations.tab.kimi",
  "integrations.tab.gajae",
  "integrations.tab.dsh",
  "integrations.tab.mcode",
  "integrations.tab.zcode",
  "integrations.codex.title",
  "codexAuth.addIdPlaceholder",
  "api.clientConfig.clientOpencode",
  "api.clientConfig.clientPi",
  "api.clientConfig.clientOmp",
  "api.clientConfig.clientHermes",
  "api.clientConfig.clientOpenclaw",
  "api.clientConfig.clientKimi",
  "api.clientConfig.clientGajae",
  "api.clientConfig.clientDsh",
  "api.clientConfig.clientMcode",
  "api.clientConfig.clientZcode",
  "integrations.tab.prime",
  "api.clientConfig.clientPrime",
  "integrations.tab.aside",
  "api.clientConfig.clientAside",
  "integrations.tab.raycast",
  "api.clientConfig.clientRaycast",
  "integrations.tab.omo",
  "api.clientConfig.clientOmo",
  // Cline product name and CLI acronym are intentionally preserved.
  "integrations.tab.cline",
  "api.clientConfig.clientCline",
  "integrations.tab.kilo",
  "api.clientConfig.clientKilo",
  // Command Code is a product name, identical in every locale.
  "integrations.tab.commandcode",
  "api.clientConfig.clientCommandCode",
  // Factory Droid is a product name, identical in every locale.
  "integrations.tab.droid",
  "api.clientConfig.clientDroid",
  // Qoder is a product name, identical in every locale.
  "integrations.tab.qoder",
  "api.clientConfig.clientQoder",
  // Qoder CN and the two WorkBuddy editions are product names too.
  "integrations.tab.qoderCn",
  "integrations.tab.workbuddy",
  "integrations.tab.workbuddyAi",
  // T3 Code is a product name, identical in every locale.
  "integrations.tab.t3code",
  // GitHub Copilot is a product name, identical in every locale.
  "integrations.tab.githubCopilot",
  "api.clientConfig.clientGithubCopilot",
  // Antigravity is a product name, identical in every locale.
  "gatewayClients.tab",
  "api.clientConfig.clientT3code",
  "models.reasoningEffort.minimal",
  "models.reasoningEffort.max",
  "models.reasoningEffort.ultra",
  "pws.pacingRpmUnit",
  "claudeDesktop.family.opus",
  "claudeDesktop.family.fable",
  "claudeDesktop.family.sonnet",
  "claudeDesktop.family.haiku",
  "claudeDesktop.supports1m",
  "claudeDesktop.effort.supported",
  // Correct French words whose spelling is identical to English.
  // "Code" is the same word in French, and the surrounding device-reauth copy already
  // uses it ("code appareil", "Code de l'appareil"). Inventing a different label just
  // to make the strings differ would be worse copy for a French reader.
  "codexAuth.mainReauthCode",
  "routing.exclusions",
  "routing.score",
  "dash.actions",
  "dash.workspace.sections",
  "dash.version",
  "dash.mem.storeTotal",
  "dash.maintenance",
  "prov.port",
  "prov.openaiModeDirect",
  "logs.filter.conversation.label",
  "logs.detail.conversation",
  "debug.streamInjection",
  "storage.trash.col.mode",
  "modal.badge.local",
  // The catalog tab beside the badge, and the same word in French for the same reason:
  // a Local tab labelled anything else would not match the Local badge on its own rows.
  "modal.tab.local",
  "modal.badge.direct",
  "pws.rail.suffixLocal",
  "pws.filterType",
  "pws.type.cloud",
  "pws.type.local",
  "pws.sort.az",
  "pws.sort.za",
  "pws.cell.note",
  "pws.stats.source",
  "pws.col.requests",
  "pws.note",
  "pws.notes",
  "accountPool.strategyQuota",
  "accountPool.priorityNormal",
  "accountPool.priorityOption",
  "api.colSource",
  "api.testSucceeded",
  "cws.count.total",
  // Both labels are ordinary French words with the same spelling and meaning.
  "cws.jev.stats.efforts",
  "cws.jev.stats.total",
  // The TypeSafe decision method is a product name, rendered as written in every locale.
  "cws.jev.backend.typesafe",
  "claudeDesktop.alias",
  "lab.filter.verdict",
  "lab.col.suite",
  "lab.col.verdict",
  "lab.observationCount",
  "lab.verdictCount",
  "lab.detailObservations",
  // "Clients" is the same word in French, and it is the plural noun the
  // Integrations page uses to head its client catalog.
  "integrations.catalog.title",
  // Cost cells are a fixed `$0.1401` / `≥$0.1401` in every locale (the column header is the
  // untranslated `~$`); the templates are pure placeholders on purpose.
  "logs.cost.approximate",
  "logs.cost.lowerBound",
  // Protocol wire names on the Logs protocol path, and the IR acronym beside them.
  "logs.protocol.wire.responses",
  "logs.protocol.wire.chat",
  "logs.protocol.wire.messages",
  "logs.protocol.hop.ir",
  // The consolidation phase's name is the ordinary French noun, spelled exactly as in English.
  // Inventing a synonym would also break the pair with the extract row, whose French label is
  // "Extraction".
  "memoryModels.consolidation",
  // omo and LazyCodex are product names, identical in every locale.
  "integrations.lazycodexRoles.title",
  // "Compression" is the exact ordinary French noun for usage-history compression.
  "storage.ledger.compression",
  // API key policies: "Tokens", "Budgets", "Budget …" and the feminine "Active" (une clé) are the
  // ordinary French words, spelled exactly as in English.
  "apiKeyPolicy.usage.colTokens",
  "apiKeyPolicy.metric.tokens",
  "apiKeyPolicy.budgets.title",
  "apiKeyPolicy.status.active",
  "apiKeyPolicy.list.budget",
  "apiKeyPolicy.list.budgetTokens",
]);

function placeholders(value: string): string[] {
  return [...value.matchAll(PLACEHOLDER_RE)].map(match => match[1]!).sort();
}

describe("French base catalog", () => {
  test("ships one non-empty value for every English key and preserves placeholders", async () => {
    expect(await Bun.file(FR_CATALOG_URL).exists()).toBe(true);
    if (!(await Bun.file(FR_CATALOG_URL).exists())) return;

    const french = (await import("../src/i18n/fr")).fr;
    const english = DICTS.en;

    expect(Object.keys(french).sort()).toEqual(Object.keys(english).sort());
    for (const key of Object.keys(english) as TKey[]) {
      expect(french[key].trim().length, key).toBeGreaterThan(0);
      expect(placeholders(french[key]), key).toEqual(placeholders(english[key]));
    }
  });

  test("does not ship accidental English values", async () => {
    expect(await Bun.file(FR_CATALOG_URL).exists()).toBe(true);
    if (!(await Bun.file(FR_CATALOG_URL).exists())) return;

    const french = (await import("../src/i18n/fr")).fr;
    const accidental = (Object.keys(DICTS.en) as TKey[]).filter(key =>
      french[key] === DICTS.en[key]
      && !INTENTIONAL_ENGLISH.has(key)
      && carriesTranslatableWords(String(DICTS.en[key]))
    );

    expect(accidental).toEqual([]);
  });

  test("uses unambiguous copy for abandoning unsaved changes", () => {
    expect(DICTS.fr["common.discard"]).toBe("Abandonner les modifications");
    expect(DICTS.fr["pws.discardSettings"]).toBe("Abandonner les modifications");
  });

  test("registers Français with the French HTML language tag", () => {
    const frenchLocale = LOCALES.find(locale => locale.code === "fr");
    expect(frenchLocale).toEqual({ code: "fr", htmlLang: "fr" });
    expect(DICTS.fr["lang.nativeName"]).toBe("Français");
  });
});

describe("French auxiliary localization surfaces", () => {
  test("localizes Lab copy and supplements", () => {
    expect(DICTS.fr["lab.title"]).toBe("Laboratoire de compatibilité");
    expect(labSupplement("fr", "artifact.present")).toBe("Présent");
    expect(labSupplement("fr", "selectVerdict", { subject: "sujet-a" })).toContain("sujet-a");
    expect(labSupplement("fr", "community.title")).toBe("Données de la communauté");
    expect(labSupplement("fr", "community.notLocalVerdict")).toContain("verdict local");
    expect(labSupplement("fr", "community.bundles")).toBe("Lots");
    expect(labSupplement("fr", "community.activeRecords")).toBe("Enregistrements actifs");
    expect(labSupplement("fr", "community.revokedRecords")).toBe("Enregistrements révoqués");
  });

  test("localizes specific and generic HTTP errors", () => {
    expect(statusCodeInfo(401, "fr")).toEqual({
      label: "Non autorisé",
      description: expect.stringContaining("identifiants"),
    });
    expect(statusCodeInfo(418, "fr")?.label).toBe("Erreur de requête");
    expect(statusCodeInfo(599, "fr")?.label).toBe("Erreur du serveur ou du fournisseur en amont");
    expect(statusCodeInfo(401, "fr-CA")?.label).toBe("Non autorisé");
  });

  test("localizes reasoning and routing compatibility labels", () => {
    expect(visionReasoningLabel("fr", "xhigh")).toBe("Très élevé");
    expect(ROUTING_COMPATIBILITY_FIELD_LABELS.fr).toEqual({
      maxEvidenceAgeMs: "Âge maximal des preuves (ms)",
      unknownEvidence: "Preuves inconnues",
      degradedEvidence: "Preuves dégradées",
    });
  });

  test("uses French date, time, and duration formatting", () => {
    const iso = "2026-07-31T12:34:56Z";
    const date = new Date(iso);
    const expectedDate = new Intl.DateTimeFormat("fr-FR", {
      month: "short",
      day: "numeric",
      year: "numeric",
    }).format(date);
    const expectedDateTime = new Intl.DateTimeFormat("fr-FR", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "shortOffset",
    }).format(date);

    expect(formatCreditDate(iso, "fr-FR")).toBe(expectedDate);
    expect(formatCreditDateTime(iso, "fr-FR")).toBe(expectedDateTime);
    expect(formatCreatedDate(iso, "fr-FR")).toBe(date.toLocaleDateString("fr-FR"));
    expect(formatUptime(90060, "fr")).toBe("1j 1h");

    const t = (key: TKey, vars?: Record<string, string | number>) => {
      let value = DICTS.fr[key];
      for (const [name, replacement] of Object.entries(vars ?? {})) {
        value = value.replaceAll(`{${name}}`, String(replacement));
      }
      return value;
    };
    expect(formatResetFuture(
      Date.UTC(2026, 6, 31, 12, 34),
      t,
      "fr",
      Date.UTC(2026, 6, 31, 10, 34),
    )).toBe("Réinitialisation dans 2\u202fh");
  });
});
