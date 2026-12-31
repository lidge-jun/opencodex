/** The Google sign-in that services share: which client it uses, and that it knows no service itself. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  GoogleAuthError, isGoogleClientId, isGoogleClientSecret, loginWithGoogle, refreshGoogleToken, resolveGoogleClient,
  type GoogleOAuthClient, type GoogleService,
} from "../../src/oauth/google-client";
import { OPENCODEX_GOOGLE_CLIENT, OPENCODEX_GOOGLE_SERVICE_CLIENTS } from "../../src/oauth/opencodex-google-client";
import { ColabFixture, FAKE_BUILT_IN_CLIENT, MARKER, tokenAnswer } from "../helpers/google-colab-fixture";

/** Read before a fixture empties them. */
const shipped = [OPENCODEX_GOOGLE_CLIENT, ...Object.values(OPENCODEX_GOOGLE_SERVICE_CLIENTS)].map(client => ({ ...client }));

const ID = "google-colab";
let google: ColabFixture;

const fakeClient = (name: string): GoogleOAuthClient => ({ clientId: `1-${name}.apps.googleusercontent.com`, clientSecret: `FAKE-${name}-MARKER` });

function setVariables(prefix: string, client: Partial<GoogleOAuthClient>): void {
  if (client.clientId !== undefined) process.env[`${prefix}_CLIENT_ID`] = client.clientId;
  if (client.clientSecret !== undefined) process.env[`${prefix}_CLIENT_SECRET`] = client.clientSecret;
}

beforeEach(() => { google = new ColabFixture(); });
afterEach(async () => { await google.dispose(); });

describe("which client is used", () => {
  test("OpenCodex ships either no client or a complete one", () => {
    for (const { clientId, clientSecret } of shipped) {
      expect([clientId === "" || isGoogleClientId(clientId), clientSecret === "" || isGoogleClientSecret(clientSecret)]).toEqual([true, true]);
      expect(clientId === "").toBe(clientSecret === "");
    }
  });

  test("the imported one, then the service's own, then the common one, each overridable by variables", () => {
    expect(resolveGoogleClient(ID, null)).toEqual({ source: "none", client: null });
    google.shipClient();
    expect(resolveGoogleClient(ID, null)).toEqual({ source: "built_in", client: FAKE_BUILT_IN_CLIENT });
    setVariables("OPENCODEX_GOOGLE", fakeClient("common"));
    expect(resolveGoogleClient(ID, null).client).toEqual(fakeClient("common"));
    OPENCODEX_GOOGLE_SERVICE_CLIENTS[ID] = fakeClient("own");
    expect(resolveGoogleClient(ID, null).client).toEqual(fakeClient("own"));
    setVariables("OPENCODEX_GOOGLE_COLAB", fakeClient("override"));
    expect(resolveGoogleClient(ID, null)).toEqual({ source: "built_in", client: fakeClient("override") });
    expect(resolveGoogleClient(ID, fakeClient("mine"))).toEqual({ source: "imported", client: fakeClient("mine") });
    // The clients of one service are nothing to another.
    expect(resolveGoogleClient("other-service", null).client).toEqual(fakeClient("common"));
  });

  test("half a pair or a malformed value counts as absent", () => {
    google.shipClient();
    for (const broken of [{ clientId: fakeClient("half").clientId }, { clientId: "not-a-client", clientSecret: "x" }, { clientId: fakeClient("half").clientId, clientSecret: "two words" }]) {
      setVariables("OPENCODEX_GOOGLE", broken);
      expect(resolveGoogleClient(ID, null).client).toEqual(FAKE_BUILT_IN_CLIENT);
    }
  });
});

describe("a second service", () => {
  const scope = "https://www.googleapis.com/auth/made-up";
  const service: GoogleService = {
    id: "made-up", name: "Made-up Service", scopes: [scope],
    texts: { instructions: "Made-up instructions.", clientMissing: "Made-up client missing.", clientUnreadable: "Made-up client unreadable." },
    importedClient: () => null,
  };

  async function signIn(): Promise<{ asked: URLSearchParams; instructions?: string }> {
    let asked = new URLSearchParams();
    let shown: string | undefined;
    await loginWithGoogle(service, {
      onAuth: ({ url, instructions }) => { asked = new URL(url).searchParams; shown = instructions; google.answerBrowser(new URL(url)); },
    });
    return { asked, instructions: shown };
  }

  async function failure(run: Promise<unknown>): Promise<GoogleAuthError> {
    const error = await run.then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(GoogleAuthError);
    return error as GoogleAuthError;
  }

  test("signs in and renews with its own client, scopes and texts", async () => {
    expect((await failure(signIn())).publicMessage).toBe("Made-up client missing.");
    google.shipClient();
    OPENCODEX_GOOGLE_SERVICE_CLIENTS["made-up"] = fakeClient("own");
    google.token = () => tokenAnswer("one", { scope: `openid ${scope}` });
    const { asked, instructions } = await signIn();
    expect(asked.get("scope")).toBe(`openid email ${scope}`);
    expect(instructions).toBe("Made-up instructions.");
    expect(await refreshGoogleToken(service, "FAKE-STORED-MARKER")).toMatchObject({ access: "FAKE-ACCESS-one-MARKER" });
    expect(google.calls.map(call => call.form.client_id)).toEqual([fakeClient("own").clientId, fakeClient("own").clientId]);

    // The Colab scope that this answer names is not what this service asked for.
    google.token = () => tokenAnswer("two");
    const refused = await failure(signIn());
    expect(refused).toMatchObject({ kind: "scope-missing", publicMessage: expect.stringContaining("Made-up Service") });
  });

  test("a refusal names its command, and a changed message is not what callers show", async () => {
    google.shipClient();
    google.token = () => Response.json({ error: "invalid_grant", error_description: MARKER }, { status: 400 });
    const error = await failure(refreshGoogleToken(service, "FAKE-STORED-MARKER"));
    error.message = MARKER;
    expect(error.publicMessage).toBe("Google refused the Made-up Service sign-in. (HTTP 400, invalid_grant) The sign-in expired or was withdrawn. Sign in again with: ocx login made-up");
  });
});
