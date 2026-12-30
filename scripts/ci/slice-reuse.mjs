#!/usr/bin/env node
/**
 * PR-Scoped Incremental Slice Reuse engine for OpenCodex CI (`ci.yml` and `rust-crates.yml`).
 *
 * Zero-dependency Node ESM script runnable in the lightweight `changes` and aggregate `ci` /
 * `rust-crates` jobs without installing Bun or repository dependencies.
 *
 * Security & Correctness Model:
 *  - Eligibility: STRICTLY `pull_request` events on same-repository branches
 *    (`head.repo.id === base.repo.id && head.repo.full_name === GITHUB_REPOSITORY`),
 *    explicitly excluding external forks, Dependabot/Renovate bots, and `ci:no-reuse`.
 *  - Hardcoded OFF on `push`, `workflow_dispatch`, `schedule`, `windows-full.yml`,
 *    `service-lifecycle.yml`, and `release.yml`. Stage 3 release evidence is 100% fresh.
 *  - Direct-Witness Verification (Zero Transitive Trust): a slice is reused ONLY when a
 *    prior `pull_request` run for the SAME repository, PR number, head branch, and workflow
 *    directly executed BOTH the planning job and the target job to `status === "completed"`
 *    and `conclusion === "success"`, AND its run-scoped immutable manifest artifact binds
 *    the exact SHA-256 slice hash, repo ID, PR number, run ID, attempt, and PR head SHA.
 *  - Asymmetry: `plan` FAILS OPEN on any API/network/parse error (runs everything freshly);
 *    `verify` FAILS CLOSED in the aggregate job on any missing/unverified/forged witness.
 *
 * Usage:
 *   node scripts/ci/slice-reuse.mjs plan --workflow <ci.yml|rust-crates.yml> --manifest-out <file>
 *   node scripts/ci/slice-reuse.mjs verify --workflow <ci.yml|rust-crates.yml>
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGitHubClient } from "./slice-reuse/artifacts.mjs";
import {
  compareAscii, readGitTree, safeGitRevParse, safeGitDiffNames, computeCiSliceHashes,
  computeRustSliceHashes,
} from "./slice-reuse/hashes.mjs";
import {
  SCHEMA_VERSION, MAX_CANDIDATE_RUNS, DEFAULT_LOOKUP_BUDGET_MS, SUPPORTED_WORKFLOWS, artifactPrefixFor,
  plannerJobNameFor, extractPrNumber, evaluateEligibility, fetchLivePrAndVerifySameRepo,
  fetchManifestFromRun,
} from "./slice-reuse/witness.mjs";
import {
  writeOutputs, defaultFreshOutputs, formatReuseSummary, envBool, envPositiveInt, buildContextFromEnv,
  requestedCiSlices, requestedRustSlices,
} from "./slice-reuse/workflow.mjs";

export {
  MAX_ZIP_BYTES, MAX_MANIFEST_BYTES, DEFAULT_API_TIMEOUT_MS, crc32, parseZipSingleEntry,
  createGitHubClient,
} from "./slice-reuse/artifacts.mjs";
export {
  REPO_WIDE_TESTS_SCANNERS, isTestFileForScope, parseDurationsTable, computeDurationShards, readGitTree,
  computeCiSliceHashes, computeRustSliceHashes,
} from "./slice-reuse/hashes.mjs";
export {
  SCHEMA_VERSION, MAX_CANDIDATE_RUNS, DEFAULT_LOOKUP_BUDGET_MS, SUPPORTED_WORKFLOWS, isDisallowedUser,
  artifactPrefixFor, plannerJobNameFor, extractPrNumber, evaluateEligibility, validateManifest,
} from "./slice-reuse/witness.mjs";
export { requestedCiSlices } from "./slice-reuse/workflow.mjs";

/**
 * Find direct-execution green witnesses among recent completed `pull_request` runs for the same PR.
 * Bounded by an overall `budgetMs` deadline so slow GitHub API responses never risk the `changes`
 * job timeout; if the deadline expires, in-flight requests abort and `{}` is returned (fail-open).
 */
