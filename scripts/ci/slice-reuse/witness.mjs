import { createHash } from "node:crypto";
import { MAX_ZIP_BYTES, parseZipSingleEntry } from "./artifacts.mjs";

export const SCHEMA_VERSION = 1;
export const MAX_CANDIDATE_RUNS = 10;
export const DEFAULT_LOOKUP_BUDGET_MS = 90_000;

export const SUPPORTED_WORKFLOWS = Object.freeze(["ci.yml", "rust-crates.yml"]);

const DISALLOWED_LOGINS = new Set([
  "dependabot[bot]",
  "dependabot-preview[bot]",
  "renovate[bot]",
  "github-actions[bot]",
]);

export function isDisallowedUser(login) {
  if (typeof login !== "string") return false;
  const lower = login.trim().toLowerCase();
  if (!lower) return false;
  if (DISALLOWED_LOGINS.has(lower)) return true;
  return lower.startsWith("dependabot") || lower.startsWith("renovate");
}

export function artifactPrefixFor(workflow) {
  if (workflow === "ci.yml") return "ci-slice-manifest-v1";
  if (workflow === "rust-crates.yml") return "rust-crates-slice-manifest-v1";
  throw new Error(`Unsupported workflow for slice reuse: ${workflow}`);
}

export function plannerJobNameFor(workflow) {
  if (workflow === "ci.yml") return "changes";
  if (workflow === "rust-crates.yml") return "select rust crates";
  throw new Error(`Unsupported workflow for slice reuse: ${workflow}`);
}

export function extractPrNumber(run) {
  const title = typeof run?.display_title === "string" ? run.display_title : (typeof run?.name === "string" ? run.name : "");
  const match = /\bpr=(\d+)$/.exec(title.trim());
  if (match) return Number(match[1]);
  if (Array.isArray(run?.pull_requests) && run.pull_requests.length === 1 && Number.isInteger(run.pull_requests[0]?.number)) {
    return run.pull_requests[0].number;
  }
  return null;
}

/**
 * Pure eligibility gate. Must agree between `plan` and `verify`.
 */
export function evaluateEligibility(ctx) {
  if (ctx.eventName !== "pull_request") {
    return { eligible: false, reason: `event '${ctx.eventName || "unset"}' never uses slice reuse` };
  }
  if (!SUPPORTED_WORKFLOWS.includes(ctx.workflow)) {
    return { eligible: false, reason: `workflow '${ctx.workflow || "unset"}' does not support slice reuse` };
  }
  if (ctx.noReuseLabel === true || ctx.noReuseLabel === "true") {
    return { eligible: false, reason: "ci:no-reuse label forces fresh execution" };
  }
  if (isDisallowedUser(ctx.actor) || isDisallowedUser(ctx.prAuthor)) {
    return { eligible: false, reason: `automated actor/author (${ctx.prAuthor || ctx.actor}) excluded from slice reuse` };
  }
  if (!ctx.repository || !/^[^/\s]+\/[^/\s]+$/.test(ctx.repository)) {
    return { eligible: false, reason: "missing or invalid GITHUB_REPOSITORY" };
  }
  const prNum = Number(ctx.prNumber);
  if (!Number.isInteger(prNum) || prNum <= 0) {
    return { eligible: false, reason: "missing or invalid PR_NUMBER" };
  }
  if (!ctx.headRef) {
    return { eligible: false, reason: "missing PR_HEAD_REF" };
  }
  if (!ctx.headRepoId || !ctx.baseRepoId || String(ctx.headRepoId) !== String(ctx.baseRepoId)) {
    return { eligible: false, reason: "fork PRs (head repo id != base repo id) never reuse slices" };
  }
  if (!ctx.headRepoFullName || ctx.headRepoFullName.toLowerCase() !== ctx.repository.toLowerCase()) {
    return { eligible: false, reason: "fork PRs (head repo != base repo) never reuse slices" };
  }
  if (!ctx.prHeadSha || !/^[0-9a-f]{40}$/i.test(ctx.prHeadSha)) {
    return { eligible: false, reason: "missing or invalid PR_HEAD_SHA" };
  }
  if (!ctx.ghToken) {
    return { eligible: false, reason: "missing GH_TOKEN for GitHub Actions API verification" };
  }
  return { eligible: true, reason: "same-repo pull_request eligible for incremental slice reuse" };
}

