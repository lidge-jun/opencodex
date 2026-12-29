import { chmodSync, lstatSync, realpathSync } from "node:fs";

import { Database } from "bun:sqlite";

import { currentOpencodexHome, inspectCodexHomeOwner } from "./codex-home-owner";
import { appendCatalogWriteAudit } from "./catalog/write-audit";
import type { CatalogWriteAuditDetails, CatalogWriteIntent } from "./catalog/write-audit-contract";
import {
  CodexUserIdentityRefusal,
  resolveCodexCatalogSerializationDatabasePath,
  resolveEffectiveUserIdentity,
  samePathIdentity,
} from "./user-identity";
import { assertNotRealCodexHomeUnderTest } from "../lib/test-home-guard";

/**
 * Authorization to perform the fixed sequence of catalog mutations inside ONE
 * K acquisition.
 *
 * Deliberately carries no usable field. Holding this object is necessary but
 * never sufficient: `assertCatalogWritePermit` is what actually decides, by
 * looking the object up in a registry this module alone can write. A forged
 * cast, a prototype copy, or a symbol clone produces a value of this type that
 * every writer refuses.
 */
export interface CatalogWritePermit {
  readonly [catalogWritePermitBrand]: true;
}

declare const catalogWritePermitBrand: unique symbol;

export type { CatalogWriteIntent } from "./catalog/write-audit-contract";

export interface CatalogWriteOptions {
  readonly intent: CatalogWriteIntent;
  readonly writer: string;
}

export type CatalogSerializationOutcome<T> =
  | { kind: "completed"; value: T }
  | { kind: "unavailable"; reason: "busy" | "database" | "unsafe-path" | "foreign-owner" | "owner-unknown" };

export class CatalogWritePermitRefusal extends Error {
  readonly code = "CODEX_CATALOG_WRITE_PERMIT_REFUSED";

  constructor(message: string) {
    super(message);
    this.name = "CatalogWritePermitRefusal";
  }
}

interface PermitRegistration {
  /** The exact canonical CODEX_HOME whose artifacts this acquisition may write. */
  readonly canonicalCodexHome: string;
  /** Identifies the acquisition, so a permit cannot outlive its transaction. */
  readonly transactionId: string;
  readonly intent: CatalogWriteIntent;
  readonly writer: string;
  live: boolean;
}

const activePermits = new WeakMap<object, PermitRegistration>();

let acquisitionCounter = 0;

function isBusy(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
  const message = error instanceof Error ? error.message : String(error);
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED"
    || /database (?:is|table is) locked/i.test(message);
}

// The runtime proof every low-level catalog/backup/cache mutator must obtain before its FIRST
// filesystem mutation — including temp creation, hardening, unlink, link, rename, truncate, or
// replacement.
export function assertCatalogWritePermit(
  permit: CatalogWritePermit,
  owningCodexHome: string,
): void {
  const registration = activePermits.get(permit as unknown as object);
  if (!registration) {
    throw new CatalogWritePermitRefusal(
      "The catalog write permit was not minted by the serialization owner.",
    );
  }
  if (!registration.live) {
    throw new CatalogWritePermitRefusal(
      "The catalog write permit belongs to a released acquisition.",
    );
  }
  if (registration.canonicalCodexHome !== owningCodexHome) {
    throw new CatalogWritePermitRefusal(
      "The catalog write permit authorizes a different CODEX_HOME.",
    );
  }
}

/** Only a live acquisition may expose its declared intent and writer. */
export function catalogWritePermitContext(permit: CatalogWritePermit): CatalogWriteOptions {
  const registration = activePermits.get(permit as unknown as object);
  if (!registration?.live) throw new CatalogWritePermitRefusal("The catalog write permit is not live.");
  return { intent: registration.intent, writer: registration.writer };
}

/** Audit mutation is subject to the same live-home proof as catalog publication. */
export function auditCatalogWriteWithPermit(
  permit: CatalogWritePermit,
  canonicalCodexHome: string,
  details: CatalogWriteAuditDetails,
): "appended" | "created" | "skipped" {
  assertCatalogWritePermit(permit, canonicalCodexHome);
  const context = catalogWritePermitContext(permit);
  try { return appendCatalogWriteAudit(canonicalCodexHome, {
    target: details.target, outcome: details.outcome, reason: details.reason,
    routedBefore: details.routedBefore, routedAfter: details.routedAfter,
    configSource: details.configSource, intent: context.intent, writer: context.writer,
    opencodexHome: currentOpencodexHome(),
  }, { create: true }); } catch { return "skipped"; }
}

function ownerRefusal(canonicalCodexHome: string): "foreign-owner" | "owner-unknown" | null {
  const owner = inspectCodexHomeOwner(canonicalCodexHome);
  return owner.kind === "foreign" ? "foreign-owner" : owner.kind === "unknown" ? "owner-unknown" : null;
}

/**
 * Acquire K for one canonical CODEX_HOME and run `write` while it is held.
 *
 * Synchronous by contract: the callback performs no provider request, runtime
 * probe, OAuth refresh, subprocess, or awaited work. It may enter
 * `withExpectedConfigGenerationSync` — that is the `K -> C` edge.
 *
 * `busy_timeout = 0` with `BEGIN IMMEDIATE` makes contention fail fast and
 * typed; the outer async orchestration decides whether to retry within its
 * deadline. Blocking here would hold K across an unbounded wait.
 */
