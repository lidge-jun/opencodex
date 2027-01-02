import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { OcxDbHandle } from "../state/db/connection";
import type { HubImportCandidate } from "./client-discovery";
import {
  previewClientHubImport,
  redactHubItemForDisplay,
  type HubImportCollisionPolicy,
  type HubImportPreviewEntry,
  type RedactedHubItemView,
} from "./import";
import { HubLinkError, parseHubImportLink, type HubLinkItem } from "./link-parser";
import { deleteHubSecrets } from "./secrets";
import {
  canonicalHubJson,
  createHubItem,
  getHubItemByKindAndName,
  listHubTargets,
  updateHubItem,
  upsertHubTarget,
} from "./store";

export const HUB_LINK_DRAFT_TTL_MS = 10 * 60 * 1000;

export interface HubLinkDraft {
  readonly draftId: string;
  readonly schema: 1;
  readonly previewFingerprint: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly items: readonly HubLinkItem[];
  readonly collisions: readonly HubImportPreviewEntry[];
}

export interface HubLinkConfirmOptions {
  readonly onCollision?: HubImportCollisionPolicy;
  readonly homeDir?: string;
  readonly engine?: "ts" | "rust";
}

export interface HubLinkConfirmResult {
  readonly draftId: string;
  readonly previewFingerprint: string;
  readonly imported: readonly RedactedHubItemView[];
  readonly updated: readonly RedactedHubItemView[];
  readonly skipped: readonly RedactedHubItemView[];
  readonly desiredDefault: "off";
  readonly draftCleared: true;
}

export interface HubLinkDiscardResult {
  readonly cleared: boolean;
  readonly draftId: string | null;
}

function linkItemToPreviewCandidate(item: HubLinkItem): HubImportCandidate {
  return {
    kind: item.kind,
    name: item.name,
    description: item.description,
    spec: { ...item.spec },
    envKeys: item.spec.env ?? [],
    headerKeys: item.spec.headers ?? [],
  };
}

function linkItemToStoredSpec(item: HubLinkItem): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item.spec)) {
    if (value === undefined) continue;
    if (key === "env") out.envKeys = value;
    else if (key === "headers") out.headerKeys = value;
    else out[key] = value;
  }
  return out;
}

