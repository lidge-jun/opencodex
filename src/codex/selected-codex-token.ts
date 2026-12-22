import { authorizationCredential } from "../lib/authorization-scheme";

/** The Codex credential a request selected: its bearer token and ChatGPT account id. */
export function selectedCodexToken(headers: Headers): { accessToken: string; chatgptAccountId: string } {
  return {
    accessToken: authorizationCredential(headers) ?? "",
    chatgptAccountId: headers.get("chatgpt-account-id") ?? "",
  };
}