export function withCatalogWriteSerialization<T>(
  canonicalCodexHome: string,
  write: (permit: CatalogWritePermit) => T,
  options: CatalogWriteOptions,
): CatalogSerializationOutcome<T> {
  // First, ahead of the owner precheck and its diagnostics: a test process never gets a permit for
  // the real Codex home, whatever its CODEX_HOME resolved to (#6529).
  assertNotRealCodexHomeUnderTest(canonicalCodexHome);
  // Re-evaluate on every acquisition; unknown evidence cannot authorize a takeover.
  const refusedOwner = ownerRefusal(canonicalCodexHome);
  // A precheck refusal may still acquire K for append-only diagnostics; it never gets a permit.
  let databasePath: string;
  try {
    databasePath = resolveCodexCatalogSerializationDatabasePath(
      resolveEffectiveUserIdentity(),
      canonicalCodexHome,
    );
  } catch (error) {
    if (error instanceof CodexUserIdentityRefusal) {
      return { kind: "unavailable", reason: refusedOwner ?? "unsafe-path" };
    }
    return { kind: "unavailable", reason: refusedOwner ?? "database" };
  }

  let database: Database | undefined;
  let transactionOpen = false;
  let registration: PermitRegistration | undefined;
  let permit: CatalogWritePermit | undefined;

  try {
    let databaseWasAbsent = false;
    try {
      const before = lstatSync(databasePath);
      if (before.isSymbolicLink() || !before.isFile()) {
        return { kind: "unavailable", reason: refusedOwner ?? "unsafe-path" };
      }
      if (process.platform !== "win32") {
        const uid = process.getuid?.();
        if (uid === undefined || before.uid !== uid || (before.mode & 0o777) !== 0o600) {
          return { kind: "unavailable", reason: refusedOwner ?? "unsafe-path" };
        }
      }
    } catch (cause) {
      const code = cause && typeof cause === "object" && "code" in cause
        ? String((cause as { code?: unknown }).code)
        : "";
      if (code !== "ENOENT") throw cause;
      databaseWasAbsent = true;
    }

    database = new Database(databasePath, { create: true });
    if (databaseWasAbsent) {
      try { chmodSync(databasePath, 0o600); } catch { /* Windows applies ACLs in WP11. */ }
    }
    const opened = lstatSync(databasePath);
    if (opened.isSymbolicLink() || !opened.isFile()
      || !samePathIdentity(realpathSync.native(databasePath), databasePath)) {
      return { kind: "unavailable", reason: refusedOwner ?? "unsafe-path" };
    }

    database.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
    transactionOpen = true;

    // Ownership may have changed while opening K. Refuse before minting a permit or invoking work.
    const lockedOwnerRefusal = refusedOwner ?? ownerRefusal(canonicalCodexHome);
    if (lockedOwnerRefusal) {
      try { appendCatalogWriteAudit(canonicalCodexHome, {
        target: options.intent === "cache" ? "cache" : "catalog",
        outcome: "refused", reason: lockedOwnerRefusal,
        intent: options.intent, writer: options.writer, opencodexHome: currentOpencodexHome(),
      }, { create: false }); } catch { /* Diagnostic metadata cannot mask the owner refusal. */ }
      database.exec("ROLLBACK");
      transactionOpen = false;
      return { kind: "unavailable", reason: lockedOwnerRefusal };
    }

    acquisitionCounter += 1;
    registration = {
      canonicalCodexHome,
      transactionId: `${process.pid}:${acquisitionCounter}`,
      intent: options.intent,
      writer: options.writer,
      live: true,
    };
    // A bare object: nothing about it is guessable or reconstructable, because
    // authority lives in the registry entry rather than in the value.
    permit = {} as CatalogWritePermit;
    activePermits.set(permit as unknown as object, registration);

    let value: T;
    try {
      value = write(permit);
    } finally {
      // Revoke BEFORE the transaction is released, so a mutator racing the
      // release can never find a live permit without a live lock. This runs on
      // the throwing path too, which is the case a `finally`-less version gets
      // wrong.
      registration.live = false;
      activePermits.delete(permit as unknown as object);
    }

    database.exec("COMMIT");
    transactionOpen = false;
    return { kind: "completed", value };
  } catch (error) {
    if (transactionOpen) {
      try { database?.exec("ROLLBACK"); } catch { /* close releases the transaction */ }
      transactionOpen = false;
    }
    if (registration?.live) {
      registration.live = false;
      if (permit) activePermits.delete(permit as unknown as object);
    }
    if (error instanceof CodexUserIdentityRefusal) {
      return { kind: "unavailable", reason: refusedOwner ?? "unsafe-path" };
    }
    if (refusedOwner) return { kind: "unavailable", reason: refusedOwner };
    if (isBusy(error)) return { kind: "unavailable", reason: "busy" };
    // A callback failure is the caller's error, not a lock outcome: K acquired
    // fine. Reporting it as `unavailable` would tell the caller to retry
    // something that will fail identically.
    throw error;
  } finally {
    try { database?.close(); } catch { /* acquisition already finished */ }
  }
}

/** Test-only: prove a leaked permit is dead without reaching into the registry. */
export function isCatalogWritePermitLive(permit: CatalogWritePermit): boolean {
  return activePermits.get(permit as unknown as object)?.live === true;
}
