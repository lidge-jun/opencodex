/**
 * The scripts that keep native/goat2 equal to its upstream repository. Each test runs them on real Git
 * repositories: an upstream one, its bare clone and an OpenCodex checkout.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addCrates } from "../../scripts/family/add";
import { checkFamily } from "../../scripts/family/check";
import { exportPatch } from "../../scripts/family/export";
import { importFamily } from "../../scripts/family/import";
import { parseLock, serializeLock } from "../../scripts/family/lock";
import { CRATE, FamilyFixture, LIB, RULES, keepLockfile, libText } from "../helpers/family-fixture";
import { fixtureGit } from "../helpers/git-fixture";
import { repoRoot } from "../helpers/repo-root";

// Each test starts git some fifty to two hundred times.
setDefaultTimeout(120_000);

let fixture: FamilyFixture;
beforeEach(() => { fixture = new FamilyFixture(); });
afterEach(() => fixture.dispose());

const problems = async (treeish = "HEAD", lastStable = "1.0.0") => (await checkFamily(fixture.root, { treeish, lastStable })).problems;
const lock = () => parseLock(fixture.read(fixture.family("family.lock")));
const update = (to?: string) => importFamily({ root: fixture.root, cache: fixture.cache, to, lockfile: keepLockfile });
/** Edits the crate here and records the edit as a pending patch. */
async function patchHere(title: string, text: string): Promise<string> {
  fixture.write(fixture.family(LIB), text);
  const { patch } = await exportPatch({ root: fixture.root, title, since: "1.0.0", lockfile: keepLockfile });
  fixture.commit(title);
  return patch;
}
const upstreamId = (path: string) => fixture.upstreamGit("rev-parse", "HEAD:" + path).trim();

