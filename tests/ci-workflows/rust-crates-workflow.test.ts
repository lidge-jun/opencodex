/**
 * .github/workflows/rust-crates.yml checks the native crates ci.yml does not: which crates a change
 * selects, what runs for each, and that the workflow reports a result on every pull request.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  CHECKED_BY_CI_YML, CHECKED_WITH_FAMILY, CHECK_INPUTS, NETNS_INPUTS, PACKAGE_INPUTS, PARITY_INPUTS, REQUIRED_CRATES, discoverCrates, pathDependencies,
  selectCrates, selectsNetnsParity, selectsPackageCheck, selectsParity,
} from "../../scripts/ci/rust-crates";
import { checkPortPolicy, checkPreExec } from "../../scripts/ci/rust-port-policy";
import { withoutGitRepositoryEnv } from "../../scripts/git-repository-env";
import { fixtureGitEnv } from "../helpers/git-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

type Step = { name?: string; uses?: string; if?: string; run?: string; env?: Record<string, string>; with?: Record<string, string | number> };
type Job = { name?: string; if?: string; needs?: string | string[]; steps: Step[]; strategy?: { matrix: { os: string } } };
const load = (file: string) => Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", file), "utf8")) as {
  on: Record<string, unknown>; permissions: unknown; env: Record<string, string>; jobs: Record<string, Job>;
};
const workflow = load("rust-crates.yml");
const step = (job: string, name: string): Step => {
  const found = workflow.jobs[job]?.steps.find(candidate => candidate.name === name);
  if (!found) throw new Error("no step " + name + " in " + job);
  return found;
};

const tracked = Bun.spawnSync(["git", "ls-files", "-z", "--", "native"], { cwd: repoPath(), env: withoutGitRepositoryEnv(process.env) }).stdout.toString().split("\0").filter(Boolean);
const readRepo = (path: string): string => readFileSync(repoPath(...path.split("/")), "utf8");
const crates = discoverCrates(tracked, readRepo);
const all = selectCrates(crates, null);
const checked = all.filter(dir => !CHECKED_BY_CI_YML.includes(dir));
const select = (...changed: string[]): string[] => selectCrates(crates, changed);

const copies = ["agents/grok_xai_oauth.rs", "agents/grok_xai_oauth_tests.rs"]
  .map(name => "native/ocx-acp/src/engine_acp/" + name);

describe("Rust port policy", () => {
  const owned = crates.map(crate => crate.dir).filter(dir => !dir.startsWith("native/goat2/"));
  const check = (files: Record<string, string> = {}) =>
    checkPortPolicy([...tracked, ...Object.keys(files)], owned, file => files[file] ?? readRepo(file));

  test("the configured workflow and native toolchains must both meet the 1.95 floor", () => {
    const configured = (version: string) => ({ ".github/workflows/rust-crates.yml": `env: { RUST_VERSION: "${version}" }` });
    for (const version of ["1.94.0", "0.99", "1.9", "1.95oops", ""]) {
      expect(() => check(configured(version)), version).toThrow(">= 1.95");
    }
    for (const version of ["1.95", "1.95.0", "1.100", "2.0.0"]) check(configured(version));
    expect(tracked).not.toContain("native/rust-toolchain.toml");
  });

  test("all owned packages inherit the same rules and upstream packages stay outside the policy", () => {
    check();
    check({ "native/goat2/clippy.toml": "", "native/goat2/crates/goat2-secret-redaction/Cargo.toml": "" });
    for (const name of ["clippy.toml", ".clippy.toml"]) {
      expect(() => check({ ["native/ocx-host/" + name]: "" })).toThrow("shadows");
    }
    expect(() => check({ "native/ocx-protocol/Cargo.toml": '[lints.clippy]\ndisallowed_methods = "allow"' })).toThrow("deny");
    expect(() => check({ "native/Cargo.toml": '[workspace]\nmembers = ["ocx-protocol"]\n[workspace.lints.clippy]\ndisallowed_methods = "warn"\n' })).toThrow("deny");
    expect(() =>
      checkPortPolicy(
        [...tracked, "native/sub/Cargo.toml", "native/sub/rogue/Cargo.toml"],
        [...owned, "native/sub/rogue"],
        file =>
          ({
            "native/sub/Cargo.toml": '[workspace]\nmembers = ["rogue"]\n[workspace.lints.clippy]\ndisallowed_methods = "allow"\n',
            "native/sub/rogue/Cargo.toml": '[package]\nname = "rogue"\n[lints]\nworkspace = true\n',
          })[file] ?? readRepo(file),
      ),
    ).toThrow("deny");
    expect(() => check({ "native/clippy.toml": "disallowed-methods = []" })).toThrow("tokio::spawn");
  });

  test("module expectations on upstream copies cannot silently cover new calls", () => {
    for (const file of copies) {
      expect(() => checkPortPolicy(tracked.filter(path => path !== file), owned, readRepo)).toThrow("review the Clippy exception");
      const source = readRepo(file);
      check({ [file]: source.replace(/\r?\n/g, "\r\n") });
      for (const call of ["tokio::spawn(async {})", "std::process::exit(1)", 'std::process::Command::new("test")', "cmd.pre_exec(|| Ok(()))"]) {
        expect(() => check({ [file]: source + `\nfn added() { ${call}; }\n` })).toThrow("review the Clippy exception");
      }
    }
  });

  test("the Unix exception covers only the original callback until its expiry", () => {
    const src = readRepo("native/ocx-child/src/platform.rs");
    const expiry = Date.parse("2027-06-30T00:00:00Z");
    checkPreExec(src, expiry - 1);
    expect(() => checkPreExec(src, expiry)).toThrow("expired");
    for (const invalid of [
      src.replace("PH-14 expires", "no expiry"),
      src.replace("spawn_detached_serve(", "another_function("),
      src.replace("cmd.pre_exec", "cmd.before_exec"),
      src.replace("cmd.pre_exec", "cmd.pre_exec(|| Ok(())); cmd.pre_exec"),
      src.replace("let _ = setsid();", "std::thread::yield_now();"),
    ]) expect(() => checkPreExec(invalid, expiry - 1)).toThrow("pre_exec");
    checkPreExec("fn removed() {}", expiry);
  });

  test("the optional port template needs real answers and lists every semantics ID once", () => {
    const template = readRepo(".github/PULL_REQUEST_TEMPLATE/port.md");
    const quality = require(repoPath(".github", "scripts", "pr-quality.cjs"));
    expect(quality.assessPrDescription(template).ok).toBe(false);
    const visible = template.replace(/<!--[\s\S]*?-->/g, "");
    expect(quality.assessPrDescription(visible).ok).toBe(false);
    expect(quality.assessPrDescription(visible.replaceAll("[ ]", "[x]")).ok).toBe(false);
    expect(template.match(/^## .+$/gm)).toEqual(["## Summary", "## Verification", "## Checklist"]);
    expect(template.match(/\bS\d\d\b/g)).toEqual(Array.from({ length: 22 }, (_, i) => "S" + String(i + 1).padStart(2, "0")));
    const rows = template.split("\n").filter(line => /^- \[ \] S\d\d /.test(line));
    expect(rows).toHaveLength(22);
    expect(rows[6]).toContain("UTF-16");
    expect(rows[16]).toContain("CREATE_NO_WINDOW");
    expect(rows[16]).toContain("pre_exec");
    expect(template).toContain("yes or no for each feature");
    const [implementer, reviewer] = visible.split("### Implementer checklist")[1]!.split("### Reviewer checklist");
    for (const section of [implementer, reviewer]) expect(section?.match(/^- \[ \] .+/gm)).toHaveLength(11);
    expect(implementer).toContain("blockers[]");
    expect(implementer).toContain("turn coordinator");
    expect(reviewer).toContain("M1 and M2");
    expect(reviewer).toContain("NOT RUN");
    const filled = template.replace("## Summary", "## Summary\nPort the TypeScript CLI parser for zero and omitted timeout values into the Rust configuration loader.")
      .replace("## Verification", "## Verification\nExisting timeout parity cases and the new zero-value case passed on both engines.");
    expect(quality.assessPrDescription(filled).ok).toBe(true);
  });
});

describe("crate discovery", () => {
  test("every native crate is checked here or by ci.yml", () => {
    const packages = tracked.filter(path => path.endsWith("/Cargo.toml") && /^\[package\]/m.test(readRepo(path)))
      .map(path => path.slice(0, -"/Cargo.toml".length));
    expect(packages.length).toBeGreaterThanOrEqual(REQUIRED_CRATES.length + CHECKED_BY_CI_YML.length);
    expect(all).toEqual(packages.sort());
    const ci = readFileSync(repoPath(".github", "workflows", "ci.yml"), "utf8");
    for (const dir of CHECKED_BY_CI_YML) expect(ci).toContain("cargo test --locked --manifest-path " + dir + "/Cargo.toml");
  });

  test("fails when a required crate has no manifest", () => {
    expect(() => discoverCrates(tracked.filter(path => !path.startsWith("native/ocx-host/")), readRepo)).toThrow("native/ocx-host");
  });

  test("refuses a crate directory a shell would split or expand", () => {
    for (const dir of ["native/a b", "native/$(id)", "native/a;b", "native/a\nb"]) {
      const read = (path: string) => path === dir + "/Cargo.toml" ? "[package]\nname = \"x\"\n" : readRepo(path);
      expect(() => discoverCrates([...tracked, dir + "/Cargo.toml"], read), dir).toThrow("unsupported crate directory");
    }
  });

  test("reads path dependencies from every dependency table", () => {
    expect(pathDependencies("native/x", Bun.TOML.parse([
      "[dependencies]", "a = { path = \"../a/\" }", "serde = \"1\"",
      "[dev-dependencies]", "b = { path = \"../b\", version = \"1\" }",
      "[build-dependencies.c]", "path = \"../../native/c\"",
      "[target.'cfg(unix)'.dependencies]", "d = { path = \"d\" }",
      "[workspace.dependencies]", "e = { path = \"../e\" }",
      "[patch.crates-io]", "f = { path = \"../f\" }",
    ].join("\n")) as Record<string, unknown>)).toEqual(["native/a", "native/b", "native/c", "native/e", "native/f", "native/x/d"]);
  });
});

describe("crate selection", () => {
  test("shared Rust port policy changes reach both CI-owned packages as well", () => {
    for (const file of ["native/clippy.toml", "native/deny.toml", "scripts/check-rust-layers.ts", "scripts/ci/check-port-lints.ts", "scripts/ci/rust-port-policy.ts"]) {
      expect(select(file), file).toEqual(all);
    }
  });

  test("a crate selects itself and the crates that depend on it", () => {
    expect(select("native/ocx-acp/src/pool.rs")).toEqual(["native/ocx-acp"]);
    expect(select("native/ocx-host/build.rs")).toEqual(["native/ocx-host"]);
    expect(select("native/ocx-protocol/src/lib.rs")).toEqual(["native/ocx-acp", "native/ocx-core-wasm", "native/ocx-host", "native/ocx-protocol"]);
    for (const file of ["native/Cargo.toml", "native/Cargo.lock"]) expect(select(file), file).toEqual(REQUIRED_CRATES);
  });

  test("the fake agy fixture selects ocx-acp, whose tests run it", () => {
    expect(readRepo("native/ocx-acp/tests/common/mod.rs")).toContain('.join("agy-acp")');
    expect(select("tests/fixtures/agy-acp/fake-agy.ts")).toEqual(["native/ocx-acp"]);
  });

  test("unrelated changes select nothing and the check's own files select everything", () => {
    expect(select("src/router.ts", "native/BUILDING.md", "native/ocx-child/src/cli.rs", "native/ocx-acp-notes.md")).toEqual([]);
    for (const path of CHECK_INPUTS) {
      expect(readFileSync(repoPath(...path.split("/")), "utf8").length).toBeGreaterThan(0);
      expect(select(path)).toEqual(checked);
    }
  });

  test("the package check follows native/, which ci.yml's own filter leaves out", () => {
    for (const path of ["native/ocx-child/Cargo.toml", "native/goat2/core/src/lib.rs", CHECK_INPUTS[0]!, ...PACKAGE_INPUTS]) {
      expect(selectsPackageCheck([path]), path).toBe(true);
    }
    for (const path of PACKAGE_INPUTS) expect(readRepo(path).length).toBeGreaterThan(0);
    expect(selectsPackageCheck(["src/router.ts", "docs/native/x.md"])).toBe(false);
    expect(selectsPackageCheck(null)).toBe(true);
  });

  test("the engine comparison follows ocx-host, its dependencies, the harness and its own wiring", () => {
    const files = ["native/ocx-host/src/main.rs", "native/Cargo.toml", "native/Cargo.lock", "native/ocx-protocol/src/lib.rs",
      "native/ocx-e2e/verifier/comparator.ts", "native/ocx-e2e/upstream/server.ts", ".github/actions/setup-project-bun/action.yml"];
    for (const path of [...files, ...PARITY_INPUTS.filter(input => !input.endsWith("/")), ...CHECK_INPUTS]) {
      expect(readRepo(path).length, path).toBeGreaterThan(0);
      expect(selectsParity(crates, [path]), path).toBe(true);
    }
    expect(selectsParity(crates, null)).toBe(true);
    for (const path of ["README.md", "docs-site/index.md", "native/BUILDING.md", "native/ocx-acp/src/lib.rs", "native/ocx-e2e-notes.md", "src/router.ts"]) {
      expect(selectsParity(crates, [path]), path).toBe(false);
    }
    expect(selectsParity(crates, [])).toBe(false);
    expect(() => selectsParity([], ["README.md"])).toThrow("native/ocx-host");
  });
});

test("the namespace suites follow the TypeScript engine, the harness, the suites and their runner", () => {
  // One suite builds ocx-child, so the crates it links count as well, directly or through another one.
  const files = ["native/ocx-child/src/relay.rs", "native/Cargo.toml", "native/Cargo.lock", "native/ocx-acp/src/lib.rs", "native/goat2/crates/goat2-usage/src/lib.rs", "src/router.ts",
    "native/ocx-e2e/drive/network.ts", "tests/e2e-style/parity-pool-d12.test.ts", "tests/helpers/netns.ts",
    "tests/fixtures/homes/v2.100.38/linux-x64/clean/usage.jsonl", "scripts/ci/netns-parity-e2e.ts", "scripts/ci/native-parity.ts"];
  for (const path of [...files, ...NETNS_INPUTS.filter(input => !input.endsWith("/")), ...CHECK_INPUTS]) expect(selectsNetnsParity(crates, [path]), path).toBe(true);
  expect(selectsNetnsParity(crates, null)).toBe(true);
  for (const path of ["README.md", "gui/src/main.tsx", "docs-site/index.md", "native/ocx-host/src/lib.rs", "tests/router/a.test.ts"]) {
    expect(selectsNetnsParity(crates, [path]), path).toBe(false);
  }
  expect(selectsNetnsParity(crates, [])).toBe(false);
  expect(() => selectsNetnsParity([], ["README.md"])).toThrow("native/ocx-child");
});

describe("crates added later", () => {
  const discoverWith = (added: Record<string, string>) => discoverCrates([...tracked, ...Object.keys(added)], path => added[path] ?? readRepo(path));

  test("a dependency on a crate ci.yml checks is followed through it", () => {
    const added = discoverWith({ "native/later/Cargo.toml": "[package]\nname = \"later\"\n[dependencies]\nopencodex-child = { path = \"../ocx-child\" }\n" });
    expect(selectCrates(added, ["native/ocx-acp/src/lib.rs"])).toEqual(["native/later", "native/ocx-acp"]);
    expect(selectCrates(added, ["native/ocx-child/src/lib.rs"])).toEqual(["native/later"]);
  });

  test("a workspace's own manifest and lockfile select its members", () => {
    const added = discoverWith({
      "native/later/Cargo.toml": "[workspace]\nmembers = [\"one\"]\n",
      "native/later/one/Cargo.toml": "[package]\nname = \"one\"\n",
    });
    for (const file of ["Cargo.toml", "Cargo.lock"]) expect(selectCrates(added, ["native/later/" + file]), file).toEqual(["native/later/one"]);
  });
});

describe("the native/goat2 family", () => {
  const added: Record<string, string> = {
    "native/goat2/Cargo.toml": "[workspace]\nmembers = [\"core\", \"wire\"]\n[workspace.dependencies]\nocx-protocol = { path = \"../ocx-protocol\" }\n",
    "native/goat2/core/Cargo.toml": "[package]\nname = \"core\"\n[dependencies]\nocx-protocol.workspace = true\n",
    "native/goat2/wire/Cargo.toml": "[package]\nname = \"wire\"\n",
    "native/uses-goat2/Cargo.toml": "[package]\nname = \"uses\"\n[dependencies]\ncore = { path = \"../goat2/core\" }\n",
  };
  const isFamily = (path: string) => path.startsWith("native/goat2/") || path.startsWith("native/uses-goat2/");
  const withFamily = discoverCrates([...tracked.filter(path => !isFamily(path)), ...Object.keys(added)], path => added[path] ?? readRepo(path));
  const family = ["native/goat2/core", "native/goat2/wire"];

  test("its absence is not an error", () => {
    expect(selectCrates(discoverCrates(tracked.filter(path => !isFamily(path)), readRepo), null)).toEqual([...REQUIRED_CRATES, ...CHECKED_BY_CI_YML].sort());
  });

  test("each member is checked, and the workspace manifest is not a crate", () => {
    expect(selectCrates(withFamily, null)).toEqual([...family, ...REQUIRED_CRATES, ...CHECKED_BY_CI_YML, "native/uses-goat2"].sort());
  });

  test("a change anywhere in it selects every member and the crates that depend on it", () => {
    for (const path of ["native/goat2/Cargo.lock", "native/goat2/wire/src/lib.rs"]) {
      expect(selectCrates(withFamily, [path]), path).toEqual([...family, ...CHECKED_WITH_FAMILY, "native/uses-goat2"]);
    }
  });

  test("a change of the real family checks its crates and each ocx crate that is built with it", () => {
    const members = checked.filter(dir => dir.startsWith("native/goat2/"));
    expect(members).toContain("native/goat2/crates/goat2-secret-redaction");
    for (const path of ["native/goat2/family.lock", "native/goat2/packages/secret-redaction/rules.json"]) {
      expect(select(path), path).toEqual([...members, "native/ocx-acp", "native/ocx-child", "native/ocx-core-wasm"]);
    }
    expect(select("native/goat2-notes.md")).toEqual([]);
    // Together with a file of the check itself, too. ci.yml does not look at native/goat2.
    for (const path of CHECK_INPUTS) expect(select(path, "native/goat2/family.lock"), path).toEqual([...checked, "native/ocx-child"].sort());
  });

  test("a dependency declared in the workspace manifest selects the members", () => {
    expect(selectCrates(withFamily, ["native/ocx-protocol/src/lib.rs"]))
      .toEqual([...family, "native/ocx-acp", "native/ocx-core-wasm", "native/ocx-host", "native/ocx-protocol", "native/uses-goat2"]);
  });
});

describe("the workflow", () => {
  test("starts on every pull request, never on a push, and reads only the repository", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["pull_request", "workflow_dispatch"]);
    expect(workflow.on.pull_request).toBeNull();
    expect(workflow.permissions).toEqual({ contents: "read" });
  });

  test("a pull request is compared with its base and a manual run takes every crate", () => {
    const run = step("changes", "Select crates").run!;
    expect(run).toContain("bun scripts/ci/rust-crates.ts --base 'HEAD^1'\n");
    expect(run).toContain("bun scripts/ci/rust-crates.ts --all\n");
    expect(step("changes", "Checkout").with?.["fetch-depth"]).toBe(2);
    const layers = step("changes", "Check Rust workspace layers and TLS policy");
    expect(layers.if).toBeUndefined();
    expect(layers.run).toBe("bun scripts/check-rust-layers.ts");
  });

  test("each run compares native/goat2 with its lock before anything can be skipped", () => {
    const family = step("changes", "Compare native/goat2 with family.lock");
    expect(family.if).toBeUndefined();
    expect(workflow.jobs.changes?.if).toBeUndefined();
    const [manual, pullRequest] = family.run!.split("\nelse\n");
    expect(manual).toContain("bun run family:check --release");
    expect(pullRequest!.trim()).toBe("bun run family:check\nfi");
  });

  test("a changed lock is compared with the upstream repository itself", () => {
    const upstream = step("changes", "Compare a changed family.lock with upstream");
    expect(upstream.if).toBeUndefined();
    expect(upstream.env).toEqual({ UPSTREAM: "https://github.com/goat-si/goat" });
    expect(upstream.run).toContain("git diff --quiet 'HEAD^1' HEAD -- native/goat2/family.lock");
    expect(upstream.run).toContain('bun run family:check --upstream "$clone"');
  });

  test("the package job compiles what it unpacks", () => {
    expect(step("package", "Resolve and compile the packaged crates").env?.OCX_PACKAGED_RUST_CHECK).toBe("1");
    expect(readRepo("tests/ci-workflows/package-native-sources.test.ts")).toContain('process.env.OCX_PACKAGED_RUST_CHECK !== "1"');
  });

  test("pull requests run Linux only", () => {
    expect(workflow.jobs.check?.strategy?.matrix.os).toBe(
      "${{ fromJSON(github.event_name == 'pull_request' && '[\"ubuntu-latest\"]' || '[\"ubuntu-latest\",\"macos-latest\",\"windows-latest\"]') }}",
    );
  });

  test("the Rust version is pinned for the installation and for each Cargo run", () => {
    expect(workflow.env.RUST_VERSION).toBe("1.95");
    const steps = Object.values(workflow.jobs).flatMap(job => job.steps);
    const setups = steps.filter(candidate => candidate.uses?.startsWith("dtolnay/rust-toolchain@"));
    expect(setups.map(setup => setup.with?.toolchain)).toEqual(["check", "package", "parity", "netns-parity"].map(() => "${{ env.RUST_VERSION }}"));
    expect(step("parity", "Build ocx-host").env?.RUSTUP_TOOLCHAIN).toBe("${{ env.RUST_VERSION }}");
    expect(step("netns-parity", "Run the network namespace suites").env?.RUSTUP_TOOLCHAIN).toBe("${{ env.RUST_VERSION }}");
    for (const name of ["Format, lint and test", "Build ocx-core-wasm for WebAssembly"]) {
      expect(step("check", name).env?.RUSTUP_TOOLCHAIN).toBe("${{ env.RUST_VERSION }}");
    }
  });

  test("the parity job builds the host from its own checkout and lets nothing pass over a failure", () => {
    const job = workflow.jobs.parity! as Job & { "runs-on": string; "continue-on-error"?: unknown; permissions?: unknown; env?: unknown };
    expect(job.needs).toBe("changes");
    expect(job.if).toBe("needs.changes.outputs.parity == 'true' && (github.event_name != 'pull_request' || needs.changes.outputs.run_parity != 'false')");
    // Both engines start here, so the job stays off the pool that keeps its homes and services.
    expect(job["runs-on"]).toBe("ubuntu-latest");
    expect([job["continue-on-error"], job.permissions, job.env]).toEqual([undefined, undefined, undefined]);
    expect(job.steps.map(candidate => candidate.name)).toEqual([
      "Checkout", "Setup project Bun", "Setup Rust", "Install dependencies", "Allow network namespaces", "Build ocx-host", "Compare the TypeScript and Rust engines",
    ]);
    for (const candidate of job.steps) expect(candidate, candidate.name).not.toHaveProperty("continue-on-error");
    expect(step("parity", "Checkout").with).toEqual({ "persist-credentials": false } as never);
    // The runtime Bun, which users run the proxy with.
    expect(step("parity", "Setup project Bun").with).toBeUndefined();
    expect(step("parity", "Build ocx-host").run).toBe("cargo build --locked --manifest-path native/ocx-host/Cargo.toml --bin ocx-host");
    const compare = step("parity", "Compare the TypeScript and Rust engines");
    expect(compare.if).toBe("${{ !cancelled() }}");
    // Without --allow-open-egress: the engines run without a way to the public network, or the job fails.
    expect(compare.run).toBe("bun scripts/ci/native-parity.ts --rust-bin native/target/debug/ocx-host");
    expect(step("parity", "Allow network namespaces").run).toBe("sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0");
    expect((workflow.jobs.changes as unknown as { outputs: Record<string, string> }).outputs.parity).toBe("${{ steps.select.outputs.parity }}");
  });

  test("the namespace suites run on a hosted machine only, here and in lane=all, and nothing passes over a failure", () => {
    type HostedJob = Job & { "runs-on": string; "continue-on-error"?: unknown; permissions?: unknown; env?: unknown };
    const [here, all] = [workflow, load("ci.yml")].map(({ jobs }) => jobs["netns-parity"] as HostedJob);
    expect(here!.if).toBe("needs.changes.outputs.netns == 'true' && (github.event_name != 'pull_request' || needs.changes.outputs.run_netns_parity != 'false')");
    expect((workflow.jobs.changes as unknown as { outputs: Record<string, string> }).outputs.netns).toBe("${{ steps.select.outputs.netns }}");
    // ocx-child needs Rust 1.95. ci.yml uses the stable toolchain in every job.
    expect([here!, all!].map(job => job.steps[2]!.with?.toolchain)).toEqual(["${{ env.RUST_VERSION }}", "stable"]);
    // ci.yml leaves pull requests to this workflow, and a full dispatch there has to run the suites itself.
    expect(all!.if).toBe("github.event_name != 'pull_request'");
    for (const job of [here!, all!]) {
      // The self-hosted pool refuses namespaces and has to go on doing so.
      expect([job.name, job.needs, job["runs-on"]]).toEqual(["netns parity", "changes", "ubuntu-latest"]);
      expect([job["continue-on-error"], job.permissions, job.env]).toEqual([undefined, undefined, undefined]);
      expect(job.steps.map(candidate => candidate.name)).toEqual([
        "Checkout", "Setup project Bun", "Setup Rust", "Install dependencies", "Require the programs of the suites",
        "Allow network namespaces", "Run the network namespace suites",
      ]);
      for (const candidate of job.steps) for (const key of ["if", "continue-on-error"]) expect(candidate, candidate.name).not.toHaveProperty(key);
      expect(job.steps[0]!.with?.["persist-credentials"]).toBe(false as never);
      expect(job.steps[1]!.with).toEqual({ role: "test-runner" });
      // A cold build of ocx-child and all suites have to fit.
      expect((job as { "timeout-minutes"?: number })["timeout-minutes"]).toBe(45);
      expect(job.steps[2]!.uses).toMatch(/^dtolnay\/rust-toolchain@[0-9a-f]{40}$/);
      expect(job.steps.slice(4).map(candidate => candidate.run)).toEqual([
        "which unshare setpriv ip openssl",
        "sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0", "bun scripts/ci/netns-parity-e2e.ts",
      ]);
    }
  });

  test("ocx-acp gets Bun and ocx-core-wasm gets both WebAssembly builds", () => {
    expect(step("check", "Setup project Bun").if).toBe("needs.changes.outputs.bun == 'true'");
    const wasm = step("check", "Build ocx-core-wasm for WebAssembly");
    expect(wasm.if).toBe("runner.os == 'Linux' && needs.changes.outputs.wasm == 'true'");
    for (const target of ["wasm32-unknown-unknown", "wasm32-wasip1"]) {
      expect(wasm.run).toContain("--target " + target);
      expect(step("check", "Setup Rust").with?.targets).toContain(target);
    }
  });
});

describe.skipIf(process.platform === "win32")("the shell steps", () => {
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "ocx-rust-crates-")); });
  afterEach(() => removeTreeWithRetry(directory));

  const gate = (env: Record<string, string>): boolean => Bun.spawnSync(["bash", "-c", step("rust-crates", "Require the selected checks").run!], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", CHANGES_RESULT: "success", ...env },
  }).success;

  test("the result job accepts exactly the outcome the selection asked for", () => {
    expect(workflow.jobs["rust-crates"]?.if).toBe("always()");
    expect(workflow.jobs["rust-crates"]?.needs).toEqual(["changes", "check", "package", "parity", "netns-parity"]);
    const none = { CRATES: "", CHECK_RESULT: "skipped", PACKAGE: "false", PACKAGE_RESULT: "skipped", PARITY: "false", PARITY_RESULT: "skipped", NETNS: "false", NETNS_RESULT: "skipped" };
    const all = { CRATES: "native/ocx-acp", CHECK_RESULT: "success", PACKAGE: "true", PACKAGE_RESULT: "success", PARITY: "true", PARITY_RESULT: "success", NETNS: "true", NETNS_RESULT: "success" };
    expect(gate(none)).toBe(true);
    expect(gate(all)).toBe(true);
    for (const result of ["failure", "cancelled", "skipped"]) {
      expect(gate({ ...all, CHECK_RESULT: result }), "check " + result).toBe(false);
      expect(gate({ ...all, PACKAGE_RESULT: result }), "package " + result).toBe(false);
      expect(gate({ ...none, CHANGES_RESULT: result }), "selection " + result).toBe(false);
    }
  });

  test("the result job requires the parity result that an exact selection asks for", () => {
    const base = { CRATES: "", CHECK_RESULT: "skipped", PACKAGE: "false", PACKAGE_RESULT: "skipped", PARITY: "false", PARITY_RESULT: "skipped", NETNS: "false", NETNS_RESULT: "skipped" };
    for (const name of ["PARITY", "NETNS"]) {
      const accepted: string[] = [];
      for (const selection of ["true", "false", "", "True", "1", "success", "skipped", "a selection"]) {
        for (const result of ["success", "skipped", "failure", "cancelled", ""]) {
          if (gate({ ...base, [name]: selection, [name + "_RESULT"]: result })) accepted.push(selection + " " + result);
        }
      }
      expect(accepted, name).toEqual(["true success", "false skipped"]);
    }
    const env = step("rust-crates", "Require the selected checks").env!;
    expect([env.PARITY, env.PARITY_RESULT]).toEqual(["${{ needs.changes.outputs.parity }}", "${{ needs.parity.result }}"]);
    expect([env.NETNS, env.NETNS_RESULT]).toEqual(["${{ needs.changes.outputs.netns }}", "${{ needs.netns-parity.result }}"]);
  });

  /** Runs the check script with a cargo that records its arguments and fails when they match FAIL. */
  function check(names: string[], env: Record<string, string> = {}) {
    for (const name of names) {
      mkdirSync(join(directory, name), { recursive: true });
      writeFileSync(join(directory, name, "Cargo.toml"), "");
    }
    const bin = join(directory, "bin");
    const log = join(directory, "log");
    mkdirSync(bin, { recursive: true });
    writeFileSync(log, "");
    writeFileSync(join(bin, "cargo"), '#!/usr/bin/env bash\necho "$*" >> "$LOG"\n[[ "$RUSTC" = "${EXPECTED_RUSTC-rustc}" ]] || exit 42\ncase "$*" in *"$FAIL"*) exit 101 ;; esac\n');
    chmodSync(join(bin, "cargo"), 0o755);
    writeFileSync(join(bin, "rustc"), '#!/usr/bin/env bash\necho "rustc ${VERSION-1.95.0} (test)"\n');
    chmodSync(join(bin, "rustc"), 0o755);
    writeFileSync(join(bin, "alternate"), '#!/usr/bin/env bash\necho "rustc ${ALTERNATE-1.94.0} (test)"\n');
    chmodSync(join(bin, "alternate"), 0o755);
    const result = Bun.spawnSync(["bash", repoPath("scripts", "ci", "check-rust-crates.sh")], {
      cwd: directory,
      env: { PATH: bin + delimiter + (process.env.PATH ?? "/usr/bin:/bin"), LOG: log, FAIL: "no-such-run", RUNNER_OS: "Linux", RUST_CRATES: names.join(" "), ...env },
    });
    return { ok: result.success, runs: readFileSync(log, "utf8").trim().split("\n").filter(Boolean), output: result.stdout.toString() };
  }
  const runs = (crate: string) => [
    "fmt --manifest-path " + crate + "/Cargo.toml --check",
    "clippy --locked --manifest-path " + crate + "/Cargo.toml --all-targets -- -D warnings",
    "test --locked --no-fail-fast --manifest-path " + crate + "/Cargo.toml",
  ];

  test("the active Rust compiler must be at least 1.95 before Cargo runs", () => {
    for (const VERSION of ["1.94.0", "1.9.0", "0.99.1", "1.95.0-nightly", "1.95oops", ""]) {
      expect(check(["native/a"], { VERSION }), VERSION).toMatchObject({ ok: false, runs: [] });
    }
    expect(check(["native/a"], { RUSTC: "missing-rustc" })).toMatchObject({ ok: false, runs: [] });
    expect(check(["native/a"], { CARGO_BUILD_RUSTC: "alternate" })).toMatchObject({ ok: false, runs: [] });
    expect(check(["native/a"], { CARGO_BUILD_RUSTC: "alternate", RUSTC: "rustc" })).toMatchObject({ ok: true, runs: runs("native/a") });
    expect(check(["native/a"], {
      VERSION: "1.94.0", CARGO_BUILD_RUSTC: "alternate", ALTERNATE: "1.95.0", EXPECTED_RUSTC: "alternate",
    })).toMatchObject({ ok: true, runs: runs("native/a") });
    for (const VERSION of ["1.95.0", "1.96.1", "1.100.0", "2.0.0"]) {
      expect(check(["native/a"], { VERSION }), VERSION).toMatchObject({ ok: true, runs: runs("native/a") });
    }
  });

  test("each crate is formatted, linted and tested", () => {
    expect(check(["native/a", "native/b"])).toMatchObject({ ok: true, runs: [...runs("native/a"), ...runs("native/b")] });
  });

  test("other platforms skip only the formatting", () => {
    expect(check(["native/a"], { RUNNER_OS: "Windows" })).toMatchObject({ ok: true, runs: runs("native/a").slice(1) });
  });

  test("a failure is reported after every crate ran", () => {
    for (const command of runs("native/a")) {
      const result = check(["native/a", "native/b"], { FAIL: command });
      expect(result, command).toMatchObject({ ok: false, runs: [...runs("native/a"), ...runs("native/b")] });
      expect(result.output).toContain("::error::exit 101: cargo " + command);
    }
  });

  test("a missing manifest or an empty list fails", () => {
    expect(check([], { RUST_CRATES: "native/absent" }).ok).toBe(false);
    expect(check([], { RUST_CRATES: "" }).ok).toBe(false);
  });
});

