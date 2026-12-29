/**
 * PH-13: the CLIs that PH-09 left out, each as a real child of a real proxy. Every turn has a helper process that
 * ignores SIGTERM, and every case ends with neither the CLI nor the helper left.
 */
import assert from "node:assert/strict";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { assertEgressBlocked, requireNamespace } from "../../drive/network";
import { signalProcess } from "../../drive/process-table";
import { waitUntil } from "../../drive/tree";
import type { Action, Cli } from "./child";
import { question, withCli, type CliRun, type Family, type Outcome, type TurnOptions } from "./engine";
import { museHttp } from "./muse-http";

interface Expected {
  cli: Cli;
  /** Set where the proxy can keep the CLI for the caller's next turn. */
  thread?: string;
  /** Arguments that must be there, in this order. */
  argv: string[];
  /** The requests that lead to a turn. */
  methods?: string[];
  /** What the CLI is told when the caller goes away. "term" where it has no such message. */
  cancel: "cancelled" | "term";
  quota: string;
  exit: string;
  kill: string;
}
const claudeArgs = ["--output-format", "stream-json", "--input-format", "stream-json", "--include-partial-messages", "--verbose"];
const expected: Record<string, Expected> = {
  grok: { cli: "grok", argv: ["--permission-mode", "default", "agent", "--no-leader", "stdio"],
    methods: ["initialize", "session/new", "session/prompt"],
    cancel: "cancelled", quota: "grok_acp_quota_exhausted", exit: "grok_acp_protocol", kill: "grok_acp_protocol" },
  vibe: { cli: "vibe", argv: [], methods: ["initialize", "session/new", "session/prompt"],
    cancel: "cancelled", quota: "vibe_acp_allowance_exhausted", exit: "vibe_acp_protocol", kill: "vibe_acp_protocol" },
  codex: { cli: "codex", argv: ["features.shell_tool=false", "features.unified_exec=false", "app-server", "--listen", "stdio://"],
    methods: ["initialize", "initialized", "config/read", "skills/list", "thread/start", "turn/start"],
    cancel: "cancelled", quota: "codex_app_server_rate_limited", exit: "codex_app_server_protocol", kill: "codex_app_server_protocol" },
  claude: { cli: "claude", argv: ["-p", ...claudeArgs, "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--setting-sources", ""],
    cancel: "term", quota: "rate_limit_exceeded", exit: "process_exit_error", kill: "protocol_error" },
  "claude-session": { cli: "claude", thread: "PH-13", argv: [...claudeArgs, "--permission-prompt-tool", "stdio", "--tools", "", "--strict-mcp-config", "--setting-sources", ""],
    cancel: "cancelled", quota: "rate_limit_exceeded", exit: "process_exit_error", kill: "protocol_error" },
};

function answered(outcome: Outcome) {
  assert.deepEqual(outcome, { status: 200, text: "answer ✓", terminal: "response.completed", code: null });
}
function failed(outcome: Outcome, code: string, text = "") {
  assert.deepEqual(outcome, { status: 200, text, terminal: "response.failed", code });
}

/** The proxy removes the folder shortly after the CLI has ended. */
async function assertRemoved(folder: string) {
  assert(await waitUntil(() => !existsSync(folder), 3000), "private folder left behind");
}

/** The CLI was started locked down, in a private folder that is gone with it, and was asked the caller's question. */
async function assertLaunch(run: CliRun, { child }: Family, { argv, methods, thread }: Expected) {
  const start = run.recorded("start", child.pid)!;
  let from = 0;
  for (const argument of argv) {
    const at = start.argv!.indexOf(argument, from);
    assert(at >= from, "argument missing or out of order: " + JSON.stringify(argument));
    from = at + 1;
  }
  const frames = run.frames(child.pid);
  if (methods) {
    assert.deepEqual(frames.map(frame => frame.method), methods);
    assert(start.cwd!.startsWith(run.homes.tmp + "/"), "CLI started outside a private folder");
    await assertRemoved(start.cwd!);
  }
  const text = JSON.stringify(frames.at(-1));
  assert.equal(text.split(question).length, 2, "question missing or repeated");
  const opening = frames.find(frame => frame.method === "session/new" || frame.method === "thread/start")?.params;
  if (run.cli === "vibe" || run.cli === "grok") assert.deepEqual(opening.mcpServers, []);
  if (run.cli === "vibe") {
    for (const name of ["VIBE_DEFAULT_APPROVAL_POLICY", "VIBE_DISABLED_TOOLS", "VIBE_ENABLE_AUTO_APPROVE", "VIBE_ENABLE_MCP"]) assert(start.names!.includes(name), name);
  }
  if (run.cli === "codex") assert.deepEqual([opening.sandbox, opening.approvalPolicy, opening.ephemeral], ["read-only", "untrusted", true]);
  if (run.cli === "claude") assert.equal(start.argv!.includes("--no-session-persistence"), thread === undefined);
}