describe("add, check, export and import without surprises", () => {
  test("the first import holds upstream's objects and what the crate needs", async () => {
    await fixture.start();
    expect(await problems()).toEqual([]);
    expect(lock().upstream.commit).toBe(fixture.upstreamGit("rev-parse", "HEAD").trim());
    for (const path of [CRATE, RULES, "LICENSE", "NOTICE", "LICENSES/Used.txt"]) {
      expect(fixture.git("rev-parse", "HEAD:" + fixture.family(path)).trim(), path).toBe(upstreamId(path));
    }
    // Only the license text the notice names, only the row about an imported file, only the used dependency.
    expect(readdirSync(fixture.path(fixture.family("LICENSES")))).toEqual(["Used.txt"]);
    const provenance = fixture.read(fixture.family("PROVENANCE.md"));
    expect(provenance).toContain("| crates/goat2-demo/src/lib.rs | new | written here |");
    expect(provenance).not.toMatch(/goat2-else|vendor/);
    const manifest = fixture.read(fixture.family("Cargo.toml"));
    expect(manifest).toContain('members = [\n  "crates/goat2-demo",\n]');
    expect(manifest).toContain('serde = { version = "1", features = ["derive"] }');
    expect(manifest).not.toContain("unused");
  });

  test("an edit becomes a patch that upstream can apply, and a later import keeps it", async () => {
    await fixture.start();
    const patch = await patchHere("Change alpha", libText({ alpha: 7 }));
    expect(patch).toBe("0001-change-alpha.patch");
    expect(await problems()).toEqual([]);
    fixture.upstreamGit("apply", "--check", fixture.path(fixture.family("patches/" + patch)));

    const commit = fixture.pushUpstream({ [LIB]: libText({ gamma: 9 }), [RULES]: '{ "rules": [1] }\n' });
    const result = await update();
    expect(result.dropped).toEqual([]);
    fixture.commit("update");
    expect(await problems()).toEqual([]);
    expect(lock().upstream.commit).toBe(commit);
    expect(lock().trees[0]!.sha).toBe(upstreamId(CRATE));
    expect(fixture.read(fixture.family(LIB))).toBe(libText({ alpha: 7, gamma: 9 }));
    expect(fixture.read(fixture.family(RULES))).toBe('{ "rules": [1] }\n');
    // The rewritten patch belongs to the new upstream files.
    fixture.upstreamGit("apply", "--check", fixture.path(fixture.family("patches/" + patch)));
    expect((await update()).changed).toEqual([]);
  });

  test("files whose line endings upstream's attributes change on export keep their bytes", async () => {
    fixture.pushUpstream({ ".gitattributes": "*.cmd text eol=crlf\n*.skip export-ignore\n", [CRATE + "/run.cmd"]: "echo\n", [CRATE + "/a.skip"]: "kept\n" });
    await fixture.start();
    expect(await problems()).toEqual([]);
    expect(fixture.read(fixture.family(CRATE + "/run.cmd"))).toBe("echo\n");
    expect(fixture.read(fixture.family(CRATE + "/a.skip"))).toBe("kept\n");
  });

  test("a new file in a crate is part of the patch", async () => {
    await fixture.start();
    fixture.write(fixture.family(CRATE + "/src/extra.rs"), "pub fn extra() {}\n");
    await patchHere("Add extra", libText({ beta: 1 }));
    expect(await problems()).toEqual([]);
    expect(fixture.read(fixture.family("patches/0001-add-extra.patch"))).toContain("+++ b/" + CRATE + "/src/extra.rs");
  });

  test("export refuses edits outside the imported files", async () => {
    await fixture.start();
    for (const path of ["src/index.ts", fixture.family("Cargo.toml"), fixture.family("notes.md")]) {
      fixture.write(fixture.family(LIB), libText({ alpha: 7 }));
      fixture.write(path, "// mixed in\n");
      const before = fixture.state();
      await expect(exportPatch({ root: fixture.root, title: "Mixed", since: "1.0.0", lockfile: keepLockfile }), path).rejects.toThrow(path);
      expect(fixture.state()).toBe(before);
      fixture.git("checkout", "--quiet", "--", ".");
      fixture.git("clean", "--quiet", "-fd");
    }
  });

  test("export refuses a new file that .gitignore hides", async () => {
    await fixture.start();
    fixture.write(".gitignore", "*.log\n");
    fixture.commit("ignore");
    fixture.write(fixture.family(CRATE + "/src/x.log"), "x\n");
    fixture.write(fixture.family(LIB), libText({ alpha: 7 }));
    await expect(exportPatch({ root: fixture.root, title: "Log", since: "1.0.0", lockfile: keepLockfile })).rejects.toThrow("src/x.log");
  });

  test("a license text that the notices stop naming goes away", async () => {
    await fixture.start();
    fixture.pushUpstream({ NOTICE: "Demo\nFull license text: LICENSES/Other.txt.\n", "LICENSES/Used.txt": null });
    await update();
    fixture.commit("update");
    expect(await problems()).toEqual([]);
    expect(readdirSync(fixture.path(fixture.family("LICENSES")))).toEqual(["Other.txt"]);
  });

  test("import refuses a commit that does not follow the recorded one", async () => {
    const first = fixture.upstreamGit("rev-parse", "HEAD").trim();
    fixture.pushUpstream({ [RULES]: "{}\n" });
    await fixture.start();
    const before = fixture.state();
    await expect(update(first)).rejects.toThrow("does not contain the recorded commit");
    expect(fixture.state()).toBe(before);
  });
});