export function validateManifest(manifest, expected) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("manifest is not a JSON object");
  }
  if (manifest.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`unsupported manifest schemaVersion: ${manifest.schemaVersion}`);
  }
  if (manifest.workflow !== expected.workflow) {
    throw new Error(`manifest workflow mismatch: ${manifest.workflow} != ${expected.workflow}`);
  }
  if (String(manifest.repository ?? "").toLowerCase() !== String(expected.repository).toLowerCase()) {
    throw new Error(`manifest repository mismatch: ${manifest.repository}`);
  }
  if (String(manifest.repoId ?? "") !== String(expected.repoId)) {
    throw new Error(`manifest repoId mismatch: ${manifest.repoId}`);
  }
  if (Number(manifest.prNumber) !== Number(expected.prNumber)) {
    throw new Error(`manifest prNumber mismatch: ${manifest.prNumber} != ${expected.prNumber}`);
  }
  if (expected.runId !== undefined && String(manifest.runId ?? "") !== String(expected.runId)) {
    throw new Error(`manifest runId mismatch: ${manifest.runId} != ${expected.runId}`);
  }
  if (expected.runAttempt !== undefined && Number(manifest.runAttempt) !== Number(expected.runAttempt)) {
    throw new Error(`manifest runAttempt mismatch: ${manifest.runAttempt} != ${expected.runAttempt}`);
  }
  if (expected.prHeadSha !== undefined && String(manifest.prHeadSha ?? "").toLowerCase() !== String(expected.prHeadSha).toLowerCase()) {
    throw new Error(`manifest prHeadSha mismatch: ${manifest.prHeadSha} != ${expected.prHeadSha}`);
  }
  if (!manifest.slices || typeof manifest.slices !== "object" || Array.isArray(manifest.slices)) {
    throw new Error("manifest missing slices map");
  }
  return manifest;
}

export async function fetchLivePrAndVerifySameRepo(client, ctx) {
  const pr = await client.getJson(`/repos/${ctx.repository}/pulls/${ctx.prNumber}`);
  if (pr?.state !== "open") {
    throw new Error(`PR #${ctx.prNumber} is not open (state=${pr?.state})`);
  }
  const liveHeadId = pr?.head?.repo?.id;
  const liveBaseId = pr?.base?.repo?.id;
  if (liveHeadId == null || liveBaseId == null || String(liveHeadId) !== String(liveBaseId)) {
    throw new Error(`PR #${ctx.prNumber} is from an external fork (head=${liveHeadId}, base=${liveBaseId})`);
  }
  if (String(liveBaseId) !== String(ctx.baseRepoId)) {
    throw new Error(`PR #${ctx.prNumber} base repo id mismatch (${liveBaseId} != ${ctx.baseRepoId})`);
  }
  if (String(pr?.head?.repo?.full_name ?? "").toLowerCase() !== ctx.repository.toLowerCase()) {
    throw new Error(`PR #${ctx.prNumber} head repo full_name mismatch (${pr?.head?.repo?.full_name})`);
  }
  if (isDisallowedUser(pr?.user?.login)) {
    throw new Error(`PR #${ctx.prNumber} author '${pr?.user?.login}' excluded from slice reuse`);
  }
  if (Array.isArray(pr?.labels) && pr.labels.some(label => label?.name === "ci:no-reuse")) {
    throw new Error(`PR #${ctx.prNumber} carries live ci:no-reuse label; slice reuse forbidden`);
  }
  return pr;
}

export async function fetchManifestFromRun(client, repository, runId, artifactName, expectedBinding, opts = {}) {
  const artifacts = await client.listPaginated(`/repos/${repository}/actions/runs/${runId}/artifacts`, "artifacts", 2, opts);
  const artifact = artifacts.find(item => item && item.name === artifactName && item.expired !== true);
  if (!artifact) {
    throw new Error(`artifact '${artifactName}' not found or expired on run ${runId}`);
  }
  if (Number(artifact.size_in_bytes ?? 0) > MAX_ZIP_BYTES) {
    throw new Error(`artifact '${artifactName}' size ${artifact.size_in_bytes} exceeds ${MAX_ZIP_BYTES} cap`);
  }
  const zipBuf = await client.downloadArtifactZip(repository, artifact.id, opts);
  const { text } = parseZipSingleEntry(zipBuf);
  const rawSha = createHash("sha256").update(text, "utf8").digest("hex");
  const parsed = JSON.parse(text);
  validateManifest(parsed, expectedBinding);
  return { manifest: parsed, rawSha };
}