/** Starts a turn that shows some text and then stays open. */
async function held(run: CliRun, options: TurnOptions) {
  const visible = Promise.withResolvers<void>();
  const outcome = run.turn({ ...options, seen: text => { if (text === "visible") visible.resolve(); } });
  outcome.catch(() => undefined);
  const family = await run.family();
  await Promise.race([visible.promise, outcome.then(() => { throw new Error("turn ended before its text"); })]);
  assert.deepEqual(run.alive(family), ["child", "grandchild"]);
  return { outcome, family };
}

async function answer(run: CliRun, options: TurnOptions) {
  const pending = run.turn(options);
  const family = await run.family();
  answered(await pending);
  return family;
}

const situations: Record<string, (spec: Expected) => Promise<void>> = {
  success: spec => withCli(spec.cli, ["answer"], async run => {
    const family = await answer(run, {});
    await run.assertReaped(family);
    await assertLaunch(run, family, { ...spec, thread: undefined });
  }),
  cancel: spec => withCli(spec.cli, ["hold", "answer"], async run => {
    const caller = new AbortController();
    const { outcome, family } = await held(run, { signal: caller.signal, thread: spec.thread });
    caller.abort();
    await assert.rejects(outcome, { name: "AbortError" });
    await run.assertReaped(family);
    assert(run.recorded(spec.cancel, family.child.pid), "the CLI was not told: " + spec.cancel);
    // The proxy is not affected by the caller that went away.
    await run.assertReaped(await answer(run, {}));
  }),
  quota: spec => withCli(spec.cli, ["quota"], async run => {
    const pending = run.turn({ thread: spec.thread });
    const family = await run.family();
    failed(await pending, spec.quota);
    await run.assertReaped(family);
    run.assertDispatches();
  }),
  exit: spec => withCli(spec.cli, ["exit", "hold"], async run => {
    const pending = run.turn({ thread: spec.thread });
    const first = await run.family();
    failed(await pending, spec.exit);
    await run.assertReaped(first);
    const second = await held(run, { thread: spec.thread });
    signalProcess(second.family.child, "SIGKILL");
    failed(await second.outcome, spec.kill, "visible");
    await run.assertReaped(second.family);
  }),
  pipe: spec => withCli(spec.cli, ["pipe"], async run => {
    const { outcome, family } = await held(run, { thread: spec.thread });
    signalProcess(family.child, "SIGKILL");
    await run.assertReaped(family);
    failed(await outcome, spec.kill, "visible");
  }),
  stop: spec => withCli(spec.cli, ["hold"], async run => {
    const { family } = await held(run, { thread: spec.thread });
    await run.stop();
    assert.deepEqual(run.alive(family), []);
  }),
};

/** A CLI that is kept for the caller's next turn serves it, and ends with the proxy at the latest. */
const kept = (cli: Cli) => withCli(cli, ["answer", "answer"], async run => {
  const first = await answer(run, { thread: "PH-13" });
  await Bun.sleep(300);
  assert.deepEqual(run.alive(first), ["child", "grandchild"], "the CLI was not kept");
  const second = await answer(run, { thread: "PH-13", input: [
    { role: "user", content: question }, { role: "assistant", content: "answer ✓" }, { role: "user", content: "PH-13 second" },
  ] });
  assert.equal(second.child.pid, first.child.pid);
  const frame = JSON.stringify(run.frames(second.child.pid).at(-1));
  assert(frame.includes("PH-13 second") && !frame.includes(question), "the kept CLI got the old question again");
  await run.stop();
  assert.deepEqual([...run.alive(first), ...run.alive(second)], []);
});

/** A CLI that ends between two turns, when no turn is there to notice it, leaves nothing either. */
const idle = (cli: Cli) => withCli(cli, ["answer"], async run => {
  const family = await answer(run, { thread: "PH-13" });
  await Bun.sleep(300);
  assert.deepEqual(run.alive(family), ["child", "grandchild"], "the CLI was not kept");
  signalProcess(family.child, "SIGKILL");
  await run.assertReaped(family);
});

/**
 * Muse has no turns of this kind. The proxy starts its CLI only to read the plan's usage and models, on a refresh of
 * the quotas. No caller can cancel that, so the probe's own time limit takes the place of a cancellation.
 */