function equalFingerprint(expected: string, provided: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(provided, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Strict in-memory single-slot draft store; never persisted to disk. */
export class HubLinkDraftStore {
  private active: HubLinkDraft | null = null;
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(options: { readonly now?: () => number; readonly ttlMs?: number } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? HUB_LINK_DRAFT_TTL_MS;
  }

  private expireIfStale(nowMs: number): boolean {
    if (this.active !== null && nowMs >= this.active.expiresAtMs) {
      this.active = null;
      return true;
    }
    return false;
  }

  getActiveDraft(): HubLinkDraft | null {
    this.expireIfStale(this.now());
    return this.active;
  }

  preview(rawLink: string, options: { readonly handle?: OcxDbHandle } = {}): HubLinkDraft {
    const nowMs = this.now();
    this.expireIfStale(nowMs);
    if (this.active !== null) {
      throw new HubLinkError(
        "HUB_LINK_DRAFT_ACTIVE",
        409,
        `an active import draft (${this.active.draftId}) already exists; confirm or discard it before previewing another link`,
      );
    }

    const parsed = parseHubImportLink(rawLink);
    const collisions = options.handle
      ? previewClientHubImport(options.handle, parsed.items.map(linkItemToPreviewCandidate)).entries.filter(
        entry => entry.collision,
      )
      : [];

    const draftId = `draft_${randomUUID()}`;
    const previewFingerprint = createHash("sha256")
      .update(canonicalHubJson({ draftId, schema: parsed.schema, items: parsed.items }), "utf8")
      .digest("hex");

    const draft: HubLinkDraft = {
      draftId,
      schema: parsed.schema,
      previewFingerprint,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + this.ttlMs,
      items: parsed.items,
      collisions,
    };
    this.active = draft;
    return draft;
  }

  validateConfirm(providedFingerprint: string): HubLinkDraft {
    const nowMs = this.now();
    if (this.active === null) {
      throw new HubLinkError("HUB_LINK_DRAFT_NOT_FOUND", 404, "no active import draft to confirm");
    }
    if (nowMs >= this.active.expiresAtMs) {
      this.active = null;
      throw new HubLinkError("HUB_LINK_DRAFT_EXPIRED", 410, "active import draft has expired; preview the link again");
    }
    if (typeof providedFingerprint !== "string" || !equalFingerprint(this.active.previewFingerprint, providedFingerprint)) {
      throw new HubLinkError("HUB_LINK_FINGERPRINT_MISMATCH", 409, "import confirmation rejected: preview fingerprint mismatch");
    }
    return this.active;
  }

  confirm(
    handle: OcxDbHandle,
    providedFingerprint: string,
    options: HubLinkConfirmOptions = {},
  ): HubLinkConfirmResult {
    const draft = this.validateConfirm(providedFingerprint);
    const nowMs = this.now();
    const policy: HubImportCollisionPolicy = options.onCollision ?? "skip";
    const engine = options.engine ?? "ts";

    if (policy === "error") {
      const existingNames = draft.items
        .filter(item => getHubItemByKindAndName(handle, item.kind, item.name) !== null)
        .map(item => `${item.kind}/${item.name}`);
      if (existingNames.length > 0) {
        throw new HubLinkError(
          "HUB_LINK_CONFIRM_COLLISION",
          409,
          `import confirmation blocked by existing item(s): ${existingNames.join(", ")}`,
        );
      }
    }

    const imported: RedactedHubItemView[] = [];
    const updated: RedactedHubItemView[] = [];
    const skipped: RedactedHubItemView[] = [];

    for (const item of draft.items) {
      const existing = getHubItemByKindAndName(handle, item.kind, item.name);
      const storedSpec = linkItemToStoredSpec(item);
      if (existing) {
        if (policy === "skip") {
          skipped.push(redactHubItemForDisplay(existing));
          continue;
        }
        const outcome = updateHubItem(handle, existing.id, {
          description: item.description,
          enabled: false,
          spec: storedSpec,
          secretRefs: [],
          nowUnixMs: nowMs,
          engine,
        });
        if (options.homeDir && outcome.orphanedSecretRefs.length > 0) {
          deleteHubSecrets(options.homeDir, outcome.orphanedSecretRefs);
        }
        for (const target of listHubTargets(handle, { itemId: existing.id })) {
          upsertHubTarget(handle, {
            itemId: target.itemId,
            clientId: target.clientId,
            profileId: target.profileId,
            targetPath: target.targetPath,
            targetKey: target.targetKey,
            desiredEnabled: false,
            state: target.state,
            writtenSha256: target.writtenSha256,
            observedSha256: target.observedSha256,
            fenceMarker: target.fenceMarker,
            shadowedByPath: target.shadowedByPath,
            lastPlanFingerprint: target.lastPlanFingerprint,
            lastError: target.lastError,
            appliedAtMs: target.appliedAtMs,
            nowUnixMs: nowMs,
            engine,
          });
        }
        updated.push(redactHubItemForDisplay(outcome.item));
        continue;
      }

      const created = createHubItem(handle, {
        kind: item.kind,
        name: item.name,
        description: item.description,
        enabled: false,
        spec: storedSpec,
        secretRefs: [],
        nowUnixMs: nowMs,
        engine,
      });
      imported.push(redactHubItemForDisplay(created));
    }

    this.active = null;
    return {
      draftId: draft.draftId,
      previewFingerprint: draft.previewFingerprint,
      imported,
      updated,
      skipped,
      desiredDefault: "off",
      draftCleared: true,
    };
  }

  discard(): HubLinkDiscardResult {
    const nowMs = this.now();
    this.expireIfStale(nowMs);
    const prev = this.active;
    this.active = null;
    return { cleared: prev !== null, draftId: prev?.draftId ?? null };
  }
}
