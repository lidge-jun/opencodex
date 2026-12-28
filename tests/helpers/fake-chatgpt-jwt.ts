export function fakeChatGptJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.fakesig`;
}

/** An access token as ChatGPT issues it for a pool login: naming the workspace it belongs to. */
export function withWorkspaceClaim(accessToken: string, chatgptAccountId: string): string {
  const parts = accessToken.split(".");
  const payload = parts.length === 3 ? JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) : { jti: accessToken };
  const namespace = "https://api.openai.com/auth";
  return fakeChatGptJwt({ ...payload, [namespace]: { ...payload[namespace], chatgpt_account_id: chatgptAccountId } });
}
