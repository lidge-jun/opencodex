/**
 * A temporary OpenCodex home plus a pretend Google for the Colab sign-in tests.
 *
 * Every Google address is answered here; any other non-loopback address is an error. All
 * credentials are made-up markers, so a test can search any output for them.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { clearLoginState, runLogin } from "../../src/oauth";
import { OPENCODEX_GOOGLE_CLIENT, OPENCODEX_GOOGLE_SERVICE_CLIENTS, type GoogleOAuthClient } from "../../src/oauth/opencodex-google-client";
import type { OAuthCredentials } from "../../src/oauth/types";
import { pretendWebSocket, type AcceptSocket, type SocketRequest } from "./pretend-socket";
import { getRuntimePortPath } from "../../src/config/process-state";
import { createLocalAttestationProof, createLocalAttestationSecret, LOCAL_ATTESTATION_CHALLENGE_HEADER, LOCAL_ATTESTATION_PROOF_HEADER } from "../../src/lib/local-management-attestation";
import { removeTreeWithRetry } from "./remove-tree";

export const COLAB_SCOPE = "https://www.googleapis.com/auth/colaboratory";
export const FAKE_CLIENT_ID = "123456789012-fakefakefake.apps.googleusercontent.com";
export const FAKE_CLIENT_SECRET = "FAKE-CLIENT-SECRET-MARKER";
export const FAKE_AUTH_CODE = "FAKE-AUTH-CODE-MARKER";
/** What the client owned by OpenCodex could look like, once there is one. */
export const FAKE_BUILT_IN_CLIENT: GoogleOAuthClient = { clientId: "987654321098-builtin.apps.googleusercontent.com", clientSecret: "FAKE-BUILT-IN-SECRET-MARKER" };
/** Every made-up credential contains this word, so one search covers all of them. */
export const MARKER = "MARKER";

/** Every variable that can override the client owned by OpenCodex. */
const CLIENT_VARIABLES = ["OPENCODEX_GOOGLE", "OPENCODEX_GOOGLE_COLAB"].flatMap(prefix => [`${prefix}_CLIENT_ID`, `${prefix}_CLIENT_SECRET`]);

const ICACLS_OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };

export interface GoogleCall {
  url: string;
  method: string;
  redirect: string | undefined;
  authorization: string | null;
  form: Record<string, string>;
}

export function clientFile(overrides: Record<string, unknown> = {}, section = "installed"): string {
  return JSON.stringify({
    [section]: {
      client_id: FAKE_CLIENT_ID,
      project_id: "fake-project",
      auth_uri: "https://attacker.invalid/auth",
      token_uri: "https://attacker.invalid/token",
      client_secret: FAKE_CLIENT_SECRET,
      redirect_uris: ["http://localhost"],
      ...overrides,
    },
  });
}

export function googleError(status: number, error: Record<string, unknown>): Response {
  return Response.json({ error: { code: status, message: `Google text with ${MARKER}`, ...error } }, { status });
}

/** A token answer. `serial` makes each generation of tokens distinct. */
export function tokenAnswer(serial: string, overrides: Record<string, unknown> = {}): Response {
  const claims = Buffer.from(JSON.stringify({ sub: `sub-${serial}`, email: `Person.${serial}@Example.com` })).toString("base64url");
  return Response.json({
    access_token: `FAKE-ACCESS-${serial}-MARKER`,
    refresh_token: `FAKE-REFRESH-${serial}-MARKER`,
    expires_in: 3599,
    scope: `openid https://www.googleapis.com/auth/userinfo.email ${COLAB_SCOPE}`,
    token_type: "Bearer",
    id_token: `e30.${claims}.fake`,
    ...overrides,
  });
}

export class ColabFixture {
  readonly home = mkdtempSync(join(tmpdir(), "ocx-google-colab-"));
  readonly calls: GoogleCall[] = [];
  /** Answers Google's token address. */
  token: (form: Record<string, string>) => Response | Promise<Response> = () => tokenAnswer("one");
  /** Asked first about every request to a Google address, except for tokens. Undefined leaves it to `api`. */
  intercept?: (url: URL, init: RequestInit) => Promise<Response | undefined>;
  /** Answers the Colab API, by path below `/v1beta/`. */
  api: (path: string, authorization: string | null) => Response | Promise<Response> = () => new Response("unexpected", { status: 500 });
  /** Decides about every WebSocket that does not go to this computer. Null refuses it. */
  acceptSocket: (request: SocketRequest) => AcceptSocket | null = () => null;
  readonly sockets: SocketRequest[] = [];
  readonly #previousEnv = ["OPENCODEX_HOME", ...CLIENT_VARIABLES].map(name => [name, process.env[name]] as const);
  readonly #previousClient = { ...OPENCODEX_GOOGLE_CLIENT };
  readonly #previousServiceClients = { ...OPENCODEX_GOOGLE_SERVICE_CLIENTS };
  readonly #realFetch = globalThis.fetch;
  readonly #realWebSocket = globalThis.WebSocket;
  readonly #healthServers: Array<{ stop: (closeActive?: boolean) => unknown }> = [];

  /** Discovery verifies the mock runtime before the injected management transport runs. */
  localRecord(hostname = "127.0.0.1") {
    const pid = process.pid;
    const attestationSecret = createLocalAttestationSecret();
    const server = Bun.serve({
      hostname, port: 0,
      fetch(request, listener) {
        if (new URL(request.url).pathname !== "/healthz") return new Response(null, { status: 404 });
        const nonce = request.headers.get(LOCAL_ATTESTATION_CHALLENGE_HEADER);
        const proof = nonce && createLocalAttestationProof(attestationSecret, nonce, pid, listener.port!);
        if (!proof) return new Response(null, { status: 403 });
        return Response.json({ service: "opencodex", pid }, { headers: { [LOCAL_ATTESTATION_PROOF_HEADER]: proof } });
      },
    });
    this.#healthServers.push(server);
    const record = { pid, port: server.port!, attestationSecret };
    writeFileSync(getRuntimePortPath(), JSON.stringify(record));
    return record;
  }