describe("a patch that upstream has by now", () => {
  test("is removed, and the ones after it stay", async () => {
    await fixture.start();
    await patchHere("Change alpha", libText({ alpha: 7 }));
    await patchHere("Change gamma", libText({ alpha: 7, gamma: 8 }));
    fixture.pushUpstream({ [LIB]: libText({ alpha: 7 }) });
    const result = await update();
    expect(result.dropped).toEqual(["0001-change-alpha.patch"]);
    fixture.commit("update");
    expect(await problems()).toEqual([]);
    expect(readdirSync(fixture.path(fixture.family("patches"))).sort()).toEqual([".gitkeep", "0002-change-gamma.patch"]);
    expect(lock().pending.map(item => item.patch)).toEqual(["0002-change-gamma.patch"]);
    expect(fixture.read(fixture.family(LIB))).toBe(libText({ alpha: 7, gamma: 8 }));
  });

  test("is removed when upstream took it with further changes", async () => {
    await fixture.start();
    await patchHere("Change alpha", libText({ alpha: 7 }));
    fixture.pushUpstream({ [LIB]: libText({ alpha: 7, gamma: 3 }) });
    expect((await update()).dropped).toEqual(["0001-change-alpha.patch"]);
    fixture.commit("update");
    expect(await problems()).toEqual([]);
    expect(fixture.read(fixture.family(LIB))).toBe(libText({ alpha: 7, gamma: 3 }));
  });
});

describe("a patch that upstream does not have", () => {
  /** Two functions with the same text, so that a hunk for one fits the other as well. */
  const twins = (first: string[], second: string[]): string => 'pub const RULES: &str = include_str!("../../../' + RULES + '");\n'
    + [first, second].map((body, at) => ["pub fn twin_" + at + "() {", "    // start", "    // of", "    // the", "    // text", ...body, "    // end", "    // of", "    // the", "    // text", "}", ""].join("\n")).join("");

  test("stays when upstream made the same edit in a similar place", async () => {
    fixture.pushUpstream({ [LIB]: twins(["    call();"], ["    call();"]) });
    await fixture.start();
    await patchHere("Limit first", twins(["    check_limit();", "    call();"], ["    call();"]));
    fixture.pushUpstream({ [LIB]: twins(["    renamed();"], ["    check_limit();", "    call();"]) });
    const before = fixture.state();
    // Upstream changed the next line, so this is a conflict for a person. It must never count as done.
    await expect(update()).rejects.toThrow("0001-limit-first.patch conflicts");
    expect(fixture.state()).toBe(before);

    fixture.pushUpstream({ [LIB]: twins(["    call();"], ["    check_limit();", "    call();"]) });
    expect((await update()).dropped).toEqual([]);
    fixture.commit("update");
    expect(await problems()).toEqual([]);
    expect(fixture.read(fixture.family(LIB))).toBe(twins(["    check_limit();", "    call();"], ["    check_limit();", "    call();"]));
  });

  test("an added and a removed file are recognized once upstream has them", async () => {
    fixture.pushUpstream({ [CRATE + "/src/old.rs"]: "// old\n" });
    await fixture.start();
    fixture.write(fixture.family(CRATE + "/src/extra.rs"), "pub fn extra() {}\n");
    rmSync(fixture.path(fixture.family(CRATE + "/src/old.rs")));
    const { patch } = await exportPatch({ root: fixture.root, title: "Swap files", since: "1.0.0", lockfile: keepLockfile });
    fixture.commit("patch");
    fixture.pushUpstream({ [RULES]: "{}\n" });
    expect((await update()).dropped).toEqual([]);
    fixture.commit("update");
    fixture.pushUpstream({ [CRATE + "/src/extra.rs"]: "pub fn extra() {}\n", [CRATE + "/src/old.rs"]: null });
    expect((await update()).dropped).toEqual([patch]);
    fixture.commit("update again");
    expect(await problems()).toEqual([]);
  });
});