export async function findReusedSlices({
  client,
  ctx,
  currentManifest,
  requestedSliceIds,
  budgetMs = DEFAULT_LOOKUP_BUDGET_MS,
}) {
  const reusePlan = {};
  const remaining = new Set(requestedSliceIds);
  if (remaining.size === 0) return reusePlan;
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) return {};

  const budgetController = new AbortController();
  const budgetTimer = setTimeout(() => {
    budgetController.abort(new Error(`Slice reuse lookup budget (${budgetMs}ms) exceeded`));
  }, budgetMs);
  const reqOpts = { signal: budgetController.signal };

  try {
    const plannerName = plannerJobNameFor(ctx.workflow);
    const prefix = artifactPrefixFor(ctx.workflow);
    const expectedWorkflowPath = `.github/workflows/${ctx.workflow}`;
    const currentRunId = String(ctx.runId ?? "");
    const currentAttempt = Number(ctx.runAttempt ?? 1);

    const encodedBranch = encodeURIComponent(ctx.headRef);
    let runsResp;
    try {
      runsResp = await client.getJson(
        `/repos/${ctx.repository}/actions/workflows/${encodeURIComponent(ctx.workflow)}/runs?event=pull_request&branch=${encodedBranch}&per_page=30`,
        reqOpts,
      );
    } catch (error) {
      if (budgetController.signal.aborted) return {};
      throw error;
    }
    const rawRuns = Array.isArray(runsResp?.workflow_runs) ? runsResp.workflow_runs : [];

    const isEligibleCandidateRun = run => Boolean(
      run
      && run.event === "pull_request"
      && run.head_branch === ctx.headRef
      && String(run.repository?.id ?? "") === String(ctx.baseRepoId)
      && String(run.head_repository?.id ?? "") === String(ctx.baseRepoId)
      && typeof run.path === "string"
      && run.path === expectedWorkflowPath
      && extractPrNumber(run) === Number(ctx.prNumber),
    );

    const candidates = [];
    // Also consider earlier attempts of the current run if this is a full rerun (attempt > 1).
    if (currentRunId && currentAttempt > 1) {
      const selfRun = rawRuns.find(r => String(r.id) === currentRunId && isEligibleCandidateRun(r));
      if (selfRun) {
        for (let attempt = currentAttempt - 1; attempt >= 1; attempt -= 1) {
          candidates.push({ run: selfRun, mode: "attempt", attempt });
        }
      }
    }

    const priorRuns = rawRuns
      .filter(run => run && String(run.id) !== currentRunId && isEligibleCandidateRun(run))
      .sort((a, b) => Number(b.id) - Number(a.id))
      .slice(0, MAX_CANDIDATE_RUNS);

    for (const run of priorRuns) {
      candidates.push({ run, mode: "latest", attempt: Number(run.run_attempt ?? 1) });
    }

    for (const candidate of candidates) {
      if (remaining.size === 0) break;
      if (budgetController.signal.aborted) return {};
      const { run, mode } = candidate;
      let jobs;
      try {
        const jobsUrl = mode === "attempt"
          ? `/repos/${ctx.repository}/actions/runs/${run.id}/attempts/${candidate.attempt}/jobs`
          : `/repos/${ctx.repository}/actions/runs/${run.id}/jobs?filter=latest`;
        jobs = await client.listPaginated(jobsUrl, "jobs", 3, reqOpts);
      } catch {
        if (budgetController.signal.aborted) return {};
        continue;
      }

      const plannerJob = jobs.find(job => job?.name === plannerName);
      if (
        !plannerJob
        || plannerJob.status !== "completed"
        || plannerJob.conclusion !== "success"
        || !Number.isInteger(Number(plannerJob.run_attempt))
        || Number(plannerJob.run_attempt) < 1
      ) {
        continue;
      }
      const manifestAttempt = mode === "attempt"
        ? candidate.attempt
        : Number(plannerJob.run_attempt);
      if (Number(plannerJob.run_attempt) !== manifestAttempt) {
        continue;
      }

      // Check which still-unmatched requested slices directly succeeded in this run.
      // In `latest` mode, `plannerJob.run_attempt` is the highest attempt that ran the planner,
      // so any job with `jobAttempt >= manifestAttempt` ran under that exact planner attempt.
      // In `attempt` mode, only jobs executed directly in `manifestAttempt` are eligible.
      const greenJobsByName = new Map();
      for (const job of jobs) {
        if (!job || job.status !== "completed" || job.conclusion !== "success") continue;
        const jobAttempt = Number(job.run_attempt);
        if (!Number.isInteger(jobAttempt) || jobAttempt < 1) continue;
        if (mode === "attempt" ? jobAttempt !== manifestAttempt : jobAttempt < manifestAttempt) continue;
        greenJobsByName.set(job.name, jobAttempt);
      }
      const matchingCandidates = [...remaining].filter(sliceId => {
        const def = currentManifest.slices[sliceId];
        return def && greenJobsByName.has(def.jobName);
      });
      if (matchingCandidates.length === 0) continue;

      if (budgetController.signal.aborted) return {};
      // Fetch and cryptographically validate this prior run's immutable manifest artifact.
      let priorManifest;
      try {
        const artifactName = `${prefix}-a${manifestAttempt}`;
        const fetched = await fetchManifestFromRun(client, ctx.repository, run.id, artifactName, {
          workflow: ctx.workflow,
          repository: ctx.repository,
          repoId: ctx.baseRepoId,
          prNumber: ctx.prNumber,
          runId: String(run.id),
          runAttempt: manifestAttempt,
          prHeadSha: run.head_sha,
        }, reqOpts);
        priorManifest = fetched.manifest;
      } catch {
        if (budgetController.signal.aborted) return {};
        continue;
      }

      for (const sliceId of matchingCandidates) {
        const cur = currentManifest.slices[sliceId];
        const prev = priorManifest.slices[sliceId];
        if (!cur || !prev) continue;
        if (prev.hash === cur.hash && prev.jobName === cur.jobName) {
          reusePlan[sliceId] = {
            runId: String(run.id),
            runAttempt: manifestAttempt,
            jobAttempt: greenJobsByName.get(cur.jobName),
            jobName: cur.jobName,
            hash: cur.hash,
            headSha: run.head_sha,
          };
          remaining.delete(sliceId);
        }
      }
    }

    return budgetController.signal.aborted ? {} : reusePlan;
  } finally {
    clearTimeout(budgetTimer);
  }
}

