type OAuthTosRiskLevel = "high" | "elevated";

const HIGH_RISK = new Set(["anthropic", "anthropic2", "google-antigravity", "meta-muse"]);
const ELEVATED_RISK = new Set(["github-copilot", "cursor", "zed"]);
const ANTIGRAVITY_PROVIDER_ID = "google-antigravity";

export function oauthTosRisk(providerId: string): OAuthTosRiskLevel | null {
  const id = providerId.trim().toLowerCase();
  if (HIGH_RISK.has(id)) return "high";
  if (ELEVATED_RISK.has(id)) return "elevated";
  return null;
}

export function oauthTosRiskTitleKey(level: OAuthTosRiskLevel): "oauthTos.highTitle" | "oauthTos.elevatedTitle" {
  switch (level) {
    case "high":
      return "oauthTos.highTitle";
    case "elevated":
      return "oauthTos.elevatedTitle";
    default: {
      const _exhaustive: never = level;
      return _exhaustive;
    }
  }
}

export function oauthTosRiskBodyKey(level: OAuthTosRiskLevel): "oauthTos.highBody" | "oauthTos.elevatedBody" {
  switch (level) {
    case "high":
      return "oauthTos.highBody";
    case "elevated":
      return "oauthTos.elevatedBody";
    default: {
      const _exhaustive: never = level;
      return _exhaustive;
    }
  }
}

type OAuthTosCopyKeys = {
  tone: "warning" | "danger";
  title: "oauthTos.anthropicTitle" | "oauthTos.antigravityTitle" | ReturnType<typeof oauthTosRiskTitleKey>;
  body: "oauthTos.anthropicBody" | "oauthTos.antigravityBody" | ReturnType<typeof oauthTosRiskBodyKey>;
  conditions: "oauthTos.anthropicConditions" | "oauthTos.antigravityConditions" | null;
  saferPath: "oauthTos.anthropicSaferPath" | "oauthTos.antigravitySaferPath" | null;
  acknowledge: "oauthTos.anthropicAcknowledge" | "oauthTos.antigravityAcknowledge" | "oauthTos.acknowledge";
  continue: "oauthTos.anthropicContinue" | "oauthTos.antigravityContinue" | "oauthTos.continue";
};

export function oauthTosCopyKeys(providerId: string, level: OAuthTosRiskLevel): OAuthTosCopyKeys {
  const id = providerId.trim().toLowerCase();
  if (id === "anthropic" || id === "anthropic2") {
    return {
      tone: "warning",
      title: "oauthTos.anthropicTitle",
      body: "oauthTos.anthropicBody",
      conditions: "oauthTos.anthropicConditions",
      saferPath: "oauthTos.anthropicSaferPath",
      acknowledge: "oauthTos.anthropicAcknowledge",
      continue: "oauthTos.anthropicContinue",
    };
  }
  if (id === ANTIGRAVITY_PROVIDER_ID) {
    return {
      tone: "danger",
      title: "oauthTos.antigravityTitle",
      body: "oauthTos.antigravityBody",
      conditions: "oauthTos.antigravityConditions",
      saferPath: "oauthTos.antigravitySaferPath",
      acknowledge: "oauthTos.antigravityAcknowledge",
      continue: "oauthTos.antigravityContinue",
    };
  }
  return {
    tone: "warning",
    title: oauthTosRiskTitleKey(level),
    body: oauthTosRiskBodyKey(level),
    conditions: null,
    saferPath: null,
    acknowledge: "oauthTos.acknowledge",
    continue: "oauthTos.continue",
  };
}

export function oauthRiskAcknowledgementBody(providerId: string, acknowledged: boolean): { acknowledgeAntigravityRisk?: true } {
  return acknowledged && providerId.trim().toLowerCase() === ANTIGRAVITY_PROVIDER_ID
    ? { acknowledgeAntigravityRisk: true }
    : {};
}