describe("a patch that changes a file mode", () => {
  const run = CRATE + "/run.sh";
  /** Makes run.sh executable here, together with an edit when text is given. */
  async function executable(text?: string): Promise<string> {
    fixture.git("config", "core.fileMode", "false");
    fixture.git("update-index", "--chmod=+x", fixture.family(run));
    if (process.platform !== "win32") chmodSync(fixture.path(fixture.family(run)), 0o755);
    fixture.git("config", "core.fileMode", "true");
    if (text) fixture.write(fixture.family(LIB), text);
    const { patch } = await exportPatch({ root: fixture.root, title: "Run it", since: "1.0.0", lockfile: keepLockfile });
    fixture.commit("mode");
    return patch;
  }
  const mode = (): string => fixture.git("ls-tree", "HEAD", fixture.family(run)).split(" ")[0]!;

  test.skipIf(process.platform === "win32")("stays through an unrelated import, and goes once upstream has it", async () => {
    for (const text of [undefined, libText({ alpha: 7 })]) {
      fixture.dispose();
      fixture = new FamilyFixture({ [run]: "echo\n" });
      await fixture.start();
      const patch = await executable(text);
      expect(await problems()).toEqual([]);
      fixture.pushUpstream({ [RULES]: "{}\n" });
      expect((await update()).dropped).toEqual([]);
      fixture.commit("update");
      expect(mode()).toBe("100755");
      expect(await problems()).toEqual([]);

      chmodSync(join(fixture.upstream, run), 0o755);
      fixture.pushUpstream(text ? { [LIB]: text } : { [RULES]: "[]\n" });
      expect((await update()).dropped).toEqual([patch]);
      fixture.commit("update again");
      expect(mode()).toBe("100755");
      expect(await problems()).toEqual([]);
    }
  });
});

describe("a patch that conflicts", () => {
  test("stops the import and leaves the index and the files alone", async () => {
    await fixture.start();
    await patchHere("Change alpha", libText({ alpha: 7 }));
    fixture.pushUpstream({ [LIB]: libText({ alpha: 5 }), [RULES]: "{}\n" });
    const before = fixture.state();
    await expect(update()).rejects.toThrow("patches/0001-change-alpha.patch conflicts");
    expect(fixture.state()).toBe(before);
    expect(fixture.git("ls-files", "--unmerged")).toBe("");
    expect(fixture.read(fixture.family(LIB))).toBe(libText({ alpha: 7 }));
    expect(await problems()).toEqual([]);
  });
});