/**
 * Fail-closed verifier executed in the aggregate `ci` / `rust-crates` job.
 * Independently re-verifies PR trust, current manifest integrity, and every cited
 * direct-execution witness against the live GitHub Actions API.
 */
export async function verifyReusePlan({ client, ctx, reusePlan, manifestArtifactName, manifestSha256 }) {
  if (!reusePlan || typeof reusePlan !== "object" || Array.isArray(reusePlan)) {
    throw new Error("REUSE_PLAN must be a JSON object");
  }
  const entries = Object.entries(reusePlan);
  if (entries.length === 0) {
    return { verifiedCount: 0, slices: [] };
  }

  // Strictly forbid ANY reuse outside eligible same-repo pull_request runs.
  const eligibility = evaluateEligibility(ctx);
  if (!eligibility.eligible) {
    throw new Error(`Slice reuse forbidden: ${eligibility.reason}`);
  }
  if (ctx.reuseAllowed !== true && ctx.reuseAllowed !== "true") {
    throw new Error("REUSE_PLAN is non-empty while REUSE_ALLOWED is not true");
  }
  if (!manifestArtifactName || !manifestSha256 || !/^[0-9a-f]{64}$/.test(manifestSha256)) {
    throw new Error("Missing or invalid current manifest artifact metadata");
  }

  // 1. Live PR trust verification.
  const livePr = await fetchLivePrAndVerifySameRepo(client, ctx);
  const currentRunId = String(ctx.runId ?? "");
  if (!/^[1-9][0-9]*$/.test(currentRunId)) {
    throw new Error("Missing or invalid GITHUB_RUN_ID");
  }

  // 2. Download & verify THIS run's own immutable manifest artifact (bound to prHeadSha too).
  const currentFetched = await fetchManifestFromRun(client, ctx.repository, currentRunId, manifestArtifactName, {
    workflow: ctx.workflow,
    repository: ctx.repository,
    repoId: ctx.baseRepoId,
    prNumber: ctx.prNumber,
    runId: currentRunId,
    prHeadSha: ctx.prHeadSha,
  });
  if (currentFetched.rawSha !== manifestSha256) {
    throw new Error(`Current manifest SHA-256 mismatch (${currentFetched.rawSha} != ${manifestSha256})`);
  }
  const currentManifest = currentFetched.manifest;
  const currentAttempt = Number(currentManifest.runAttempt);
  const ctxAttempt = ctx.runAttempt != null ? Number(ctx.runAttempt) : null;
  if (
    !Number.isInteger(currentAttempt)
    || currentAttempt < 1
    || (ctxAttempt !== null && (!Number.isInteger(ctxAttempt) || currentAttempt > ctxAttempt))
  ) {
    throw new Error(`Invalid current manifest runAttempt (${currentManifest.runAttempt}; ctx=${ctx.runAttempt ?? "unset"})`);
  }

  // 3. Group witnesses by (runId, runAttempt) and verify each directly against GitHub API.
  const byRunAttempt = new Map();
  for (const [sliceId, witness] of entries) {
    if (!witness || typeof witness !== "object") {
      throw new Error(`Malformed witness for slice '${sliceId}'`);
    }
    const wRunId = String(witness.runId ?? "");
    const wAttempt = Number(witness.runAttempt ?? 0);
    const wJobAttempt = Number(witness.jobAttempt ?? wAttempt);
    if (
      !/^[1-9][0-9]*$/.test(wRunId)
      || !Number.isInteger(wAttempt) || wAttempt < 1
      || !Number.isInteger(wJobAttempt) || wJobAttempt < wAttempt
    ) {
      throw new Error(`Invalid witness runId/runAttempt/jobAttempt for slice '${sliceId}'`);
    }
    if (wRunId === currentRunId && (wAttempt >= currentAttempt || wJobAttempt >= currentAttempt)) {
      throw new Error(`Witness for '${sliceId}' illegally cites current or future attempt (${wRunId} attempt ${wAttempt}/${wJobAttempt})`);
    }
    const curDef = currentManifest.slices[sliceId];
    if (!curDef) {
      throw new Error(`Reused slice '${sliceId}' is absent from current run manifest`);
    }
    if (witness.hash !== curDef.hash || witness.jobName !== curDef.jobName) {
      throw new Error(`Witness for '${sliceId}' disagrees with current run manifest`);
    }
    const key = `${wRunId}:${wAttempt}`;
    if (!byRunAttempt.has(key)) byRunAttempt.set(key, { runId: wRunId, runAttempt: wAttempt, items: [] });
    byRunAttempt.get(key).items.push({ sliceId, witness, jobAttempt: wJobAttempt });
  }

  const plannerName = plannerJobNameFor(ctx.workflow);
  const prefix = artifactPrefixFor(ctx.workflow);
  const expectedWorkflowPath = `.github/workflows/${ctx.workflow}`;

  for (const group of byRunAttempt.values()) {
    const priorRun = await client.getJson(`/repos/${ctx.repository}/actions/runs/${group.runId}`);
    if (priorRun?.event !== "pull_request") {
      throw new Error(`Prior run ${group.runId} is not a pull_request event (event=${priorRun?.event})`);
    }
    if (String(priorRun?.repository?.id ?? "") !== String(ctx.baseRepoId)) {
      throw new Error(`Prior run ${group.runId} repository id does not match base repo`);
    }
    if (String(priorRun?.head_repository?.id ?? "") !== String(ctx.baseRepoId)) {
      throw new Error(`Prior run ${group.runId} head repository id does not match base repo`);
    }
    if (priorRun?.head_branch !== livePr.head?.ref) {
      throw new Error(`Prior run ${group.runId} branch '${priorRun?.head_branch}' != PR branch '${livePr.head?.ref}'`);
    }
    if (extractPrNumber(priorRun) !== Number(ctx.prNumber)) {
      throw new Error(`Prior run ${group.runId} does not belong to PR #${ctx.prNumber}`);
    }
    if (typeof priorRun?.path !== "string" || priorRun.path !== expectedWorkflowPath) {
      throw new Error(`Prior run ${group.runId} workflow path '${priorRun?.path ?? "missing"}' != '${expectedWorkflowPath}'`);
    }

    const jobsByAttempt = new Map();
    const getJobsForAttempt = async attempt => {
      if (!jobsByAttempt.has(attempt)) {
        const list = await client.listPaginated(
          `/repos/${ctx.repository}/actions/runs/${group.runId}/attempts/${attempt}/jobs`,
          "jobs",
          3,
        );
        jobsByAttempt.set(attempt, list);
      }
      return jobsByAttempt.get(attempt);
    };

    const plannerJobs = await getJobsForAttempt(group.runAttempt);
    const plannerJob = plannerJobs.find(job => job?.name === plannerName);
    if (
      !plannerJob
      || plannerJob.status !== "completed"
      || plannerJob.conclusion !== "success"
      || Number(plannerJob.run_attempt) !== group.runAttempt
    ) {
      throw new Error(`Prior run ${group.runId} attempt ${group.runAttempt} planner job '${plannerName}' did not succeed in that attempt`);
    }

    const priorFetched = await fetchManifestFromRun(
      client,
      ctx.repository,
      group.runId,
      `${prefix}-a${group.runAttempt}`,
      {
        workflow: ctx.workflow,
        repository: ctx.repository,
        repoId: ctx.baseRepoId,
        prNumber: ctx.prNumber,
        runId: group.runId,
        runAttempt: group.runAttempt,
        prHeadSha: priorRun.head_sha,
      },
    );
    const priorManifest = priorFetched.manifest;

    for (const { sliceId, witness, jobAttempt } of group.items) {
      // Cross-attempt planner/job desync guard: when a witness cites a job from a later
      // "Re-run failed jobs" attempt (jobAttempt > runAttempt), prove that NO attempt in
      // (runAttempt, jobAttempt] re-executed the planner job (e.g., via "Re-run all jobs"
      // after removing ci:train), which would have changed the slice inputs/mode.
      for (let a = group.runAttempt + 1; a <= jobAttempt; a += 1) {
        const midJobs = await getJobsForAttempt(a);
        const midPlanner = midJobs.find(job => job?.name === plannerName);
        if (midPlanner && (midPlanner.run_attempt == null || Number(midPlanner.run_attempt) > group.runAttempt)) {
          throw new Error(
            `Prior run ${group.runId} re-executed planner '${plannerName}' in attempt ${a}, invalidating cross-attempt witness (${group.runAttempt} -> ${jobAttempt}) for '${sliceId}'`,
          );
        }
      }

      const attemptJobs = await getJobsForAttempt(jobAttempt);
      const targetJob = attemptJobs.find(job => job?.name === witness.jobName);
      if (
        !targetJob
        || targetJob.status !== "completed"
        || targetJob.conclusion !== "success"
        || Number(targetJob.run_attempt) !== jobAttempt
      ) {
        throw new Error(
          `Prior run ${group.runId} attempt ${jobAttempt} job '${witness.jobName}' did not directly succeed (status=${targetJob?.status ?? "missing"}, conclusion=${targetJob?.conclusion ?? "missing"}, run_attempt=${targetJob?.run_attempt ?? "missing"})`,
        );
      }
      const prevDef = priorManifest.slices[sliceId];
      if (!prevDef || prevDef.hash !== witness.hash || prevDef.jobName !== witness.jobName) {
        throw new Error(`Prior run ${group.runId} manifest hash mismatch for slice '${sliceId}'`);
      }
    }
  }

  return { verifiedCount: entries.length, slices: entries.map(([id]) => id).sort(compareAscii) };
}

