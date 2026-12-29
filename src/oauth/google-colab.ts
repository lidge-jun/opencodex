/** What the shared Google sign-in needs to know about Google Colab. The rest is `google-client.ts`. */
import { ColabSettingsError, prepareColabGrant, readColabClient, readColabRenewalClient } from "../colab/state";
import { GOOGLE_COLAB_PROVIDER_ID } from "../providers/login-only";
import { GoogleAuthError, loginWithGoogle, refreshGoogleToken, type GoogleService } from "./google-client";
import type { ReportRotatedToken } from "./credential-protocol/exchange";
import type { OAuthController, OAuthCredentials } from "./types";

const COLAB: GoogleService = {
  id: GOOGLE_COLAB_PROVIDER_ID,
  name: "Google Colab",
  scopes: ["https://www.googleapis.com/auth/colaboratory"],
  texts: {
    instructions: "Choose the Google account whose Colab plan you want to use and allow Colab access. Paste the redirect URL or code here if asked.",
    clientMissing: "Google Colab needs a Google client first. See the steps with: ocx colab setup",
    clientUnreadable: "The stored Google client could not be read. See the reason with: ocx colab status",
  },
  importedClient: () => readable(readColabClient),
  prepareGrant: client => readable(() => prepareColabGrant(client)),
};

function readable<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof ColabSettingsError) throw new GoogleAuthError(COLAB, "client-unreadable");
    throw error;
  }
}

export function loginGoogleColab(ctrl: OAuthController): Promise<OAuthCredentials> {
  return loginWithGoogle(COLAB, ctrl);
}

export function refreshGoogleColabToken(refreshToken: string, signal?: AbortSignal, onRotated?: ReportRotatedToken): Promise<OAuthCredentials> {
  return refreshGoogleToken({ ...COLAB, importedClient: () => readable(readColabRenewalClient) }, refreshToken, signal, onRotated);
}
