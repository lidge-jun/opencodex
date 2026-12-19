import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Notice } from "../ui";
import { readUsageMetadata, type UsageReadMetadata } from "../usage-summary-resource";
import { useI18n, LOCALES } from "../i18n/shared";
import { formatProviderDisplayName } from "../provider-icons";
import { readJsonIfOk, readJsonOrThrow } from "../fetch-json";
import { isConnectedRuntime } from "../api-targets";
import {
  classifyExternalModel,
  externalModelId,
  type ExternalModelRow,
  type GatewayInboundProtocol,
} from "../api-access-models";
import { readSessionListCacheEntry, writeSessionListCacheEntry } from "../session-list-cache";
import { createBoundedFetch } from "../bounded-fetch";
import { invalidateClientResource, setClientResourceData, useClientResource } from "../client-resource";
import { useDataSurface } from "../data-surface";
import { DataSurfaceSkeleton } from "../components/data-surface";
import { useKeyDisclosure } from "../use-key-disclosure";
import ApiKeysWorkspace from "../components/apikeys-workspace/ApiKeysWorkspace";
import {
  DEFAULT_ENDPOINTS,
  deriveApiEndpoints,
  isApiAuthMatrix,
  isApiKeyUsage,
  isAudioApiInfo,
  parseApiSurfaces,
  type ApiEndpointInfo,
  type ApiSurfacesInfo,
  type ApiAuthMatrixRow,
  type ApiKeyEntry,
  type ApiKeyPolicyPatch,
  type ApiKeyPolicySaveResult,
  type ModelTestResult,
  type ModelTests,
  type RevealKeyResult,
} from "./api-keys-utils";

interface KeysResponse extends UsageReadMetadata {
  // `usage` is optional on the wire only so a malformed payload lands in
  // fetchKeys' validator rather than at the type boundary. A row without it is
  // rejected, not defaulted: zeroes would assert "never used" about data we
  // could not read.
  keys?: Array<Omit<ApiKeyEntry, "usage"> & { usage?: ApiKeyEntry["usage"] }>;
  attributionSince?: string;
  historyTruncated?: boolean;
  budgetHistory?: unknown;
  authMatrix?: unknown;
  endpoint?: string;
  baseUrl?: string;
  responsesEndpoint?: string;
  chatCompletionsEndpoint?: string;
  messagesEndpoint?: string;
  modelsEndpoint?: string;
  geminiModelsEndpoint?: string;
  claudeCodeEnabled?: boolean;
  surfaces?: unknown;
  audio?: unknown;
}

interface CreateKeyResponse {
  key?: unknown;
}

interface StartRotationResponse extends CreateKeyResponse {
  rotationId?: unknown;
}

type CachedKeysShape = UsageReadMetadata & {
  keys: ApiKeyEntry[];
  endpoints: ApiEndpointInfo;
  claudeCodeEnabled: boolean;
  /** Absent when the server predates API surface settings. */
  surfaces?: ApiSurfacesInfo;
  /** Dataset-level: absent means nothing is attributable yet, which is a
   *  different statement from a key whose counters are zero. */
  attributionSince?: string;
  historyTruncated?: boolean;
  /** Whether budget consumption covers the whole history; absent until a budget exists. */
  budgetHistory?: "complete" | "importing" | "incomplete";
  authMatrix: ApiAuthMatrixRow[];
};

const EMPTY_MODELS: ExternalModelRow[] = [];

/** Delete and rename hold the detail pane's navigation lock while in flight,
 *  so they cannot be allowed to hang forever. Generous enough that a slow but
 *  live proxy still lands, short enough that a dead socket gives the UI back. */
const MUTATION_TIMEOUT_MS = 15_000;

/** How often the key list is read again while the server counts earlier usage into new budgets. */
const BUDGET_HISTORY_POLL_MS = 2_000;