const museProbe: Record<string, () => Promise<void>> = {
  success: () => withCli("muse", ["answer"], async run => {
    const pending = run.quotas(true);
    const family = await run.family();
    const { account } = await pending;
    assert.deepEqual(account?.windows.map(({ kind, usedPercent }) => [kind, usedPercent]), [["five_hour", 42], ["weekly", 17]]);
    assert.equal(account.quotaUnavailable, undefined);
    await run.assertReaped(family);
    const start = run.recorded("start", family.child.pid)!;
    assert.deepEqual(start.argv, ["serve", "--disable-shell", "--disable-write", "--no-session-log"]);
    await assertRemoved(start.cwd!);
    assert.deepEqual(run.frames(family.child.pid).map(frame => frame.method), ["initialize", "initialized", "model/list"]);
  }),
  cancel: () => withCli("muse", ["hold"], async run => {
    const pending = run.quotas(true);
    const family = await run.family();
    const { account } = await pending;
    assert.equal(account, undefined, "a probe without an answer produced a reading");
    await run.assertReaped(family);
  }),
  quota: async () => {
    // Without an earlier reading a refusal leaves nothing to show. With one, that reading stays and is marked.
    await withCli("muse", ["quota", "answer", "quota"], async run => {
      const probe = async () => {
        const pending = run.quotas(true);
        const family = await run.family();
        const { account } = await pending;
        await run.assertReaped(family);
        return account;
      };
      assert.equal(await probe(), undefined);
      assert.equal((await probe())?.quotaUnavailable, undefined);
      const refused = await probe();
      assert.equal(refused?.quotaUnavailable, true);
      assert.deepEqual(refused.windows.map(({ usedPercent }) => usedPercent), [42, 17]);
    });
  },
  exit: () => withCli("muse", ["exit", "hold"], async run => {
    const pending = run.quotas(true);
    const first = await run.family();
    assert.equal((await pending).account, undefined);
    await run.assertReaped(first);
    const killed = run.quotas(true);
    const second = await run.family();
    signalProcess(second.child, "SIGKILL");
    assert.equal((await killed).account, undefined);
    await run.assertReaped(second);
  }),
  stop: () => withCli("muse", ["hold"], async run => {
    const pending = run.quotas(true);
    pending.catch(() => undefined);
    const family = await run.family();
    await run.stop();
    assert.deepEqual(run.alive(family), []);
  }),
};

const controls: Record<string, () => Promise<void>> = {
  // A helper in a session of its own is out of reach for a group signal. The checks must see it.
  "control-escaped-helper": () => withCli("vibe", ["escape"], async run => {
    const { outcome, family } = await held(run, {});
    signalProcess(family.child, "SIGKILL");
    failed(await outcome, "vibe_acp_protocol", "visible");
    try {
      await assert.rejects(run.assertReaped(family), /left behind while the proxy runs/);
      assert.throws(() => run.tree.assertGone(), new RegExp("surviving descendant " + family.grandchild.pid + "@"));
    } finally {
      signalProcess(family.grandchild, "SIGKILL");
    }
  }),
  "control-extra-dispatch": () => withCli("vibe", ["answer", "answer"], async run => {
    await answer(run, {});
    const pending = run.turn();
    assert(await waitUntil(() => run.dispatches().length === 2, 10_000));
    assert.throws(() => run.assertDispatches(), /missing or extra dispatch/);
    await run.family();
    answered(await pending);
  }),
  // The whole message, because it would be a longer one if the case had failed before the teardown.
  "control-truncated-ledger": () => assert.rejects(withCli("vibe", ["answer"], async run => {
    await run.assertReaped(await answer(run, {}));
    const before = run.records();
    appendFileSync(join(run.homes.bin, "records"), '{"kind":"term",');
    assert.deepEqual(run.records(), before, "an unfinished row hides complete ones while the proxy runs");
  }), { message: "incomplete simulator ledger" }),
};

const cases: Record<string, () => Promise<void>> = {
  ...Object.fromEntries(Object.entries(expected).flatMap(([name, spec]) =>
    // The plain Claude case covers a success without a kept session.
    Object.entries(situations).filter(([situation]) => name !== "claude-session" || situation !== "success")
      .map(([situation, play]) => [name + "-" + situation, () => play(spec)]))),
  "grok-kept": () => kept("grok"),
  "claude-session-kept": () => kept("claude"),
  "grok-idle": () => idle("grok"),
  "claude-session-idle": () => idle("claude"),
  ...Object.fromEntries(Object.entries(museProbe).map(([situation, play]) => ["muse-probe-" + situation, play])),
  ...Object.fromEntries(Object.entries(museHttp).map(([situation, play]) => ["muse-http-" + situation, play])),
  ...controls,
};

const wanted = process.argv.slice(2);
if (wanted[0] === "--list") {
  console.log(Object.keys(cases).join("\n"));
  process.exit(0);
}
await requireNamespace(import.meta.path, wanted);
await assertEgressBlocked();
for (const id of wanted.length > 0 ? wanted : Object.keys(cases)) {
  assert(Object.hasOwn(cases, id), "unknown case");
  await cases[id]!();
  console.log("PASS " + id);
}
