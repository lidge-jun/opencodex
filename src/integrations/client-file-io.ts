import type { IntegrationIO } from "./config-io";
import { createGeminiCliIO } from "./gemini-cli-io";
import { createGithubCopilotAppIO } from "./github-copilot-app-io";
import type { IntegrationClientId } from "./registry";

/** The file as the writer sees it, for a client whose target is not simply the text of one file. */
export function clientFileIO(clientId: IntegrationClientId, io: IntegrationIO, configPath: string, env?: NodeJS.ProcessEnv): IntegrationIO {
  if (clientId === "github-copilot-app") return createGithubCopilotAppIO(io, configPath);
  if (clientId === "gemini-cli") return createGeminiCliIO(io, configPath, env);
  return io;
}
