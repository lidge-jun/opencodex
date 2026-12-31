import { appendFileSync } from "node:fs";

export function writeOutputs(outputPath, map) {
  if (!outputPath) return;
  const lines = [];
  for (const [key, value] of Object.entries(map)) {
    const str = String(value);
    if (str.includes("\n")) {
      throw new Error(`Refusing multiline output for ${key}`);
    }
    lines.push(`${key}=${str}`);
  }
  appendFileSync(outputPath, `${lines.join("\n")}\n`);
}

export function defaultFreshOutputs(workflow, counts) {
  if (workflow === "ci.yml") {
    const fullShards = n => JSON.stringify(Array.from({ length: n }, (_, i) => i + 1));
    return {
      reuse_allowed: "false",
      manifest_ready: "false",
      manifest_artifact_name: "",
      manifest_sha256: "",
      reuse_plan: "{}",
      run_static: "true",
      run_gates: "true",
      run_test: "true",
      run_test_changed: "true",
      run_docker_smoke: "true",
      run_keyring_smoke: "true",
      run_npm_global_smoke: "true",
      run_docs_site_build: "true",
      run_desktop_shell: "true",
      run_setup_action: "true",
      run_remote_helper: "true",
      run_platform_windows: "true",
      run_platform_macos: "true",
      test_shards: fullShards(counts.linuxShards),
      windows_shards: fullShards(counts.windowsShards),
      macos_shards: fullShards(counts.macosShards),
    };
  }
  return {
    reuse_allowed: "false",
    manifest_ready: "false",
    manifest_artifact_name: "",
    manifest_sha256: "",
    reuse_plan: "{}",
    run_check: "true",
    run_package: "true",
    run_parity: "true",
    run_netns_parity: "true",
  };
}

export function formatReuseSummary(workflow, requestedSliceIds, slices, reusePlan, note) {
  const reusedCount = requestedSliceIds.filter(id => Boolean(reusePlan[id])).length;
  const lines = [
    `### Incremental Slice Reuse (\`${workflow}\`): ${reusedCount}/${requestedSliceIds.length} slices reused`,
    "",
  ];
  if (note) lines.push(`> ${note}`, "");
  if (requestedSliceIds.length > 0) {
    lines.push("| Slice | Job | Decision | Hash |", "|---|---|---|---|");
    for (const id of requestedSliceIds) {
      const def = slices[id];
      const w = reusePlan[id];
      const decision = w ? `reused (run \`${w.runId}\` attempt ${w.runAttempt})` : "fresh";
      const shortHash = def ? def.hash.slice(0, 19) : "n/a";
      lines.push(`| \`${id}\` | ${def?.jobName ?? id} | ${decision} | \`${shortHash}\` |`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function envBool(env, name) {
  return env[name] === "true";
}

export function envPositiveInt(env, name, fallback) {
  const raw = env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function buildContextFromEnv(env, workflow) {
  return {
    workflow,
    eventName: env.EVENT_NAME ?? "",
    repository: env.GITHUB_REPOSITORY ?? "",
    runId: env.GITHUB_RUN_ID ?? "",
    runAttempt: envPositiveInt(env, "GITHUB_RUN_ATTEMPT", 1),
    actor: env.GITHUB_ACTOR ?? "",
    prNumber: env.PR_NUMBER ?? "",
    prHeadSha: env.PR_HEAD_SHA ?? "",
    headRef: env.PR_HEAD_REF ?? "",
    baseRef: env.PR_BASE_REF ?? "",
    headRepoFullName: env.PR_HEAD_REPO_FULL_NAME ?? "",
    headRepoId: env.PR_HEAD_REPO_ID ?? "",
    baseRepoId: env.PR_BASE_REPO_ID ?? "",
    prAuthor: env.PR_AUTHOR ?? "",
    noReuseLabel: envBool(env, "NO_REUSE_LABEL") || envBool(env, "WANT_NO_REUSE"),
    reuseAllowed: envBool(env, "REUSE_ALLOWED"),
    ghToken: env.GH_TOKEN ?? "",
  };
}

export function requestedCiSlices(env, counts) {
  const ciScope = envBool(env, "CI_SCOPE");
  const fastLane = envBool(env, "FAST_LANE");
  const guiChanged = envBool(env, "GUI_CHANGED");
  const docs = envBool(env, "DOCS_SCOPE");
  const packaging = envBool(env, "PACKAGING_SCOPE");
  const desktop = envBool(env, "DESKTOP_SCOPE");
  const native = envBool(env, "NATIVE_SCOPE");
  const docker = envBool(env, "DOCKER_SCOPE");
  const keyring = envBool(env, "KEYRING_SCOPE");
  const setupAction = envBool(env, "SETUP_ACTION_SCOPE");
  const remoteHelper = envBool(env, "REMOTE_HELPER_SCOPE");
  const wantTrain = envBool(env, "WANT_TRAIN");
  const windowsSensitive = envBool(env, "WINDOWS_SENSITIVE");
  const wantWindows = envBool(env, "WANT_WINDOWS") || (wantTrain && windowsSensitive);
  const wantMacos = envBool(env, "WANT_MACOS");

  const requested = ["static"];
  if (ciScope) {
    // When GUI_CHANGED=true, `gates` uploads commit-specific `dashboard-preview-${{ github.sha }}`,
    // so keep `gates` fresh instead of reusing an earlier run.
    if (!guiChanged) requested.push("gates");
    if (fastLane) {
      requested.push("test-changed");
    } else {
      for (let s = 1; s <= counts.linuxShards; s += 1) requested.push(`test:${s}/${counts.linuxShards}`);
    }
    if (docker) requested.push("docker-smoke");
    if (keyring) requested.push("keyring-smoke");
    if (native || desktop) requested.push("desktop-shell");
  }
  if (packaging) requested.push("npm-global-smoke");
  if (docs) requested.push("docs-site-build");
  if (setupAction) requested.push("setup-action");
  if (remoteHelper) requested.push("remote-helper");
  if (wantWindows) {
    for (let s = 1; s <= counts.windowsShards; s += 1) requested.push(`platform-windows:${s}/${counts.windowsShards}`);
  }
  if (wantMacos) {
    for (let s = 1; s <= counts.macosShards; s += 1) requested.push(`platform-macos:${s}/${counts.macosShards}`);
  }
  return { requested, wantWindows, wantMacos };
}

export function requestedRustSlices(env) {
  const requested = [];
  if ((env.RUST_CRATES ?? "").trim().length > 0) requested.push("rust-check");
  if (envBool(env, "RUST_PACKAGE")) requested.push("rust-package");
  if (envBool(env, "RUST_PARITY")) requested.push("rust-parity");
  if (envBool(env, "RUST_NETNS")) requested.push("rust-netns-parity");
  return requested;
}