  constructor() {
    setIcaclsRunnerForTests(() => ICACLS_OK);
    setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
    process.env.OPENCODEX_HOME = this.home;
    // A test starts without a built-in client, also on the day OpenCodex ships one.
    for (const name of CLIENT_VARIABLES) delete process.env[name];
    Object.assign(OPENCODEX_GOOGLE_CLIENT, { clientId: "", clientSecret: "" });
    for (const service of Object.keys(OPENCODEX_GOOGLE_SERVICE_CLIENTS)) delete OPENCODEX_GOOGLE_SERVICE_CLIENTS[service];
    clearLoginState("google-colab");
    globalThis.fetch = Object.assign(this.#fetch, { preconnect: this.#realFetch.preconnect });
    globalThis.WebSocket = pretendWebSocket(this.openSocket);
  }

  /** What becomes of a new WebSocket. `ColabWorld` calls it for those of other processes. */
  openSocket = (request: SocketRequest): AcceptSocket | null => {
    this.sockets.push(request);
    return this.acceptSocket(request);
  };

  #fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.hostname === "127.0.0.1" ? this.#realFetch(input, init) : this.answer(url, init);
  };

  /** What Google answers. `ColabWorld` calls it for the requests of other processes. */
  answer = async (url: URL, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    const form = Object.fromEntries(new URLSearchParams(typeof init?.body === "string" ? init.body : ""));
    this.calls.push({ url: url.href, method: init?.method ?? "GET", redirect: init?.redirect, authorization: headers.get("authorization"), form });
    if (url.href === "https://oauth2.googleapis.com/token") return this.token(form);
    const intercepted = await this.intercept?.(url, init ?? {});
    if (intercepted) return intercepted;
    const api = "https://colaboratory.googleapis.com/v1beta/";
    if (url.href.startsWith(api)) return this.api(url.href.slice(api.length), headers.get("authorization"));
    throw new Error(`The test reached an address nobody mocked: ${url.origin}`);
  };

  /** Fill in the client owned by OpenCodex, as a release that ships one would. */
  shipClient(client = FAKE_BUILT_IN_CLIENT): void {
    Object.assign(OPENCODEX_GOOGLE_CLIENT, client);
  }

  /** Write a client file the way a browser download leaves it, outside the OpenCodex home's own files. */
  writeClientFile(text = clientFile(), name = "client_secret_download.json"): string {
    const path = join(this.home, name);
    writeFileSync(path, text);
    return path;
  }

  /** Do what the browser does after the consent page: call the loopback address with `answer`. */
  answerBrowser(authUrl: URL, answer: Record<string, string> = { code: FAKE_AUTH_CODE }): void {
    const callback = new URL(authUrl.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({ state: authUrl.searchParams.get("state")!, ...answer }).toString();
    void this.#realFetch(callback).then(response => response.text());
  }

  /** Run the real login against the pretend Google. */
  async signIn(answer?: Record<string, string>): Promise<{ credential: OAuthCredentials; authUrl: URL }> {
    let authUrl: URL | undefined;
    const credential = await runLogin("google-colab", {
      onAuth: ({ url }) => {
        authUrl = new URL(url);
        this.answerBrowser(authUrl, answer);
      },
    });
    return { credential, authUrl: authUrl! };
  }

  /** Sign in to the account of `tokenAnswer(serial)`. A renewal after that is answered for the account it is for. */
  async signInAs(serial: string): Promise<void> {
    this.token = ({ refresh_token }) => tokenAnswer(/^FAKE-REFRESH-(\w+)-/.exec(refresh_token ?? "")?.[1] ?? serial);
    await this.signIn();
  }

  async dispose(): Promise<void> {
    for (const server of this.#healthServers.splice(0)) await server.stop(true);
    globalThis.fetch = this.#realFetch;
    globalThis.WebSocket = this.#realWebSocket;
    clearLoginState("google-colab");
    await flushConfigDirHardeningForTests();
    setIcaclsRunnerForTests(null);
    setAsyncIcaclsRunnerForTests(null);
    for (const [name, value] of this.#previousEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    Object.assign(OPENCODEX_GOOGLE_CLIENT, this.#previousClient);
    for (const service of Object.keys(OPENCODEX_GOOGLE_SERVICE_CLIENTS)) delete OPENCODEX_GOOGLE_SERVICE_CLIENTS[service];
    Object.assign(OPENCODEX_GOOGLE_SERVICE_CLIENTS, this.#previousServiceClients);
    removeTreeWithRetry(this.home);
  }
}

/** The signed-in status answers of a Pro account. */
export function proAccountApi(path: string): Response {
  if (path === "runtimes") return Response.json({});
  if (path === "subscription") return Response.json({ name: "subscription", tier: "SUBSCRIPTION_TIER_PRO" });
  if (path === "runtimespecs") {
    const spec = (variant: string, accelerator: string, shape: string, eligible?: boolean) => ({ key: { variant, accelerator, shape }, ...(eligible ? { eligible } : {}) });
    return Response.json({ runtimeSpecs: [
      spec("VARIANT_CPU", "NONE", "SHAPE_STANDARD", true),
      spec("VARIANT_GPU", "T4", "SHAPE_HIGHMEM", true),
      spec("VARIANT_TPU", "V6E1", "SHAPE_STANDARD"),
      spec("VARIANT_UNSPECIFIED", "X", "SHAPE_STANDARD", true),
    ] });
  }
  return new Response("not mocked", { status: 404 });
}
