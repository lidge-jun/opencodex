export const ANTIGRAVITY_RISK_PROVIDER = "google-antigravity";

/** Request-body field that carries the acknowledgement. Only the literal `true` counts. */
export const ANTIGRAVITY_RISK_ACK_FIELD = "acknowledgeAntigravityRisk";

/** CLI flag for non-interactive use. Without it, a CLI that cannot prompt refuses. */
export const ANTIGRAVITY_RISK_CLI_FLAG = "--accept-antigravity-risk";

/** Machine-readable refusal returned by the management API and printed by the CLI. */
export const ANTIGRAVITY_RISK_REFUSAL_CODE = "antigravity_risk_not_acknowledged";

export const ANTIGRAVITY_TOS_BAN_MESSAGE = "This service has been disabled in this account for violation of Terms of Service.";

export function requiresAntigravityRiskAcknowledgement(provider: string): boolean {
  return provider.trim().toLowerCase() === ANTIGRAVITY_RISK_PROVIDER;
}

export function hasAntigravityRiskAcknowledgement(body: unknown): boolean {
  return typeof body === "object" && body !== null
    && (body as Record<string, unknown>)[ANTIGRAVITY_RISK_ACK_FIELD] === true;
}

/** The API refusal body, shared by every route that can add an Antigravity account. */
export function antigravityRiskRefusalBody(): { error: string; code: typeof ANTIGRAVITY_RISK_REFUSAL_CODE } {
  return {
    error: "Google Antigravity sign-in can get Gemini and Antigravity access disabled on the Google account. Acknowledge the risk in the OpenCodex dashboard, or pass "
      + ANTIGRAVITY_RISK_CLI_FLAG + " to the CLI.",
    code: ANTIGRAVITY_RISK_REFUSAL_CODE,
  };
}

/** Terminal warning shown before every CLI Antigravity sign-in or import, flag or not. */
export const ANTIGRAVITY_RISK_WARNING = [
  "",
  "WARNING: Google may permanently disable Gemini and Antigravity access on the Google account you sign in with.",
  "  The Antigravity login is meant for Google's own Antigravity app. OpenCodex is a third-party",
  "  proxy, and users of third-party tools have reported that access being disabled with:",
  "    \"" + ANTIGRAVITY_TOS_BAN_MESSAGE + "\"",
  "  - The ban applies to the Google account: its Gemini Code Assist and Antigravity access can",
  "    stop everywhere, including in Google's own tools.",
  "  - Getting access back depends on Google's appeal process and is not guaranteed.",
  "  - Use only a separate Google account you can afford to lose. Never use your main, personal,",
  "    school, or work account.",
  "  Safer option: use a Gemini API key (Google AI Studio or Gemini Enterprise Agent Platform)",
  "  instead.",
  "",
].join("\n");

export const ANTIGRAVITY_RISK_PROMPT = "Continue with Google Antigravity and accept the risk? [y/N]: ";

export type AntigravityRiskDecision = "accepted" | "declined" | "noninteractive" | "agent";

export interface AntigravityRiskSeams {
  agentDriven?: () => boolean;
  promptVisible?: () => boolean;
}

export async function resolveAntigravityRiskAcknowledgement(opts: {
  flag: boolean;
  interactive: boolean;
  agentDriven: boolean;
  warn: (text: string) => void;
  ask: (question: string) => Promise<string>;
}): Promise<AntigravityRiskDecision> {
  opts.warn(ANTIGRAVITY_RISK_WARNING);
  if (opts.agentDriven) return "agent";
  if (opts.flag) return "accepted";
  if (!opts.interactive) return "noninteractive";
  let answer: string;
  try {
    answer = await opts.ask(ANTIGRAVITY_RISK_PROMPT);
  } catch {
    return "declined";
  }
  const normalized = answer.trim().toLowerCase();
  return normalized === "y" || normalized === "yes" ? "accepted" : "declined";
}

export function antigravityRiskDecisionMessage(decision: Exclude<AntigravityRiskDecision, "accepted">): string {
  switch (decision) {
    case "agent":
      return "Refusing Google Antigravity (" + ANTIGRAVITY_RISK_REFUSAL_CODE + "): this run is driven by a coding agent or CI runner, "
        + "and only the account owner can accept the risk. Run the command yourself in a terminal, or use the OpenCodex dashboard.";
    case "noninteractive":
      return "Refusing Google Antigravity without acknowledgement (" + ANTIGRAVITY_RISK_REFUSAL_CODE + "): no interactive terminal to confirm. "
        + "Re-run in a terminal, or pass " + ANTIGRAVITY_RISK_CLI_FLAG + " to accept the risk explicitly.";
    case "declined":
      return "Google Antigravity cancelled: the risk was not accepted. Nothing was changed.";
    default: {
      const exhaustive: never = decision;
      return exhaustive;
    }
  }
}