async function runPlanCli({ workflow, manifestOut, githubOutput, summaryOut, rootDir, env }) {
  const counts = {
    linuxShards: envPositiveInt(env, "LINUX_SHARDS", 4),
    windowsShards: envPositiveInt(env, "WINDOWS_SHARDS", 8),
    macosShards: envPositiveInt(env, "MACOS_SHARDS", 4),
  };
  const fallback = defaultFreshOutputs(workflow, counts);
  const ctx = buildContextFromEnv(env, workflow);
  const eligibility = evaluateEligibility(ctx);

  if (!eligibility.eligible) {
    console.log(`slice-reuse: disabled (${eligibility.reason})`);
    writeOutputs(githubOutput, fallback);
    if (summaryOut && ctx.eventName === "pull_request") {
      appendFileSync(summaryOut, `**Incremental Slice Reuse**: disabled (${eligibility.reason}).\n\n`);
    }
    return 0;
  }

  try {
    const client = createGitHubClient({ token: ctx.ghToken, apiBase: env.GITHUB_API_URL || "https://api.github.com" });
    // Re-verify live PR trust before planning reuse (fail open on any error).
    await fetchLivePrAndVerifySameRepo(client, ctx);

    const allEntries = readGitTree(rootDir, "HEAD");
    const mergeCommitSha = safeGitRevParse(rootDir, "HEAD");
    const mergeTreeSha = safeGitRevParse(rootDir, "HEAD^{tree}");
    const baseParentSha = safeGitRevParse(rootDir, "HEAD^1^{commit}");

    let slices;
    let requestedSliceIds;
    if (workflow === "ci.yml") {
      const { requested, wantWindows, wantMacos } = requestedCiSlices(env, counts);
      requestedSliceIds = requested;
      const durationsPath = resolve(rootDir, "scripts/ci/test-durations.tsv");
      const winDurationsPath = resolve(rootDir, "scripts/ci/test-durations.windows.tsv");
      const changedFiles = baseParentSha ? safeGitDiffNames(rootDir, baseParentSha, "HEAD") : null;
      slices = computeCiSliceHashes(allEntries, {
        rootDir,
        eventName: ctx.eventName,
        ciScope: envBool(env, "CI_SCOPE"),
        fastLane: envBool(env, "FAST_LANE"),
        guiChanged: envBool(env, "GUI_CHANGED"),
        desktopScope: envBool(env, "DESKTOP_SCOPE"),
        windowsRequested: wantWindows,
        macosRequested: wantMacos,
        linuxShards: counts.linuxShards,
        windowsShards: counts.windowsShards,
        macosShards: counts.macosShards,
        durationsTsv: existsSync(durationsPath) ? readFileSync(durationsPath, "utf8") : "",
        windowsDurationsTsv: existsSync(winDurationsPath) ? readFileSync(winDurationsPath, "utf8") : "",
        baseParentSha,
        prHeadSha: ctx.prHeadSha,
        changedFiles,
      });
    } else {
      requestedSliceIds = requestedRustSlices(env);
      slices = computeRustSliceHashes(allEntries, {
        crates: env.RUST_CRATES ?? "",
        bun: envBool(env, "RUST_BUN"),
        wasm: envBool(env, "RUST_WASM"),
      });
    }

    const manifest = {
      schemaVersion: SCHEMA_VERSION,
      workflow,
      repository: ctx.repository,
      repoId: String(ctx.baseRepoId),
      prNumber: Number(ctx.prNumber),
      headRef: ctx.headRef,
      baseRef: ctx.baseRef,
      runId: String(ctx.runId),
      runAttempt: ctx.runAttempt,
      prHeadSha: ctx.prHeadSha,
      mergeCommitSha,
      mergeTreeSha,
      slices,
    };

    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestSha256 = createHash("sha256").update(manifestText, "utf8").digest("hex");
    const artifactName = `${artifactPrefixFor(workflow)}-a${ctx.runAttempt}`;

    if (manifestOut) {
      mkdirSync(dirname(manifestOut), { recursive: true });
      writeFileSync(manifestOut, manifestText, "utf8");
    }

    let reusePlan = {};
    let note = "";
    try {
      reusePlan = await findReusedSlices({ client, ctx, currentManifest: manifest, requestedSliceIds });
    } catch (error) {
      note = `API lookup failed open (${error instanceof Error ? error.message : String(error)}); running all slices freshly.`;
      console.log(`::warning::slice-reuse: ${note}`);
      reusePlan = {};
    }

    const outputs = {
      ...fallback,
      reuse_allowed: "true",
      manifest_ready: "true",
      manifest_artifact_name: artifactName,
      manifest_sha256: manifestSha256,
      reuse_plan: JSON.stringify(reusePlan),
    };

    if (workflow === "ci.yml") {
      const scalarMap = [
        ["static", "run_static"],
        ["gates", "run_gates"],
        ["test-changed", "run_test_changed"],
        ["docker-smoke", "run_docker_smoke"],
        ["keyring-smoke", "run_keyring_smoke"],
        ["npm-global-smoke", "run_npm_global_smoke"],
        ["docs-site-build", "run_docs_site_build"],
        ["desktop-shell", "run_desktop_shell"],
        ["setup-action", "run_setup_action"],
        ["remote-helper", "run_remote_helper"],
      ];
      for (const [sliceId, outKey] of scalarMap) {
        outputs[outKey] = reusePlan[sliceId] ? "false" : "true";
      }

      const matrixMap = [
        ["test", counts.linuxShards, "run_test", "test_shards"],
        ["platform-windows", counts.windowsShards, "run_platform_windows", "windows_shards"],
        ["platform-macos", counts.macosShards, "run_platform_macos", "macos_shards"],
      ];
      for (const [prefixId, total, runKey, shardsKey] of matrixMap) {
        const allIds = Array.from({ length: total }, (_, i) => i + 1);
        const remainingShards = allIds.filter(s => !reusePlan[`${prefixId}:${s}/${total}`]);
        if (remainingShards.length === 0) {
          outputs[runKey] = "false";
          // Keep matrix output non-empty defensively even when job is skipped.
          outputs[shardsKey] = JSON.stringify(allIds);
        } else {
          outputs[runKey] = "true";
          outputs[shardsKey] = JSON.stringify(remainingShards);
        }
      }
    } else {
      outputs.run_check = reusePlan["rust-check"] ? "false" : "true";
      outputs.run_package = reusePlan["rust-package"] ? "false" : "true";
      outputs.run_parity = reusePlan["rust-parity"] ? "false" : "true";
      outputs.run_netns_parity = reusePlan["rust-netns-parity"] ? "false" : "true";
    }

    writeOutputs(githubOutput, outputs);
    const summary = formatReuseSummary(workflow, requestedSliceIds, slices, reusePlan, note);
    console.log(summary);
    if (summaryOut) appendFileSync(summaryOut, `${summary}\n`);
    return 0;
  } catch (error) {
    // Fail-open in planner: any unexpected error runs all slices freshly.
    const msg = error instanceof Error ? error.message : String(error);
    console.log(`::warning::slice-reuse plan failed open: ${msg}`);
    writeOutputs(githubOutput, fallback);
    if (summaryOut) {
      appendFileSync(summaryOut, `**Incremental Slice Reuse**: failed open (${msg}); running all slices freshly.\n\n`);
    }
    return 0;
  }
}