/** Seed copyable endpoints only when apiBase has a usable origin/host. */
function seedEndpointsFromApiBase(apiBase: string): ApiEndpointInfo {
  const trimmed = apiBase.replace(/\/$/, "");
  if (!trimmed) return DEFAULT_ENDPOINTS;
  try {
    const url = new URL(trimmed);
    if (!url.host) return DEFAULT_ENDPOINTS;
    return deriveApiEndpoints(`${trimmed}/v1/responses`);
  } catch {
    return DEFAULT_ENDPOINTS;
  }
}

/** Session-cache entries get the same scrutiny as a network payload. */
function validCachedKeys(cached: CachedKeysShape | null): CachedKeysShape | null {
  if (!cached || !isApiAuthMatrix(cached.authMatrix)) return null;
  if (!Array.isArray(cached.keys) || cached.keys.some(key => !key || !isApiKeyUsage(key.usage) || !validPendingRotation(key.pendingRotation))) return null;
  if (cached.surfaces !== undefined && !parseApiSurfaces(cached.surfaces)) {
    // Drop an unusable surface record rather than the whole entry: the page falls back to
    // the flat endpoint list until the network answer arrives.
    const { surfaces: _surfaces, ...rest } = cached;
    cached = rest;
  }
  if (cached.endpoints?.audio !== undefined && !isAudioApiInfo(cached.endpoints.audio, cached.endpoints.baseUrl)) {
    const { audio: _audio, ...endpoints } = cached.endpoints;
    return { ...cached, endpoints };
  }
  return cached;
}

function validPendingRotation(value: ApiKeyEntry["pendingRotation"] | unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const pending = value as Record<string, unknown>;
  return typeof pending.id === "string" && !!pending.id
    && typeof pending.createdAt === "string" && !Number.isNaN(Date.parse(pending.createdAt))
    && typeof pending.expiresAt === "string" && !Number.isNaN(Date.parse(pending.expiresAt));
}

/**
 * A key after the server accepted a PATCH. Only the fields that PATCH sent take the server's answer,
 * a field the answer omits being cleared. Every other field stays as last read: sections save
 * concurrently, so an older answer must not undo a field another section saved since. For the same
 * reason `status` is derived from the merged `disabled` and `expiresAt`, never copied from an answer
 * that may predate the other lifecycle save.
 */
function withSavedPolicy(entry: ApiKeyEntry, saved: Partial<ApiKeyEntry>, sent: { id: string; name?: string } & ApiKeyPolicyPatch): ApiKeyEntry {
  const fields = Object.keys(sent).filter(field => field !== "id");
  const next = { ...entry } as unknown as Record<string, unknown>;
  const answer = saved as Record<string, unknown>;
  for (const field of fields) {
    if (answer[field] === undefined) delete next[field];
    else next[field] = answer[field];
  }
  const merged = next as unknown as ApiKeyEntry;
  if (!("disabled" in sent) && !("expiresAt" in sent)) return merged;
  const expired = merged.expiresAt !== undefined && !(Date.parse(merged.expiresAt) > Date.now());
  return { ...merged, status: merged.disabled === true ? "disabled" : expired ? "expired" : "active" };
}

/**
 * `active` gates both resources. As one panel of the Integrations tab strip
 * this stays mounted while hidden — which is what preserves in-progress key
 * drafts — so without the gate a hidden panel would keep polling the catalog
 * behind whatever tab the user is actually looking at.
 */
