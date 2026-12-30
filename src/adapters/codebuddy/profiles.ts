import { clearCodingAgentBinaryCache, type CodingAgentProviderProfile } from "../coding-agent/profile";

/**
 * Region-isolated profiles for the official CodeBuddy Code CLI. CodeBuddy Global and CodeBuddy CN are
 * SEPARATE credential destinations (§五/§十四/§十六).
 */
export interface CodeBuddyProfile extends CodingAgentProviderProfile {
  family: "codebuddy";
  /** Required for this family: the CLI is driven with a vendor API key. */
  tokenEnv: string;
  /** Official `CODEBUDDY_INTERNET_ENVIRONMENT` value for this region. */
  internetEnvironment: "public" | "internal";
}

export const CODEBUDDY_GLOBAL_PROFILE: CodeBuddyProfile = {
  providerId: "codebuddy",
  family: "codebuddy",
  region: "global",
  label: "CodeBuddy",
  internetEnvironment: "public",
  canonicalBaseUrl: "https://www.codebuddy.ai",
  binaryCandidates: ["codebuddy", "cbc", "codebuddy-code"],
  tokenEnv: "CODEBUDDY_API_KEY",
  installHint: "npm install -g @tencent-ai/codebuddy-code",
  documentationUrl: "https://www.codebuddy.ai/docs/cli/headless",
};

export const CODEBUDDY_CN_PROFILE: CodeBuddyProfile = {
  providerId: "codebuddy-cn",
  family: "codebuddy",
  region: "cn",
  label: "CodeBuddy CN",
  internetEnvironment: "internal",
  canonicalBaseUrl: "https://www.codebuddy.cn",
  binaryCandidates: ["codebuddy", "cbc", "codebuddy-code"],
  tokenEnv: "CODEBUDDY_API_KEY",
  installHint: "npm install -g @tencent-ai/codebuddy-code",
  documentationUrl: "https://www.codebuddy.cn/docs/cli/headless",
};

export const CODEBUDDY_PROFILES: readonly CodeBuddyProfile[] = [CODEBUDDY_GLOBAL_PROFILE, CODEBUDDY_CN_PROFILE];

/** Binary-discovery cache is shared across coding-agent families; re-exported for test isolation. */
export const clearCodeBuddyBinaryCache = clearCodingAgentBinaryCache;