async function runVerifyCli({ workflow, env }) {
  const ctx = buildContextFromEnv(env, workflow);
  const rawPlan = (env.REUSE_PLAN ?? "").trim();
  const parsedPlan = rawPlan === "" ? {} : JSON.parse(rawPlan);
  const client = createGitHubClient({ token: ctx.ghToken, apiBase: env.GITHUB_API_URL || "https://api.github.com" });
  const result = await verifyReusePlan({
    client,
    ctx,
    reusePlan: parsedPlan,
    manifestArtifactName: env.MANIFEST_ARTIFACT_NAME ?? "",
    manifestSha256: env.MANIFEST_SHA256 ?? "",
  });
  console.log(`slice-reuse verify: verified ${result.verifiedCount} reused slice(s) [${result.slices.join(", ")}]`);
  return 0;
}

function parseCli(argv) {
  const subcommand = argv[0];
  let workflow = "";
  let manifestOut = "";
  let githubOutput = process.env.GITHUB_OUTPUT ?? "";
  let summaryOut = process.env.GITHUB_STEP_SUMMARY ?? "";

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === "--workflow") workflow = next();
    else if (arg === "--manifest-out") manifestOut = next();
    else if (arg === "--github-output") githubOutput = next();
    else if (arg === "--summary-out") summaryOut = next();
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!SUPPORTED_WORKFLOWS.includes(workflow)) {
    throw new Error(`--workflow must be one of: ${SUPPORTED_WORKFLOWS.join(", ")}`);
  }
  return { subcommand, workflow, manifestOut, githubOutput, summaryOut };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  (async () => {
    try {
      const cli = parseCli(process.argv.slice(2));
      if (cli.subcommand === "plan") {
        process.exitCode = await runPlanCli({ ...cli, rootDir: process.cwd(), env: process.env });
      } else if (cli.subcommand === "verify") {
        process.exitCode = await runVerifyCli({ ...cli, env: process.env });
      } else {
        console.error("usage: slice-reuse.mjs <plan|verify> --workflow <ci.yml|rust-crates.yml> [--manifest-out <path>]");
        process.exitCode = 64;
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`::error::slice-reuse failed: ${msg}`);
      process.exitCode = 1;
    }
  })();
}
