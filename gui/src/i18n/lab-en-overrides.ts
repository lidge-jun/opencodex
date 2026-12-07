import type { TKey } from "./en";

export type LabLocale = "en" | "de" | "fr" | "ko" | "zh" | "zh-TW" | "ru" | "ja" | "tr" | "vi" | "pt" | "es";
export type LabCatalogKey = Exclude<Extract<TKey, `lab.${string}`>, `lab.production.${string}`>;

/**
 * English CL-05 compatibility lab overrides kept in a dedicated module so the entry chunk
 * never pulls the other 11 locales' lab translation tables into the initial bundle.
 */
export const LAB_EN_CATALOG_OVERRIDES: Record<LabCatalogKey, string> = {
  "lab.title": "Compatibility Lab",
  "lab.subtitle": "Read-only compatibility verdict matrix from lab projection evidence.",
  "lab.loadFailed": "Could not load compatibility lab data",
  "lab.projectionUnavailable": "Lab projection is not available. Run conformance or live probes first.",
  "lab.projectionIncompatible": "Lab projection schema is incompatible. Rebuild the projection.",
  "lab.statusTitle": "Projection status",
  "lab.matrixTitle": "Compatibility matrix",
  "lab.verdictsTitle": "Verdict records",
  "lab.filter.layer": "Evidence layer",
  "lab.filter.verdict": "Verdict",
  "lab.filter.subject": "Subject ID",
  "lab.filter.all": "All",
  "lab.col.subject": "Subject",
  "lab.col.layer": "Layer",
  "lab.col.suite": "Suite",
  "lab.col.verdict": "Verdict",
  "lab.col.asOf": "As of",
  "lab.col.protocol": "Protocol conformance",
  "lab.col.live": "Live route compatibility",
  "lab.col.task": "Task effectiveness",
  "lab.empty": "No compatibility verdicts in the projection yet.",
  "lab.subjectKind": "Kind",
  "lab.observationCount": "Observations",
  "lab.eventCount": "Events",
  "lab.verdictCount": "Verdicts",
  "lab.subjectCount": "Subjects",
  "lab.builtAt": "Built",
  "lab.loading": "Loading compatibility evidence…",
  "lab.loadMore": "Load more",
  "lab.detailTitle": "Verdict detail",
  "lab.detailClose": "Close",
  "lab.detailSubject": "Subject",
  "lab.detailObservations": "Observations",
  "lab.detailEvents": "Evidence events",
  "lab.detailArtifacts": "Artifact metadata",
  "lab.detailLoadFailed": "Could not load verdict detail",
  "lab.refresh": "Refresh",
  "lab.verdict.UNKNOWN": "Unknown",
  "lab.verdict.CLAIMED": "Claimed",
  "lab.verdict.PROBED": "Probed",
  "lab.verdict.VERIFIED": "Verified",
  "lab.verdict.DEGRADED": "Degraded",
  "lab.verdict.BLOCKED": "Blocked",
  "lab.verdict.UNSUPPORTED": "Unsupported",
  "lab.layer.protocol_conformance": "Protocol conformance",
  "lab.layer.live_route_compatibility": "Live route compatibility",
  "lab.layer.task_effectiveness": "Task effectiveness",
};
