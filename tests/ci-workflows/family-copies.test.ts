/** Parts of goat2 outside native/goat2: which copies family:check accepts in the native/ocx-* crates. */
import { describe, expect, test } from "bun:test";
import { copyProblems } from "../../scripts/family/copies";
import type { FamilyLock } from "../../scripts/family/lock";
import { moduleVisibility, publicReexports, tokenize } from "../../scripts/family/rust-source";

const COMMIT = "a".repeat(40);
const SOURCE = "crates/goat2-far/src/copy.rs";
const HEADER = "// Trimmed copy of goat-si/goat@" + COMMIT + " " + SOURCE + " (MIT).";
const FILE = "native/ocx-x/src/copy.rs";
const ROOT = "native/ocx-x/src/lib.rs";
const lock = { trees: [{ path: "crates/goat2-near", sha: "" }] } as unknown as FamilyLock;
const listed = { copies: [{ path: FILE, commit: COMMIT, source: SOURCE }], data: [], mentions: [] };
const body = Array.from({ length: 12 }, (_, line) => "    let value_" + line + " = compute(" + line + ");").join("\n");

const check = (files: Record<string, string>, list: Parameters<typeof copyProblems>[2] = listed, ids: Record<string, string> = {}) =>
  copyProblems(new Map(Object.entries(files)), new Map(Object.entries(ids)), list, new Map([["crates/goat2-near/src/lib.rs", "fn near() {\n" + body + "\n}\n"]]), lock);

describe("partial copies", () => {
  test("a marked, private and listed copy passes", () => {
    for (const root of ["mod copy;", "pub(crate) mod copy;", "#[allow(dead_code)]\nmod copy;\nuse copy::Thing;", "mod copy;\npub(crate) use copy::Thing;"]) {
      expect(check({ [ROOT]: root, [FILE]: HEADER + "\npub fn x() {}\n" }), root).toEqual([]);
    }
  });

  test("a copy without the header on line 1 fails", () => {
    for (const text of ["pub fn x() {}\n", "\n" + HEADER + "\n", "// From https://github.com/goat-si/goat\n", HEADER.replace(COMMIT, "abc1234") + "\n"]) {
      expect(check({ [ROOT]: "mod copy;", [FILE]: text }).join("\n"), text).toContain(FILE + ", which has no copy header on line 1");
    }
  });

  test("a file that names goat2 without the header fails unless it is listed", () => {
    const files = { [ROOT]: "// As in goat2-host.\n" };
    expect(check(files, { ...listed, copies: [] })).toHaveLength(1);
    expect(check(files, { ...listed, copies: [], mentions: [{ path: ROOT, reason: "a comment" }] })).toEqual([]);
    // The name of an imported crate is not a sign of copied code.
    expect(check({ [ROOT]: "use goat2_near::near;\n" }, { ...listed, copies: [] })).toEqual([]);
  });

  test("code of an imported crate fails without the header, wherever it is", () => {
    const found = check({ [ROOT]: "fn mine() {\n" + body + "\n}\n" }, { ...listed, copies: [] });
    expect(found.join("\n")).toContain("repeats code of native/goat2/crates/goat2-near/src/lib.rs");
  });

  test("a copy that other crates can reach fails", () => {
    for (const [root, reason] of [
      ["pub mod copy;", "public module"], ["mod copy;\npub use copy::Thing;", "pub use"], ["mod copy;\npub use {other::A, crate::copy::Thing};", "pub use"], ["mod other;", "not declared"],
      ["mod copy;\npub type Thing = copy::Thing;", "pub type"], ["mod copy;\n#[path = \"copy.rs\"]\npub mod shown;", "second time"],
    ] as const) expect(check({ [ROOT]: root, [FILE]: HEADER + "\n" }).join("\n"), root).toContain(reason);
  });

  test("a private module that passes a copy on counts, too", () => {
    const middle = "native/ocx-x/src/middle.rs";
    const files = (root: string) => ({ [ROOT]: root, [FILE]: HEADER + "\n", [middle]: "pub use crate::copy::*;\n" });
    expect(check(files("mod copy;\nmod middle;\nuse middle::Thing;"))).toEqual([]);
    expect(check(files("mod copy;\nmod middle;\npub use middle::Thing;")).join("\n")).toContain("made public again");
    expect(check(files("mod copy;\npub mod middle;")).join("\n")).toContain("made public again by a pub use or pub type in " + middle);
  });

  test("the list and the headers have to agree", () => {
    const files = { [ROOT]: "mod copy;", [FILE]: HEADER + "\n" };
    expect(check(files, { ...listed, copies: [] }).join("\n")).toContain("does not list");
    expect(check(files, { ...listed, copies: [{ path: FILE, commit: "b".repeat(40), source: SOURCE }] }).join("\n")).toContain("another commit or source");
    expect(check({ [ROOT]: "" }).join("\n")).toContain("lists " + FILE);
    expect(check({ [ROOT]: "" }, { ...listed, copies: [], mentions: [{ path: ROOT, reason: "old" }] }).join("\n")).toContain("does not name goat2");
    const data = { ...listed, copies: [], data: [{ path: "native/ocx-x/data.json", commit: COMMIT, source: "crates/goat2-far/data.json", sha: "1" }] };
    expect(check({}, data, { "native/ocx-x/data.json": "1" })).toEqual([]);
    expect(check({}, data, { "native/ocx-x/data.json": "2" }).join("\n")).toContain("another content");
  });

  test("a copy of a crate that is imported fails", () => {
    const source = "crates/goat2-near/src/lib.rs";
    const files = { [ROOT]: "mod copy;", [FILE]: HEADER.replace(SOURCE, source) + "\n" };
    expect(check(files, { ...listed, copies: [{ path: FILE, commit: COMMIT, source }] }).join("\n")).toContain("Use the crate");
  });
});

describe("the Rust reader", () => {
  test("keeps strings and leaves comments out", () => {
    const text = 'a /* "x" /* nested */ */ "s\\"\\u{41}" // "y"\nr#"raw "q" "# b"z" \'"\' &\'a str';
    expect(tokenize(text).filter(token => token.kind === "string").map(token => token.text)).toEqual(['s"A', 'raw "q" ', "z"]);
    expect(tokenize(text).filter(token => token.kind === "word").map(token => token.text)).toEqual(["a", "a", "str"]);
  });

  test("reads module declarations at the top level only", () => {
    const root = "pub mod open;\nmod shut;\npub(crate) mod inner { pub mod deep; }\n// pub mod shut;\n";
    expect(["open", "shut", "inner", "deep", "none"].map(name => moduleVisibility(root, name))).toEqual(["pub", "private", "pub(crate)", null, null]);
    expect([...publicReexports("pub(crate) use a::B; use c::D; pub use e::{F, g::H};")]).toEqual(["e", "F", "g", "H"]);
  });
});
