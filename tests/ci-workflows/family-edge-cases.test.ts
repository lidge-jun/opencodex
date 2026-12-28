/**
 * Rare cases of the scripts for native/goat2, next to the main ones in family-scripts.test.ts. Each test runs
 * them on real Git repositories.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { chmodSync, existsSync, rmSync } from "node:fs";
import * as fs from "node:fs";
import { join } from "node:path";
import { addCrates } from "../../scripts/family/add";
import { checkFamily } from "../../scripts/family/check";
import { exportPatch } from "../../scripts/family/export";
import { importFamily } from "../../scripts/family/import";
import { filterProvenance, requiredLicenses } from "../../scripts/family/provenance";
import { pathAttributes } from "../../scripts/family/rust-source";
import { CRATE, FamilyFixture, LIB, RULES, keepLockfile, libText } from "../helpers/family-fixture";

setDefaultTimeout(120_000);

let fixture: FamilyFixture;
beforeEach(() => { fixture = new FamilyFixture(); });
afterEach(() => fixture.dispose());

const problems = async () => (await checkFamily(fixture.root, { lastStable: "1.0.0" })).problems;
const update = (options: { to?: string; acceptPrivacyValues?: boolean; lockfile?: typeof keepLockfile } = {}) =>
  importFamily({ root: fixture.root, cache: fixture.cache, lockfile: keepLockfile, ...options });
const add = (extra: string[]) => addCrates({ root: fixture.root, cache: fixture.cache, crates: ["goat2-demo"], with: extra, commit: "goat2", lockfile: keepLockfile });
const record = (title: string) => exportPatch({ root: fixture.root, title, since: "1.0.0", lockfile: keepLockfile });
async function refused(expected: string, extra: string[]): Promise<void> {
  const before = fixture.state();
  await expect(add(extra)).rejects.toThrow(expected);
  expect(fixture.state()).toBe(before);
}

describe("a patch that upstream has in part", () => {
  test("keeps the rest, whichever files upstream took", async () => {
    const old = CRATE + "/src/old.rs", extra = CRATE + "/src/extra.rs";
    for (const taken of [{ [old]: null }, { [extra]: "// extra\n" }, { [LIB]: libText({ alpha: 7 }) }, { [old]: null, [extra]: "// extra\n" }]) {
      fixture.dispose();
      fixture = new FamilyFixture({ [old]: "// old\n" });
      await fixture.start();
      rmSync(fixture.path(fixture.family(old)));
      fixture.write(fixture.family(extra), "// extra\n");
      fixture.write(fixture.family(LIB), libText({ alpha: 7 }));
      await record("Several");
      fixture.commit("patch");
      fixture.pushUpstream(taken);
      expect((await update()).dropped, Object.keys(taken).join()).toEqual([]);
      fixture.commit("update");
      expect(await problems()).toEqual([]);
      expect(existsSync(fixture.path(fixture.family(old)))).toBe(false);
      expect(fixture.read(fixture.family(extra))).toBe("// extra\n");
      expect(fixture.read(fixture.family(LIB))).toBe(libText({ alpha: 7 }));
      // What upstream took is no longer part of the patch.
      const patch = fixture.read(fixture.family("patches/0001-several.patch"));
      for (const path of [old, extra, LIB]) expect(patch.includes("diff --git a/" + path), path).toBe(!(path in taken));
    }
  });

  test("a file that upstream added with another content is a conflict", async () => {
    await fixture.start();
    fixture.write(fixture.family(CRATE + "/src/extra.rs"), "// ours\n");
    fixture.write(fixture.family(LIB), libText({ alpha: 7 }));
    await record("Extra");
    fixture.commit("patch");
    fixture.pushUpstream({ [CRATE + "/src/extra.rs"]: "// theirs\n", [LIB]: libText({ alpha: 7 }) });
    const before = fixture.state();
    await expect(update()).rejects.toThrow("0001-extra.patch conflicts");
    expect(fixture.state()).toBe(before);
  });

  test("a lone carriage return in front of text that looks like a header splits nothing", async () => {
    const data = CRATE + "/src/data.txt";
    const tricky = "one\rdiff --git a/" + LIB + " b/" + LIB + "\n";
    fixture.pushUpstream({ [data]: tricky + "x\n" });
    await fixture.start();
    fixture.write(fixture.family(data), tricky + "y\n");
    await record("Data");
    fixture.commit("patch");
    fixture.pushUpstream({ [RULES]: "{}\n" });
    expect((await update()).dropped).toEqual([]);
    fixture.commit("update");
    expect(await problems()).toEqual([]);
    expect(fixture.read(fixture.family(data))).toBe(tricky + "y\n");
  });
});

describe("the state of this repository", () => {
  test("a conflict elsewhere stops add and import before they write anything", async () => {
    await fixture.start();
    fixture.pushUpstream({ [RULES]: "{}\n" });
    fixture.write("other.txt", "base\n");
    fixture.commit("other");
    fixture.git("checkout", "--quiet", "-b", "side");
    fixture.write("other.txt", "side\n");
    fixture.commit("side");
    fixture.git("checkout", "--quiet", "dev");
    fixture.write("other.txt", "dev\n");
    fixture.commit("dev");
    expect(() => fixture.git("merge", "--quiet", "side")).toThrow();
    const rules = fixture.read(fixture.family(RULES));
    for (const command of [() => update(), () => addCrates({ root: fixture.root, cache: fixture.cache, crates: ["goat2-else"], lockfile: keepLockfile })]) {
      await expect(command()).rejects.toThrow("unresolved conflicts");
    }
    expect(fixture.read(fixture.family(RULES))).toBe(rules);
    expect(fixture.git("diff", "--cached", "--name-only", "--diff-filter=ACMRTD", "--", "native/goat2")).toBe("");
  });

  test("a commit made while an import runs is not undone", async () => {
    await fixture.start();
    fixture.pushUpstream({ [RULES]: "{}\n" });
    const meanwhile: typeof keepLockfile = (_git, _tree, seed) => {
      fixture.write(fixture.family("patches/other.txt"), "someone else\n");
      fixture.commit("meanwhile");
      return seed;
    };
    await expect(update({ lockfile: meanwhile })).rejects.toThrow("in the meantime");
    expect(fixture.git("status", "--porcelain=v1")).toBe("");
    expect(fixture.read(fixture.family("patches/other.txt"))).toBe("someone else\n");
  });

  test("work that is staged while an import runs stays, and the import stops", async () => {
    await fixture.start();
    fixture.pushUpstream({ [RULES]: "{}\n" });
    const meanwhile: typeof keepLockfile = (_git, _tree, seed) => {
      fixture.write(fixture.family("notes.md"), "someone else\n");
      fixture.git("add", "-A");
      return seed;
    };
    await expect(update({ lockfile: meanwhile })).rejects.toThrow("uncommitted changes");
    expect(fixture.git("status", "--porcelain=v1").trim()).toBe("A  native/goat2/notes.md");
    expect(fixture.read(fixture.family(RULES))).toBe('{ "rules": [] }\n');
  });

  test("an export that cannot stage takes its files back and can run again", async () => {
    await fixture.start();
    fixture.write(fixture.family(LIB), libText({ alpha: 7 }));
    const before = fixture.state();
    fixture.write(".git/index.lock", "");
    await expect(record("Alpha")).rejects.toThrow("index.lock");
    rmSync(fixture.path(".git/index.lock"));
    expect(fixture.state()).toBe(before);
    await record("Alpha");
    fixture.commit("patch");
    expect(await problems()).toEqual([]);
  });

  test("export leaves no temporary files, and a failed write leaves the old lock whole", async () => {
    await fixture.start();
    fixture.write(fixture.family(LIB), libText({ alpha: 7 }));
    const before = fixture.read(fixture.family("family.lock"));
    const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => { throw new Error("no rename of " + from + " to " + to); });
    try { await expect(record("Alpha")).rejects.toThrow("no rename"); } finally { rename.mockRestore(); }
    expect(fixture.read(fixture.family("family.lock"))).toBe(before);
    const leftovers = () => fixture.git("ls-files", "--others").split("\n").filter(path => path.endsWith(".tmp"));
    expect(leftovers()).toEqual([]);
    await record("Alpha");
    expect(leftovers()).toEqual([]);
    fixture.commit("patch");
    expect(await problems()).toEqual([]);
  });

  test("a made-up key is accepted by importing the recorded commit again", async () => {
    // Assembled here, so that this file holds no key.
    const key = ["sk", "live", "a".repeat(24)].join("-");
    fixture.pushUpstream({ [RULES]: JSON.stringify([key]) + "\n" });
    await fixture.start();
    expect(fixture.read(fixture.family("privacy-allow.json"))).not.toContain(RULES);
    const commit = fixture.upstreamGit("rev-parse", "HEAD").trim();
    fixture.pushUpstream({ [LIB]: libText({ alpha: 1 }) });
    expect((await update({ to: commit, acceptPrivacyValues: true })).changed.sort()).toEqual(["family.lock", "privacy-allow.json"]);
    fixture.commit("accept");
    expect(await problems()).toEqual([]);
    const allow = fixture.read(fixture.family("privacy-allow.json"));
    expect(allow).toContain(fixture.family(RULES));
    expect(allow).not.toContain(key);
  });
});

describe("what family:add takes", () => {
  test("not a file that the scripts write", async () => {
    fixture.pushUpstream({ "PROVENANCE.md": "x\n", "patches/x.patch": "x\n", "privacy-allow.json": "{}\n", "family.lock": "x\n" });
    for (const path of ["Cargo.lock", "Cargo.toml", "PROVENANCE.md", "patches", "patches/x.patch", "privacy-allow.json", "family.lock"]) {
      await refused(path + " is written by these scripts", [RULES, path]);
    }
  });

  test.skipIf(process.platform === "win32")("an executable file with its folder, and not alone", async () => {
    fixture.pushUpstream({ "tools/run.sh": "echo\n" });
    chmodSync(join(fixture.upstream, "tools/run.sh"), 0o755);
    fixture.pushUpstream({ "tools/other.txt": "x\n" });
    await refused("Import its folder: tools/run.sh", [RULES, "tools/run.sh"]);
    await add([RULES, "tools"]);
    fixture.commit("import");
    expect(await problems()).toEqual([]);
    expect(fixture.git("ls-tree", "HEAD", fixture.family("tools/run.sh"))).toStartWith("100755");
  });

  test("a Rust file from outside the crate, once the files it reads are named as well", async () => {
    fixture.pushUpstream({
      [LIB]: libText() + 'include!("../../../shared/one.rs");\n', "shared/one.rs": 'include!("two.rs");\n',
      "shared/two.rs": 'const X: &str = include_str!("data.txt");\n', "shared/data.txt": "x\n",
    });
    await refused("shared/one.rs reads shared/two.rs", [RULES, "shared/one.rs"]);
    await refused("shared/two.rs reads shared/data.txt", [RULES, "shared/one.rs", "shared/two.rs"]);
    await add([RULES, "shared/one.rs", "shared/two.rs", "shared/data.txt"]);
    fixture.commit("import");
    expect(await problems()).toEqual([]);
  });

  test("a #[path] in an inline module starts from the folder of that module", async () => {
    const inline = (path: string) => 'mod outer { fn x() {} mod inner { #[path = "' + path + '"] mod other; } }\n#[path = "top.rs"]\nmod top;\n';
    expect(pathAttributes("crates/x/src/lib.rs", inline("a.rs"))).toEqual(["crates/x/src/outer/inner/a.rs", "crates/x/src/top.rs"]);
    expect(pathAttributes("crates/x/src/deep/mod.rs", inline("a.rs"))[0]).toBe("crates/x/src/deep/outer/inner/a.rs");
    expect(pathAttributes("crates/x/tests/it.rs", inline("a.rs"))[0]).toBe("crates/x/tests/outer/inner/a.rs");
    expect(pathAttributes("crates/x/src/deep.rs", inline("a.rs"))).toEqual(["crates/x/src/deep/outer/inner/a.rs", "crates/x/src/top.rs"]);
    // On an inline module the attribute names the folder of that module.
    const moved = '#[path = "moved"] #[cfg(test)] pub(crate) mod outer { mod inner { #[path = "a.rs"] mod other; } }\n#[cfg_attr(test, path = "top.rs")] pub mod top;\n';
    for (const file of ["lib.rs", "deep.rs"]) expect(pathAttributes("crates/x/src/" + file, moved)).toEqual(["crates/x/src/moved/inner/a.rs", "crates/x/src/top.rs"]);
    fixture.pushUpstream({ [LIB]: libText() + '#[path = "."] mod inner { #[path = "../../shared.rs"] mod external; }\n', "crates/shared.rs": "\n" });
    await refused("(add --with crates/shared.rs)", [RULES]);
    fixture.pushUpstream({ [LIB]: libText() + 'mod inner { #[path = "../../../shared.rs"] mod external; }\n', "crates/shared.rs": "\n" });
    await refused("(add --with crates/shared.rs)", [RULES]);
    await add([RULES, "crates/shared.rs"]);
  });
});

describe("the notices", () => {
  const filter = (...lines: string[]) => filterProvenance(lines.join("\n"), {
    upstream: { repository: "https://example.test/x", branch: "x", commit: "1".repeat(40) }, trees: [{ path: CRATE, sha: "" }], files: [],
  }).split("\n").slice(5).filter(Boolean);
  const table = ["| Path | Source |", "|---|---|"];

  test("rows below a deeper heading of a crate keep the name of the crate", () => {
    expect(filter("## goat2-demo", "### Files", ...table, "| src/lib.rs | LICENSES/C++-MIT.txt |", "", "### More", ...table, "| src/more.rs | new |", "", "## Else", ...table, "| src/else.rs | other |")).toEqual([
      "## goat2-demo", "### Files", ...table, "| src/lib.rs | LICENSES/C++-MIT.txt |", "### More", ...table, "| src/more.rs | new |",
    ]);
    expect(filter("## Else", "### goat2-demo", ...table, "| src/lib.rs | a |", "", "### goat2-else", ...table, "| src/lib.rs | b |")).toEqual(["### goat2-demo", ...table, "| src/lib.rs | a |"]);
  });

  test("a license name can hold every character of a path here", () => {
    const names = ["LICENSES/C++-MIT.txt", "LICENSES/GPL-2.0+", "LICENSES/a@b"];
    expect(requiredLicenses(["See " + names[0] + ". Or (" + names[1] + "), " + names[2] + ":"], path => names.includes(path))).toEqual([...names].sort());
  });
});
