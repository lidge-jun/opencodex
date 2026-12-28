/** A multi-call launcher (`codex -> vp`) picks its command by the name it was started with. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultAcpSpawn } from "../../src/adapters/acp-core/process";
import { defaultAgyAcpSpawn } from "../../src/adapters/agy-acp/process";
import { defaultCursorAcpSpawn } from "../../src/adapters/cursor-acp/process";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "ocx-launcher-name-")); });
afterEach(() => { removeTreeWithRetry(root); });

describe.skipIf(process.platform === "win32")("a symlinked multi-call launcher", () => {
  test.each([
    ["agy-acp and codex-app-server", defaultAgyAcpSpawn], ["acp-core", defaultAcpSpawn], ["cursor-acp", defaultCursorAcpSpawn],
  ] as const)("%s starts it by the link, in a group of its own, with untouched arguments", async (_, launch) => {
    const target = join(root, "multi-call");
    writeFileSync(target, '#!/bin/sh\nprintf "%s\\n" "$0" "$(ps -o pgid= -p $$ | tr -d " ")" "$@"\n', { mode: 0o755 });
    const link = join(root, "codex");
    symlinkSync(target, link);
    const args = ["-c", 'model_provider="openai"', "", "two words", 'x" & echo injected & "', "%PATH%", "one\ntwo"];
    const child = launch(link, args, { cwd: root, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    let output = "";
    child.stdout!.on("data", chunk => { output += chunk; });
    expect(await new Promise(resolve => child.once("close", resolve))).toBe(0);
    expect(output).toBe([link, String(child.pid), ...args, ""].join("\n"));
  });
});