describe("family:check", () => {
  test("one changed byte in a crate fails", async () => {
    await fixture.start();
    writeFileSync(fixture.path(fixture.family(LIB)), libText() + " ");
    // The working tree does not count, the commit does.
    expect(await problems()).toEqual([]);
    fixture.commit("edit");
    const found = await problems();
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(LIB);
  });

  test("an added, removed or edited file fails", async () => {
    await fixture.start();
    const start = fixture.git("rev-parse", "HEAD").trim();
    const edits: [string, string | null][] = [
      ["notes.md", "x\n"], [CRATE + "/src/new.rs", "\n"], ["patches/0001-unknown.patch", "x\n"], [RULES, null], ["LICENSE", "other\n"],
      ["clippy.toml", null], ["clippy.toml", "disallowed-methods = []\n"],
      ["Cargo.toml", "[workspace]\n"], ["Cargo.lock", "version = 3\n"], ["PROVENANCE.md", "\n"], ["privacy-allow.json", "{}\n"], ["patches/.gitkeep", "x"],
    ];
    for (const [path, text] of edits) {
      if (text === null) rmSync(fixture.path(fixture.family(path)));
      else fixture.write(fixture.family(path), text);
      fixture.commit("edit " + path);
      expect((await problems()).join("\n"), path).toContain(path.startsWith(CRATE) ? CRATE : path);
      fixture.git("reset", "--quiet", "--hard", start);
    }
  });

  test("a changed file mode fails", async () => {
    await fixture.start();
    const start = fixture.git("rev-parse", "HEAD").trim();
    for (const path of [RULES, LIB, "Cargo.toml"]) {
      fixture.git("update-index", "--chmod=+x", fixture.family(path));
      fixture.git("commit", "--quiet", "-m", "mode");
      expect((await problems()).join("\n"), path).toContain(path === LIB ? CRATE : path + " has the file mode 100755");
      fixture.git("reset", "--quiet", "--hard", start);
    }
  });

  test("a lock that the scripts did not write fails", async () => {
    await fixture.start();
    const file = fixture.family("family.lock");
    const text = fixture.read(file);
    for (const [changed, reason] of [
      [text + "\n[extra]\nx = 1\n", "is not what the scripts write"], [text.replace("[[tree]]", "# note\n[[tree]]"), "is not what the scripts write"],
      [text.replace("goat-si/goat", "somebody/goat"), "names another repository"],
    ] as const) {
      fixture.write(file, changed);
      fixture.commit("edit");
      expect((await problems()).join("\n")).toContain(reason);
    }
  });

  test("a file and its recorded ID that change together fail against upstream", async () => {
    await fixture.start();
    const old = lock().files.find(item => item.path === RULES)!.sha;
    expect((await checkFamily(fixture.root, { upstream: fixture.cache })).problems).toEqual([]);
    fixture.write(fixture.family(RULES), '{ "rules": ["edited"] }\n');
    const id = fixture.git("hash-object", "-w", fixture.path(fixture.family(RULES))).trim();
    fixture.write(fixture.family("family.lock"), fixture.read(fixture.family("family.lock")).replace(old, id));
    fixture.commit("edit both");
    // Nothing in the repository contradicts the pair. Upstream does.
    expect(await problems()).toEqual([]);
    expect((await checkFamily(fixture.root, { upstream: fixture.cache })).problems.join("\n")).toContain("another object ID for " + RULES);
    // A commit that the server has but the branch does not, as with a commit of a fork.
    const side = fixture.upstreamGit("commit-tree", "-m", "side", "HEAD^{tree}").trim();
    fixture.upstreamGit("push", "--quiet", fixture.cache, side + ":refs/heads/side");
    const text = fixture.read(fixture.family("family.lock"));
    const recorded = lock().upstream.commit;
    for (const [commit, reason] of [["0".repeat(40), "upstream does not have"], [side, "not on the upstream branch goat2"]] as const) {
      fixture.write(fixture.family("family.lock"), text.replace(recorded, commit));
      fixture.commit("other commit");
      expect((await checkFamily(fixture.root, { upstream: fixture.cache })).problems.join("\n")).toContain(reason);
    }
  });

  test("what the scripts make from upstream files is compared with upstream, too", async () => {
    await fixture.start();
    const start = fixture.git("rev-parse", "HEAD").trim();
    const file = (path: string) => fixture.family(path);
    /** Edits a generated file and its ID together. */
    const both = (path: string, text: string): void => {
      const old = lock().local.find(item => item.path === path)!.sha;
      fixture.write(file(path), text);
      fixture.write(file("family.lock"), fixture.read(file("family.lock")).replace(old, fixture.git("hash-object", fixture.path(file(path))).trim()));
    };
    for (const [edit, reason] of [
      [() => { for (const path of ["family.lock", "Cargo.toml"]) fixture.write(file(path), fixture.read(file(path)).replace('version = "1", features', 'git = "https://example.test/x", features')); }, "other workspace settings"],
      [() => both("PROVENANCE.md", "# Provenance\n"), "PROVENANCE.md is not what the scripts write"],
      [() => both("Cargo.lock", 'version = 4\n\n[[package]]\nname = "x"\nversion = "1.0.0"\nsource = "registry+x"\nchecksum = "1"\n'), "packages that upstream does not lock: x 1.0.0"],
      [() => { rmSync(fixture.path(file("LICENSES/Used.txt"))); fixture.write(file("family.lock"), fixture.read(file("family.lock")).replace(/\[\[file\]\]\npath = "LICENSES\/Used\.txt"\nsha = "\w+"\n\n/, "")); }, "LICENSES does not hold"],
    ] as const) {
      edit();
      fixture.commit("edit");
      expect(await problems(), reason).toEqual([]);
      expect((await checkFamily(fixture.root, { upstream: fixture.cache })).problems.join("\n")).toContain(reason);
      fixture.git("reset", "--quiet", "--hard", start);
    }
    rmSync(fixture.path(file("LICENSE")));
    fixture.write(file("family.lock"), fixture.read(file("family.lock")).replace(/\[\[file\]\]\npath = "LICENSE"\nsha = "\w+"\n\n/, ""));
    fixture.commit("no license");
    expect((await problems()).join("\n")).toContain("does not record LICENSE");
  });

  test("an edited patch fails", async () => {
    await fixture.start();
    const patch = fixture.family("patches/" + await patchHere("Change alpha", libText({ alpha: 7 })));
    fixture.write(patch, fixture.read(patch).replace("+ 7", "+ 8"));
    fixture.commit("edit");
    expect((await problems()).join("\n")).toContain("does not have the recorded SHA-256");
  });

  test("a checkout with other line endings passes", async () => {
    await fixture.start();
    fixture.write(fixture.family(LIB), libText().replaceAll("\n", "\r\n"));
    fixture.git("config", "core.autocrlf", "true");
    expect(await problems()).toEqual([]);
  });

  test("a patch older than the last stable release fails", async () => {
    await fixture.start();
    await patchHere("Change alpha", libText({ alpha: 7 }));
    expect(await problems("HEAD", "1.0.0")).toEqual([]);
    expect((await problems("HEAD", "1.0.1")).join("\n")).toContain("0001-change-alpha.patch was written at release 1.0.0, and 1.0.1");
    // A release that does not exist would never grow old.
    expect((await problems("HEAD", "0.9.12")).join("\n")).toContain("names release 1.0.0, and the last stable one is 0.9.12");
    fixture.git("tag", "v1.0.1-preview.1");
    fixture.git("tag", "v1.0.2");
    expect((await checkFamily(fixture.root)).problems.join("\n")).toContain("1.0.2");
  });

  test("an unknown last release is a note, and a failure before a release", async () => {
    await fixture.start();
    await patchHere("Change alpha", libText({ alpha: 7 }));
    const normal = await checkFamily(fixture.root);
    expect(normal.problems).toEqual([]);
    expect(normal.notes.join("\n")).toContain("age of the pending patches was not checked");
    expect((await checkFamily(fixture.root, { release: true })).problems.join("\n")).toContain("last stable release is unknown");
  });
});

