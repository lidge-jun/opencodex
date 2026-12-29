import { afterEach, expect, test } from "bun:test";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import {
  clearSessionListCache,
  readSessionListCache,
  writeSessionListCache,
} from "../src/session-list-cache";

let dom: DomHarness | null = null;

function install() {
  dom = installDom({ omit: ["localStorage"], windowGlobals: ["sessionStorage"], reactActEnvironment: false });
  sessionStorage.clear();
}

afterEach(() => {
  dom?.restore();
  dom = null;
});

test("session list cache round-trips non-secret JSON shapes", () => {
  install();
  writeSessionListCache("ocx.test", { range: "30d", surface: "claude", n: 3 });
  expect(readSessionListCache<{ range: string; surface: string; n: number }>("ocx.test")).toEqual({
    range: "30d",
    surface: "claude",
    n: 3,
  });
  clearSessionListCache("ocx.test");
  expect(readSessionListCache("ocx.test")).toBeNull();
});

test("session list cache returns null for corrupt JSON", () => {
  install();
  sessionStorage.setItem("ocx.bad", "{not-json");
  expect(readSessionListCache("ocx.bad")).toBeNull();
});