describe("the selection script on a pull request's merge commit", () => {
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "ocx-rust-select-")); });
  afterEach(() => removeTreeWithRetry(directory));

  const git = (...args: string[]): void => {
    const result = Bun.spawnSync(["git", ...args], { cwd: join(directory, "repo"), env: fixtureGitEnv() });
    if (!result.success) throw new Error(result.stderr.toString());
  };
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(directory, "repo", path)), { recursive: true });
    writeFileSync(join(directory, "repo", path), text);
  };
  function outputs(change: () => void, wired = true): Record<string, string> {
    for (const file of [".github/workflows/rust-crates.yml", "native/clippy.toml", ...copies]) write(file, readRepo(file));
    for (const dir of [...REQUIRED_CRATES, ...CHECKED_BY_CI_YML]) {
      write(dir + "/Cargo.toml", "[package]\nname = \"" + dir.split("/")[1] + "\"\n[lints.clippy]\ndisallowed_methods = \"deny\"\n");
      write(dir + "/src/lib.rs", "// The source of " + dir + ", long enough for git to recognise a renamed copy.\n");
    }
    if (!wired) write("native/new/Cargo.toml", '[package]\nname="new"\n');
    git("init", "--quiet", "--initial-branch=dev");
    git("add", "-A");
    git("commit", "--quiet", "-m", "base");
    git("switch", "--quiet", "-c", "feature");
    change();
    git("add", "-A");
    git("commit", "--quiet", "-m", "change");
    git("switch", "--quiet", "dev");
    // dev moves on after the branch point. That change is not part of the pull request.
    write("native/ocx-host/src/lib.rs", "// changed on dev\n");
    git("commit", "--quiet", "-am", "dev moves");
    git("merge", "--quiet", "--no-ff", "-m", "merge", "feature");
    const file = join(directory, "output");
    const result = Bun.spawnSync([process.execPath, repoPath("scripts", "ci", "rust-crates.ts"), "--base", "HEAD^1"], {
      cwd: join(directory, "repo"), env: fixtureGitEnv({ GITHUB_OUTPUT: file }), stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return Object.fromEntries(readFileSync(file, "utf8").trim().split("\n").map(line => line.split("=") as [string, string]));
  }

  test("the selector refuses an unwired crate even for an unrelated change", () => {
    expect(() => outputs(() => write("src/router.ts", "// unrelated"), false)).toThrow("disallowed_methods");
  });

  test("the selector rejects a second toolchain pin even at a supported version", () => {
    expect(() => outputs(() => write("native/rust-toolchain.toml", '[toolchain]\nchannel = "1.95"\n')))
      .toThrow("only in .github/workflows/rust-crates.yml");
  });

  test("a changed crate is selected with the tools it needs", () => {
    expect(outputs(() => write("native/ocx-acp/src/lib.rs", "// changed\n"))).toEqual({ crates: "native/ocx-acp", bun: "true", wasm: "false", package: "true", parity: "false", netns: "false" });
  });

  test("a file moved out of a crate selects that crate", () => {
    expect(outputs(() => {
      mkdirSync(join(directory, "repo", "docs"));
      renameSync(join(directory, "repo", "native/ocx-core-wasm/src/lib.rs"), join(directory, "repo", "docs/lib.rs"));
    })).toEqual({ crates: "native/ocx-core-wasm", bun: "false", wasm: "true", package: "true", parity: "false", netns: "false" });
  });

  test("a crate ci.yml checks starts only the package check", () => {
    expect(outputs(() => write("native/remote-workspace-helper/src/lib.rs", "// changed\n"))).toEqual({ crates: "", bun: "false", wasm: "false", package: "true", parity: "false", netns: "false" });
  });

  test("a change of ocx-child also starts the namespace suites, one of which builds it", () => {
    expect(outputs(() => write("native/ocx-child/src/lib.rs", "// changed\n"))).toEqual({ crates: "", bun: "false", wasm: "false", package: "true", parity: "false", netns: "true" });
  });

  test("a change of the harness starts the engine comparison", () => {
    expect(outputs(() => write("native/ocx-e2e/verifier/comparator.ts", "export {};\n"))).toEqual({ crates: "", bun: "false", wasm: "false", package: "true", parity: "true", netns: "true" });
  });

  test("a change outside native/ starts nothing", () => {
    expect(outputs(() => write("docs/router.md", "text\n"))).toEqual({ crates: "", bun: "false", wasm: "false", package: "false", parity: "false", netns: "false" });
  });

  test("a change of the TypeScript engine starts the namespace suites alone", () => {
    expect(outputs(() => write("src/router.ts", "export {};\n"))).toEqual({ crates: "", bun: "false", wasm: "false", package: "false", parity: "false", netns: "true" });
  });
});