export default function ApiKeys({ apiBase, active = true }: { apiBase: string; active?: boolean }) {
  const { t, locale } = useI18n();
  const localeTag = LOCALES.find(l => l.code === locale)?.htmlLang;
  // v2: a v1 session entry has no auth matrix, and defaulting that to [] would
  // turn stale client state into an apparently authoritative empty auth table.
  const keysCacheKey = `ocx.apikeys.list.v2:${apiBase}`;
  const modelsCacheKey = `ocx.apikeys.models.v1:${apiBase}`;
  const keysResourceKey = `api-keys:${apiBase}`;
  const modelsResourceKey = `api-models:${apiBase}`;
  // A cache entry is arbitrary parsed JSON. Trusting it would reintroduce exactly
  // what the network path refuses: an empty matrix rendering as an authoritative
  // "no rules" table, or a row without `usage` throwing on first render.
  const cachedKeysEntry = readSessionListCacheEntry<CachedKeysShape>(keysCacheKey);
  const cachedModelsEntry = readSessionListCacheEntry<ExternalModelRow[]>(modelsCacheKey);
  const cachedKeys = validCachedKeys(cachedKeysEntry?.data ?? null);
  const cachedModels = cachedModelsEntry?.data ?? null;
  const currentApiBase = useRef(apiBase);
  useLayoutEffect(() => { currentApiBase.current = apiBase; }, [apiBase]);
  const [hiddenMutationBase, setHiddenMutationBase] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [modelQuery, setModelQuery] = useState("");
  const [copiedModelId, setCopiedModelId] = useState<string | null>(null);
  const [modelTests, setModelTests] = useState<ModelTests>({});
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [rotationSecret, setRotationSecret] = useState<{ id: string; key: string; rotationId: string } | null>(null);
  const [rotationCopied, setRotationCopied] = useState(false);
  const creatingRef = useRef(false);
  const clearDisclosure = useCallback(() => {
    setNewKey(null);
    setCopied(false);
    setRotationSecret(null);
    setRotationCopied(false);
  }, []);
  const disclosure = useKeyDisclosure(apiBase, active, clearDisclosure);

  const fetchKeys = useCallback(async (signal: AbortSignal): Promise<CachedKeysShape> => {
    const res = await fetch(`${apiBase}/api/keys`, { signal });
    const data = await readJsonIfOk<KeysResponse>(res);
    // The auth matrix is server truth; without it the page would have to describe
    // the rules from memory, which is the defect this replaces.
    if (!data || !isApiAuthMatrix(data.authMatrix)) throw new Error(t("api.keysLoadFailed"));
    const rows = data.keys ?? [];
    if (rows.some(key => !isApiKeyUsage(key.usage) || !validPendingRotation(key.pendingRotation))) throw new Error(t("api.keysLoadFailed"));
    const validatedKeys = rows as ApiKeyEntry[];
    const derived = deriveApiEndpoints(data.endpoint ?? "");
    // An older server sends no surfaces; the endpoints panel then keeps its flat list.
    const surfaces = parseApiSurfaces(data.surfaces);
    const next: CachedKeysShape = {
      // Validate rather than coerce. A missing or malformed `usage` used to
      // become zeroes, which says "used zero times" about data we could not
      // read — and every reader downstream would believe it.
      keys: validatedKeys,
      endpoints: {
        baseUrl: data.baseUrl ?? derived.baseUrl,
        responses: data.responsesEndpoint ?? data.endpoint ?? DEFAULT_ENDPOINTS.responses,
        chatCompletions: data.chatCompletionsEndpoint ?? derived.chatCompletions,
        messages: data.messagesEndpoint ?? derived.messages,
        models: data.modelsEndpoint ?? derived.models,
        ...(typeof data.geminiModelsEndpoint === "string" && data.geminiModelsEndpoint
          ? { geminiModels: data.geminiModelsEndpoint } : {}),
        ...(isAudioApiInfo(data.audio, data.baseUrl ?? derived.baseUrl) ? { audio: data.audio } : {}),
      },
      claudeCodeEnabled: data.claudeCodeEnabled !== false,
      ...(surfaces ? { surfaces } : {}),
      ...(data.attributionSince ? { attributionSince: data.attributionSince } : {}),
      ...(data.historyTruncated === true ? { historyTruncated: true } : {}),
      ...(data.budgetHistory === "complete" || data.budgetHistory === "importing" || data.budgetHistory === "incomplete"
        ? { budgetHistory: data.budgetHistory } : {}),
      ...readUsageMetadata(data),
      authMatrix: data.authMatrix,
    };
    // Prefixes only — never the secret key material.
    if (!signal.aborted) writeSessionListCacheEntry(keysCacheKey, next);
    return next;
  }, [apiBase, keysCacheKey, t]);

  const fetchModels = useCallback(async (signal: AbortSignal): Promise<ExternalModelRow[]> => {
    const res = await fetch(`${apiBase}/v1/models`, { signal });
    if (!res.ok) throw new Error(t("api.modelsLoadFailed"));
    const data = await res.json() as unknown;
    const rawRows = Array.isArray(data)
      ? data
      : (typeof data === "object" && data !== null && Array.isArray((data as { data?: unknown }).data)
        ? (data as { data: unknown[] }).data
        : null);
    if (!rawRows) throw new Error(t("api.modelsLoadFailed"));
    const rows = rawRows
      .filter((row): row is { id: string; owned_by?: string; is_combo?: boolean; native_id?: unknown; policy_id?: unknown } => (
        typeof row === "object"
        && row !== null
        && typeof (row as { id?: unknown }).id === "string"
      ))
      .map(row => classifyExternalModel(row))
      .sort((a, b) => externalModelId(a).localeCompare(externalModelId(b)));
    writeSessionListCacheEntry(modelsCacheKey, rows);
    return rows;
  }, [apiBase, modelsCacheKey, t]);

  // Keys and models intentionally remain independent resources: a slow catalog must never
  // block endpoint/key management, and each cache key retains its own session seed.
  const keysResource = useDataSurface<CachedKeysShape>(
    keysResourceKey,
    [apiBase],
    fetchKeys,
    {
      isEmpty: data => data.keys.length === 0,
      initialData: cachedKeys ?? undefined,
      initialDataCachedAt: cachedKeysEntry?.cachedAt ?? null,
      staleAfterMs: 60_000,
      enabled: active,
    },
  );
  const modelsResource = useDataSurface<ExternalModelRow[]>(
    modelsResourceKey,
    [apiBase],
    fetchModels,
    {
      isEmpty: models => models.length === 0,
      initialData: cachedModels ?? undefined,
      initialDataCachedAt: cachedModelsEntry?.cachedAt ?? null,
      staleAfterMs: 60_000,
      enabled: active,
    },
  );
  const keysState = keysResource.state;
  const modelsState = modelsResource.state;
  const keysData = keysState.data ?? cachedKeys;
  // The server counts a key's earlier usage into its first budget in the background. A second
  // subscription re-reads the list until it reports that count complete or incomplete, so the
  // importing notice and the figures it qualifies do not stay as first read.
  useClientResource(keysResourceKey, fetchKeys, {
    enabled: active && keysData?.budgetHistory === "importing",
    pollMs: BUDGET_HISTORY_POLL_MS,
  });
  /** The key list as last rendered, read after an await, when the closure's copy may be stale. */
  const latestKeysData = useRef(keysData);
  useLayoutEffect(() => { latestKeysData.current = keysData; }, [keysData]);
  const models = modelsState.data ?? cachedModels ?? EMPTY_MODELS;
  const keys = keysData?.keys ?? [];
  const endpoints = keysData?.endpoints ?? seedEndpointsFromApiBase(apiBase);
  const claudeCodeEnabled = keysData?.claudeCodeEnabled ?? true;
  const surfaces = keysData?.surfaces;
  const attributionSince = keysData?.attributionSince;
  const historyTruncated = keysData?.historyTruncated === true;
  // `?? []` only ever fires while there is no key data at all — both the network
  // and cache paths reject a payload without a valid matrix, so an empty table
  // can never be presented as the server's answer.
  const authMatrix = keysData?.authMatrix ?? [];
  const refreshKeys = keysResource.refresh;
  const refreshModels = modelsResource.refresh;

  const filteredModels = useMemo(() => {
    const query = modelQuery.trim().toLowerCase();
    if (!query) return models;
    return models.filter(model => {
      const id = externalModelId(model).toLowerCase();
      return id.includes(query)
        || model.displayName.toLowerCase().includes(query)
        || model.provider.toLowerCase().includes(query);
    });
  }, [modelQuery, models]);

  const handleCreate = async (name?: string): Promise<boolean> => {
    const generation = disclosure.generation.current;
    if (creatingRef.current) return false;
    creatingRef.current = true;
    setCreating(true);
    setActionError(null);
    setHiddenMutationBase(null);
    try {
      const effectiveName = name ?? newName;
      const res = await fetch(`${apiBase}/api/keys`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: effectiveName || "default" }),
      });
      if (res.ok) {
        if (currentApiBase.current === apiBase) refreshKeys();
        else invalidateClientResource(keysResourceKey);
      }
      const data = await readJsonOrThrow<CreateKeyResponse>(res, t("api.createFailed"));
      if (!disclosure.current(generation)) {
        setHiddenMutationBase(apiBase);
        return true;
      }
      if (typeof data?.key !== "string" || data.key.length === 0) {
        setActionError(t("api.createFailed"));
        return false;
      }
      setNewKey(data.key);
      setNewName("");
      return true;
    } catch {
      setActionError(t("api.createFailed"));
      return false;
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  /** Resolves true only when the key is really gone, so the pane can stay put
   *  until then instead of navigating away from a failure. Bounded: this call
   *  holds the detail pane's navigation lock, so a connection that never
   *  answers would otherwise strand the rail, Back, and Overview for good. */
  const handleDelete = async (id: string): Promise<boolean> => {
    setActionError(null);
    const bounded = createBoundedFetch(MUTATION_TIMEOUT_MS);
    try {
      const res = await fetch(`${apiBase}/api/keys`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
        signal: bounded.signal,
      });
      if (!res.ok) return false;
      refreshKeys();
      return true;
    } catch {
      // Includes the timeout abort: the key may or may not be gone, so the
      // pane stays open on the row it was about and the next refresh decides.
      return false;
    } finally {
      bounded.clear();
    }
  };

  /** The full key for one row. Read-only, but bounded like the mutations so a
   *  stalled connection releases the cell's pending state. The 401/403 standing
   *  refusal is reported apart from transient failures so the list can offer
   *  the remedy — pairing — instead of a bare "try again". */
  const handleReveal = async (id: string): Promise<RevealKeyResult> => {
    const bounded = createBoundedFetch(MUTATION_TIMEOUT_MS);
    try {
      const res = await fetch(`${apiBase}/api/keys/reveal`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
        signal: bounded.signal,
        cache: "no-store",
      });
      if (res.status === 401 || res.status === 403) return { ok: false, kind: "denied" };
      if (!res.ok) return { ok: false, kind: "failed" };
      const body = await res.json() as { key?: unknown };
      return typeof body.key === "string" && body.key
        ? { ok: true, key: body.key }
        : { ok: false, kind: "failed" };
    } catch {
      return { ok: false, kind: "failed" };
    } finally {
      bounded.clear();
    }
  };

  /** Pessimistic: the name changes on screen only after the server accepts it,
   *  and a failure keeps the draft rather than discarding what was typed.
   *  Bounded for the same reason as delete — it holds the same lock. */
  const handleRename = async (id: string, name: string): Promise<ApiKeyPolicySaveResult> => {
    return handlePatch({ id, name });
  };

  /** One policy edit from a detail section: scope, lifecycle or budgets. Same contract as rename. */
  const handleUpdatePolicy = async (id: string, patch: ApiKeyPolicyPatch): Promise<ApiKeyPolicySaveResult> => {
    return handlePatch({ id, ...patch });
  };

  const handlePatch = async (body: { id: string; name?: string } & ApiKeyPolicyPatch): Promise<ApiKeyPolicySaveResult> => {
    setActionError(null);
    const bounded = createBoundedFetch(MUTATION_TIMEOUT_MS);
    try {
      const res = await fetch(`${apiBase}/api/keys`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: bounded.signal,
      });
      // The detail pane renders this failure next to the draft it concerns; a
      // page-level banner would say it twice and outlive the key.
      if (res.status === 400) {
        // The server refused the edit itself, so the pane says why instead of offering a retry.
        const refusal = await res.json().catch(() => null) as { error?: unknown } | null;
        return { ok: false, kind: "rejected", ...(typeof refusal?.error === "string" && refusal.error ? { reason: refusal.error } : {}) };
      }
      if (!res.ok) return { ok: false, kind: "failed" };
      // Publish the server's answer before the save resolves. An editor that builds its next
      // change from the whole list (budgets) must never start from the list before this save, so an
      // answer whose body cannot be read is replaced by a read of the committed list, and the save
      // only resolves once one of them supplied it.
      const answer = await readJsonIfOk<Partial<ApiKeyEntry>>(res).catch(() => null);
      const answered = answer?.id === body.id && typeof answer.name === "string" ? answer : null;
      const reread = answered ? null : await fetchKeys(bounded.signal).catch(() => null);
      // Checked after the body is read: the user may have switched targets while it arrived.
      if (currentApiBase.current !== apiBase) {
        invalidateClientResource(keysResourceKey);
        return { ok: true };
      }
      if (!answered && !reread) return { ok: false, kind: "failed" };
      const current = latestKeysData.current;
      // Either way only the fields this PATCH sent are taken: the read may predate a save another
      // section made since, and publishing its whole list would undo that save on screen. A read can
      // turn the history import's polling on, never off: it publishes no figures, so the read that
      // ends the import has to be a full one.
      const saved = answered ?? reread?.keys.find(key => key.id === body.id);
      const next = current && saved
        ? {
          ...current,
          ...(reread?.budgetHistory === "importing" ? { budgetHistory: "importing" as const } : {}),
          keys: current.keys.map(key => key.id === body.id ? withSavedPolicy(key, saved, body) : key),
        }
        : reread;
      if (next) {
        writeSessionListCacheEntry(keysCacheKey, next);
        setClientResourceData(keysResourceKey, next);
      }
      refreshKeys();
      return { ok: true };
    } catch {
      return { ok: false, kind: "failed" };
    } finally {
      bounded.clear();
    }
  };

  const handleRotationStart = async (id: string): Promise<boolean> => {
    const generation = disclosure.generation.current;
    setActionError(null);
    setHiddenMutationBase(null);
    const bounded = createBoundedFetch(MUTATION_TIMEOUT_MS);
    try {
      const res = await fetch(`${apiBase}/api/keys/rotate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
        signal: bounded.signal,
      });
      if (res.ok) {
        if (currentApiBase.current === apiBase) refreshKeys();
        else invalidateClientResource(keysResourceKey);
      }
      const data = await readJsonOrThrow<StartRotationResponse>(res, t("api.rotation.startFailed"));
      if (!disclosure.current(generation)) {
        setHiddenMutationBase(apiBase);
        return true;
      }
      if (!data || typeof data.key !== "string" || !data.key || typeof data.rotationId !== "string" || !data.rotationId) return false;
      setRotationSecret({ id, key: data.key, rotationId: data.rotationId });
      return true;
    } catch {
      return false;
    } finally {
      bounded.clear();
    }
  };

  const finishRotation = async (id: string, rotationId: string, operation: "commit" | "abort"): Promise<boolean> => {
    setActionError(null);
    const bounded = createBoundedFetch(MUTATION_TIMEOUT_MS);
    try {
      const res = await fetch(`${apiBase}${operation === "commit" ? "/api/keys/rotate/commit" : "/api/keys/rotate"}`, {
        method: operation === "commit" ? "POST" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, rotationId }),
        signal: bounded.signal,
      });
      if (!res.ok) return false;
      setRotationSecret(current => current?.id === id ? null : current);
      refreshKeys();
      return true;
    } catch {
      return false;
    } finally {
      bounded.clear();
    }
  };

  const copyRotationSecret = async () => {
    if (!rotationSecret) return;
    const generation = disclosure.generation.current;
    try {
      await navigator.clipboard.writeText(rotationSecret.key);
      if (!disclosure.current(generation)) return;
      setRotationCopied(true);
      window.setTimeout(() => { if (disclosure.current(generation)) setRotationCopied(false); }, 2000);
    } catch {
      if (disclosure.current(generation)) setActionError(t("api.key.copyFailed"));
    }
  };

  const copyKey = async () => {
    if (!newKey) return;
    const generation = disclosure.generation.current;
    setActionError(null);
    try {
      await navigator.clipboard.writeText(newKey);
      if (!disclosure.current(generation)) return;
      setCopied(true);
      window.setTimeout(() => { if (disclosure.current(generation)) setCopied(false); }, 2000);
    } catch {
      if (!disclosure.current(generation)) return;
      // The one-time key is the only string in the product with no second
      // chance, so a silent failure here is the worst kind. Keep it on screen.
      setCopied(false);
      setActionError(t("api.key.copyFailed"));
    }
  };

  const copyModelId = async (modelId: string) => {
    try {
      await navigator.clipboard.writeText(modelId);
      setCopiedModelId(modelId);
      window.setTimeout(() => setCopiedModelId(current => (current === modelId ? null : current)), 2000);
    } catch {
      /* clipboard unavailable */
    }
  };

  const sourceLabel = (model: ExternalModelRow): string => {
    if (model.native) return t("api.sourceNative");
    if (model.provider === "combo") return t("api.sourceCombo");
    if (model.custom) return t("api.sourceCustom");
    return formatProviderDisplayName(model.provider, t);
  };

  const protocolLabel = (protocol: GatewayInboundProtocol): string => {
    if (protocol === "responses") return t("api.protocolResponses");
    if (protocol === "messages") return t("api.protocolMessages");
    return t("api.protocolChatCompletions");
  };

  /** Each protocol speaks its own wire; a chat body sent to Responses proves
   *  nothing about Responses. */
  const modelTestRequest = (protocol: GatewayInboundProtocol, modelId: string): { url: string; body: unknown } => {
    if (protocol === "responses") {
      return { url: endpoints.responses, body: { model: modelId, input: "ping", max_output_tokens: 1, stream: false } };
    }
    if (protocol === "messages") {
      return { url: endpoints.messages, body: { model: modelId, max_tokens: 1, messages: [{ role: "user", content: "ping" }] } };
    }
    return { url: endpoints.chatCompletions, body: { model: modelId, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false } };
  };

  const setModelTest = (modelId: string, protocol: GatewayInboundProtocol, result: ModelTestResult) =>
    setModelTests(current => ({ ...current, [modelId]: { ...current[modelId], [protocol]: result } }));

  const testModel = async (model: ExternalModelRow, protocol: GatewayInboundProtocol) => {
    // Without a key the request would ride the loopback bypass and pass whether
    // or not the key works — which is the one thing this button should prove.
    if (!newKey) return;
    const modelId = externalModelId(model);
    const request = modelTestRequest(protocol, modelId);
    setModelTest(modelId, protocol, { state: "testing" });
    try {
      const res = await fetch(request.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // The one header every data-plane endpoint accepts, so a pass here
          // means something on a remote bind too.
          "x-opencodex-api-key": newKey,
        },
        body: JSON.stringify(request.body),
      });
      if (!res.ok) {
        const detail = await res.text();
        setModelTest(modelId, protocol, { state: "error", detail: detail.slice(0, 160) || String(res.status) });
        return;
      }
      setModelTest(modelId, protocol, { state: "ok" });
    } catch (error) {
      setModelTest(modelId, protocol, {
        state: "error",
        detail: error instanceof Error ? error.message : t("api.testFailed"),
      });
    }
  };

  // Subtitle names ONE header. It used to advertise `Authorization: Bearer` too,
  // which /v1/responses and /v1/chat/completions reject — the per-endpoint rule
  // lives in the auth matrix now, where it can be right.
  const subtitleParts = t("api.subtitle").split("{authHeader}");

  return (
    <section
      className="api-page"
      aria-busy={keysState.refreshing || modelsState.refreshing || undefined}
    >
      <div className="page-head">
        <h2>{t("api.title")}</h2>
      </div>
      <p className="page-sub">
        {subtitleParts[0]}
        <code>x-opencodex-api-key</code>
        {subtitleParts[1]}
      </p>

      {hiddenMutationBase === apiBase && <Notice tone="warn">{t("api.key.mutationHidden")}</Notice>}
      {actionError && <Notice tone="err">{actionError}</Notice>}
      {keysState.showError && keysData && <Notice tone="err">{t("api.keysLoadFailed")}</Notice>}
      {/* The model failure is reported inside the models panel, beside the
          retry that repairs it. A page banner said it a second time and stayed
          up while the panel below it showed perfectly good cached rows. */}

      {keysState.showSkeleton && !keysData ? (
        <DataSurfaceSkeleton label={t("api.activeKeysLoading")} rows={4} />
      ) : keysState.kind === "failed-cold" && !keysData ? (
        <>
          <Notice tone="err">{keysState.error instanceof Error ? keysState.error.message : t("api.keysLoadFailed")}</Notice>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => refreshKeys()}>{t("common.retry")}</button>
        </>
      ) : (
        <>
          <ApiKeysWorkspace
        key={apiBase}
        active={active}
        onPairingStart={() => disclosure.invalidate()}
        keys={keys}
        apiBase={apiBase}
        attributionSince={attributionSince}
        historyTruncated={historyTruncated}
        usageMetadata={readUsageMetadata(keysData)}
        authMatrix={authMatrix}
        keysLoading={false}
        keysLoadFailed={keysState.showError}
        endpoints={endpoints}
        claudeCodeEnabled={claudeCodeEnabled}
        surfaces={surfaces}
        onSurfacesChanged={() => { refreshKeys(); }}
        localeTag={localeTag}
        newName={newName}
        creating={creating}
        newKey={newKey}
        copied={copied}
        rotationSecret={rotationSecret}
        rotationCopied={rotationCopied}
        filteredModels={filteredModels}
        planModels={models}
        modelsLoading={modelsState.showSkeleton && !modelsState.data && !cachedModels}
        // Only announce progress on a retry after failure — quiet warm revisits stay silent.
        modelsRefreshing={modelsState.refreshing && modelsState.showError && (modelsState.data !== undefined || cachedModels !== null)}
        modelsLoadFailed={modelsState.showError}
        modelCount={models.length}
        // `readSessionListCache` answers `null`, not `undefined`, when it has
        // nothing — comparing against `undefined` made a failed cold load look
        // like a successfully-read empty catalog.
        hasModelData={modelsState.data !== undefined || cachedModels !== null}
        modelQuery={modelQuery}
        copiedModelId={copiedModelId}
        modelTests={modelTests}
        onNewNameChange={setNewName}
        onCreate={() => { void handleCreate(); }}
        onDismissNewKey={() => setNewKey(null)}
        onCopyKey={() => { void copyKey(); }}
        onDelete={handleDelete}
        onRevealKey={handleReveal}
        onRename={handleRename}
        onUpdatePolicy={handleUpdatePolicy}
        budgetHistory={keysData?.budgetHistory}
        {...(isConnectedRuntime() ? {
          // Key rotation is a connected-client operation: it swaps the data key this
          // machine uses against its hub, with a commit/abort handshake the hub arbitrates.
          // A standalone install has no hub to rotate against, so offering the control
          // there advertises remote hub to someone who never enabled it — and the buttons
          // would drive a handshake with nothing on the other end.
          onRotationStart: handleRotationStart,
          onRotationCommit: (id: string, rotationId: string) => finishRotation(id, rotationId, "commit"),
          onRotationAbort: (id: string, rotationId: string) => finishRotation(id, rotationId, "abort"),
          onCopyRotationSecret: () => { void copyRotationSecret(); },
          onDismissRotationSecret: () => setRotationSecret(null),
        } : {})}
        onModelQueryChange={setModelQuery}
        onCopyModelId={(modelId) => { void copyModelId(modelId); }}
        onTestModel={(model, protocol) => { void testModel(model, protocol); }}
        onRetryModels={() => { refreshModels({ forceLoading: true }); }}
        canTestModels={newKey !== null}
        sourceLabel={sourceLabel}
        protocolLabel={protocolLabel}
          />
        </>
      )}
    </section>
  );
}