describe("a crate that reads files outside its folder", () => {
  const add = (extra: string[]) => addCrates({ root: fixture.root, cache: fixture.cache, crates: ["goat2-demo"], with: extra, commit: "goat2", lockfile: keepLockfile });
  const refused = async (expected: string, extra: string[] = [RULES]) => {
    const before = fixture.state();
    await expect(add(extra)).rejects.toThrow(expected);
    expect(fixture.state()).toBe(before);
    expect(existsSync(fixture.path("native/goat2"))).toBe(false);
  };

  test("is refused while the file is not named", () => refused("(add --with " + RULES + ")", []));

  test("is refused when upstream does not have the file", async () => {
    fixture.pushUpstream({ [LIB]: libText() + 'const LOST: &[u8] = include_bytes!("../../../packages/demo/lost.bin");\n' });
    await refused("packages/demo/lost.bin, which the upstream commit does not have");
  });

  test("is refused for the other ways to name a file", async () => {
    const other = "packages/demo/other.json";
    for (const code of [
      'const X: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../' + other + '"));',
      '#[path = "../../../' + other + '"]\nmod other;',
      'fn x() { std::fs::read(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").join("' + other + '")); }',
      'const X: &str = include_str!(r#"../../../' + other + '"#);',
      'fn x() { std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../../' + other + '")); }',
      'fn x() { std::fs::read(format!("{}/../../' + other + '", env!("CARGO_MANIFEST_DIR"))); }',
      'fn x() { std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..").join("packages").join("demo").join("other.json"); }',
      'fn x() { std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap().join("' + other + '"); }',
      '#[cfg_attr(test, path = "../../../' + other + '")]\nmod other;',
    ]) {
      fixture.pushUpstream({ [LIB]: libText() + code + "\n", [other]: "{}\n" });
      await refused(other);
    }
  });

  test("is refused for a path that its build script takes from the crate folder", async () => {
    fixture.pushUpstream({ [CRATE + "/build.rs"]: 'const RIG: &str = "../../packages/demo/rig.json";\nfn main() { std::fs::read(RIG).unwrap(); }\n', "packages/demo/rig.json": "{}\n" });
    await refused(CRATE + "/build.rs reads packages/demo/rig.json");
  });

  test("is refused for a folder it opens", async () => {
    for (const code of [
      'fn x() { std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../../formal/traces")); }',
      'fn x(name: &str) { std::fs::read(format!("{}/../../formal/traces/{name}.json", env!("CARGO_MANIFEST_DIR"))); }',
      'fn x() { let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../formal/traces"); dir.join("a.json"); }',
    ]) {
      fixture.pushUpstream({ [LIB]: libText() + code + "\n", "formal/traces/a.json": "{}\n" });
      await refused("reads formal/traces, which is not imported (add --with formal/traces)");
    }
    await add([RULES, "formal/traces"]);
    fixture.commit("import");
    expect(await problems()).toEqual([]);
    expect(fixture.read(fixture.family("formal/traces/a.json"))).toBe("{}\n");
  });

  test("gets a note when the path is put together from parts", async () => {
    fixture.pushUpstream({ [LIB]: libText() + 'fn x(name: &str) { std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").join(name); }\n' });
    expect((await add([RULES])).notes.join("\n")).toContain(LIB + " puts a path outside the crate together at run time");
  });

  test("is not refused for a comment, a generated file or a file of its own", async () => {
    fixture.pushUpstream({
      [CRATE + "/src/own.txt"]: "own\n",
      [LIB]: libText() + '// include_str!("../../../packages/demo/lost.bin")\nconst A: &str = include_str!("own.txt");\nconst B: &str = include_str!(concat!(env!("OUT_DIR"), "/b.txt"));\n',
    });
    await add([RULES]);
    fixture.commit("import");
    expect(await problems()).toEqual([]);
  });

  test("an import that brings such a line stops, too", async () => {
    await fixture.start();
    fixture.pushUpstream({ [LIB]: libText() + 'const N: &str = include_str!("../../../packages/demo/new.json");\n', "packages/demo/new.json": "{}\n" });
    const before = fixture.state();
    await expect(update()).rejects.toThrow("packages/demo/new.json");
    expect(fixture.state()).toBe(before);
  });

  test("a crate that depends on one that is not imported is refused", async () => {
    fixture.pushUpstream({ [CRATE + "/Cargo.toml"]: '[package]\nname = "goat2-demo"\n[dependencies]\ngoat2-else = { path = "../goat2-else" }\n' });
    await refused("crates/goat2-else, which is not imported");
  });
});

describe("family.lock", () => {
  test("is read back as written, and refuses what is not a plain record", async () => {
    await fixture.start();
    const text = fixture.read(fixture.family("family.lock"));
    expect(serializeLock(parseLock(text))).toBe(text);
    for (const [from, to] of [
      ["format = 1", "format = 2"], ['path = "' + CRATE + '"', 'path = "../outside"'], ['path = "LICENSE"', 'path = "' + CRATE + '/src"'],
      [/commit = "[0-9a-f]+"/, 'commit = "main"'],
    ] as [string | RegExp, string][]) expect(() => parseLock(text.replace(from, to)), to).toThrow("family.lock");
  });
});

describe("this repository", () => {
  test("native/goat2 passes the check", async () => {
    // The index, so that the test speaks about staged changes before their commit. In CI it equals HEAD.
    const git = fixtureGit(repoRoot());
    const treeish = git("write-tree").trim();
    expect((await checkFamily(repoRoot(), { treeish })).problems.filter(problem => !problem.includes("has been released since"))).toEqual([]);
    expect(readFileSync(join(repoRoot(), "package.json"), "utf8")).toContain('"family:check": "bun scripts/family/check.ts"');
  });
});
