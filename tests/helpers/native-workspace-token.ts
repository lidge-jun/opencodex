/** Synthetic credentials reproduce Codex retaining an ID token across a workspace rollover. */
export function workspaceToken(account: string, plan: string, user = "same-user", subject = "same-subject", email = "main@example.test") {
  return `header.${Buffer.from(JSON.stringify({ sub: subject, exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: account, chatgpt_user_id: user, user_id: user, chatgpt_plan_type: plan },
    "https://api.openai.com/profile": { email },
  })).toString("base64url")}.fake`;
}
