import { toolBoundary, siwc } from "./http";
import { assertDispatches } from "./observe";
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { assertEgressBlocked, requireNamespace } from "../../drive/network";
import { presenceOf, readProcess, signalProcess } from "../../drive/process-table";
import { waitUntil } from "../../drive/tree";
import type { RecordLine } from "../../sim/acp-child";
import type { SseParseResult } from "../../verifier/types";
import { initial, withProxy, type ProxyRun } from "./proxy";

const a = "default", b = "account-2";
const quota = "agy_acp_quota_exhausted";
function terminal(wire: SseParseResult, code?: string) {
  assert.equal(wire.terminalTuple?.type, code ? "response.failed" : "response.completed", wire.eventTypes + " " + wire.terminalTuple?.errorCode);
  assert.equal(wire.terminalTuple.errorCode, code ?? null);
}
function answer(wire: SseParseResult) {
  terminal(wire);
  assert.equal(wire.textConcat, "answer ✓");
  assert.equal(wire.functionCalls.length, 0);
}
/** Execute each delivered item. A replayed client call creates another effect and fails the case. */
async function park(p: ProxyRun, count = 1) {
  const wire = await p.request([a]);
  terminal(wire);
  const calls = wire.events.flatMap(e => {
    const item = e.json?.item as { type: string; name: string; call_id: string; arguments: string };
    return e.effectiveType === "response.output_item.done" && item.type === "function_call" ? [item] : [];
  });
  assert.equal(calls.length, count);
  assert.equal(new Set(calls.map(c => c.call_id)).size, count);
  const effects: string[] = [];
  const results = calls.map((call, index) => {
    assert.equal(call.name, "read_fixture");
    assert.equal(JSON.parse(call.arguments).step, index + 1);
    effects.push(call.call_id);
    return { type: "function_call_output", call_id: call.call_id, output: "effect-" + effects.length };
  });
  const pid = p.sends()[0].pid;
  const child = p.tree.observeReady(pid);
  assert(p.frames().some(f => f.pid === pid && f.method === "session/cancel"));
  return { calls, effects, results, child, input: [...initial, ...calls, ...results] };
}

function transcript(p: ProxyRun, id: string, full: boolean, step = 1) {
  const prompt = p.sends().at(-1).params.prompt.map((part: { text: string }) => part.text).join("\n");
  const question = prompt.indexOf(initial[0]!.content);
  const call = prompt.indexOf("[call read_fixture id=" + id + "]");
  const result = prompt.indexOf("[result id=" + id + "]");
  const effect = "effect-" + step;
  assert.equal(question >= 0, full);
  assert(question < call && call < result && result < prompt.indexOf(effect), "ordered transcript missing");
  assert.equal(prompt.split(effect).length, 2);
  assert.equal(prompt.split("[result id=" + id + "]").length, 2);
  assert(prompt.slice(call, result).includes(JSON.stringify({ step })));
}

/** Append the first half of a row while a real simulator is alive, and return the row with its other half. */
async function tear(p: ProxyRun) {
  const { child } = await park(p);
  // This is the last row of a parked simulator, so nothing else is written into the torn one.
  assert(await waitUntil(() => p.records().some(r => r.kind === "cancelled" && r.pid === child.pid), 2000));
  p.tree.observeReady(child.pid);
  const row: RecordLine = { kind: "late", pid: child.pid, account: a };
  const text = JSON.stringify(row) + "\n";
  const append = (part: string) => appendFileSync(join(p.homes.bin, "records"), part);
  append(text.slice(0, 20));
  return { row, finish: () => append(text.slice(20)) };
}

const cases: Record<string, () => Promise<void>> = {
  "extra-dispatch": () => withProxy({ actions: ["text-quota", "answer"] }, async p => {
    terminal(await p.request([a]), quota);
    // Inject a second real prompt as a misbehaving replay would.
    answer(await p.request([b]));
    assert.throws(() => assertDispatches(p.sends().map(f => f.account), { dispatches: [a] }), /unexpected physical dispatch/);
  }),
  "surviving-grandchild": () => withProxy({ actions: ["tree"] }, async p => {
    const held = await park(p);
    const orphan = p.records().find(r => r.kind === "grandchild")!;
    const identity = [...p.tree.seen.values()].find(e => e.pid === orphan.pid)!;
    assert.equal(identity.parentPid, held.child.pid);
    signalProcess(held.child, "SIGKILL");
    try {
      // Reparenting can precede the last thread of the killed parent exiting.
      // Only the original detached child should trigger the leak assertion.
      assert(await waitUntil(() => {
        if (presenceOf(held.child, readProcess(held.child.pid)) === "running") return false;
        const current = readProcess(identity.pid);
        return current !== null && current.parentPid !== held.child.pid && presenceOf(identity, current) === "running";
      }, 4000), "parent did not exit with the original grandchild still running after reparenting");
      assert.throws(() => p.tree.assertGone(), new RegExp("surviving descendant " + identity.pid + "@"));
    }
    finally { signalProcess(identity, "SIGKILL"); }
  }),
  "early-exit": () => withProxy({ actions: ["exit"] }, async p => terminal(await p.request([a]), "agy_acp_protocol")),
  "unfinished-row": () => withProxy({ actions: ["tool"] }, async p => {
    const { row, finish } = await tear(p);
    const before = p.records();
    assert.equal(before.at(-1)!.kind, "cancelled");
    finish();
    assert.deepEqual(p.records(), [...before, row]);
  }),
  // The whole message, because it would be a longer one if the scenario had failed before the teardown.
  "truncated-ledger": () => assert.rejects(withProxy({ actions: ["tool"] }, async p => { await tear(p); }),
    { message: "incomplete simulator ledger" }),
  "1": async () => {
    await withProxy({ actions: ["quota", "split"] }, async p => {
      answer(await p.request([a, b]));
      assert(p.records().some(r => r.kind === "split"));
    });
    // The ingress budget can stop earlier than the pool selector's six-account cap.
    await withProxy({ profiles: 7, actions: Array(7).fill("quota") }, async p => {
      terminal(await p.request([a, b, "account-3", "account-4"]), quota);
    });
  },
  "2": async () => {
    await withProxy({ actions: ["late-tool", "answer"] }, async p => {
      const held = await park(p);
      p.release("after-handoff");
      assert(await waitUntil(() => p.records().some(r => r.kind === "late"), 2000));
      assertDispatches(p.sends().map(f => f.account), { dispatches: [a] });
      answer(await p.request([a], held.input));
    });
    await toolBoundary(false);
    await toolBoundary(true);
    for (const step of ["text-quota", "thought-quota"] as const) {
      await withProxy({ actions: [step] }, async p => {
        const wire = await p.request([a]);
        terminal(wire, quota);
        const expected = step === "text-quota" ? "response.output_text.delta" : "response.reasoning_summary_text.delta";
        const visible = wire.events.find(e => e.effectiveType === expected);
        assert(visible && typeof visible.json?.delta === "string" && visible.json.delta.includes("visible"));
        assert(visible.index < wire.terminalEvents[0]!.index);
        if (step === "thought-quota") assert.equal(wire.textConcat, "");
      });
    }
  },
  "3": () => withProxy({ actions: ["tool", "quota", "answer", "answer"] }, async p => {
    const held = await park(p);
    answer(await p.request([a, b], [{ role: "user", content: "other-D12" }], "B"));
    p.tree.observeReady(held.child.pid);
    answer(await p.request([a], held.input));
    assert.equal(p.sends().at(-1).pid, held.child.pid);
    transcript(p, held.effects[0]!, false);
  }),
  "4": () => withProxy({ actions: ["tool", "quota", "answer"] }, async p => {
    const held = await park(p);
    answer(await p.request([a, b], held.input));
    assert.equal(p.sends()[1].pid, held.child.pid);
    assert(p.frames().some(f => f.pid === p.sends()[2].pid && f.method === "session/new"));
    assert.notEqual(p.sends()[2].params.sessionId, p.sends()[1].params.sessionId);
    assert.equal(presenceOf(held.child, readProcess(held.child.pid)), "ended");
    assert.equal(held.effects.length, 1);
    transcript(p, held.effects[0]!, true);
  }),
  "6": () => withProxy({ actions: ["parallel", "answer"] }, async p => {
    const held = await park(p, 2);
    terminal(await p.request([], held.input.slice(0, -1)), "agy_acp_tool_catalog");
    p.tree.observeReady(held.child.pid);
    answer(await p.request([a], [...held.input, held.results[0]]));
    assert.equal(p.sends().at(-1).pid, held.child.pid);
    assert.equal(held.effects.length, 2);
    held.effects.forEach((id, i) => transcript(p, id, false, i + 1));
  }),
  "7": async () => {
    // Deliver once after expiry and once during TERM grace. Both must cold-resume.
    for (const action of ["tool", "tree"] as const) {
      await withProxy({ actions: [action, "answer"], waitMs: 400 }, async p => {
        const held = await park(p);
        if (action === "tree") {
          assert(await waitUntil(() => p.records().some(r => r.kind === "term" && r.pid === held.child.pid), 3000));
          p.tree.observeReady(held.child.pid);
        } else {
          assert(await waitUntil(() => presenceOf(held.child, readProcess(held.child.pid)) !== "running", 4000), "parked child survived timeout");
        }
        answer(await p.request([a], held.input));
        assert(presenceOf(held.child, readProcess(held.child.pid)) !== "running");
        const [first, next] = p.sends();
        assert.notEqual(first.pid, next.pid);
        assert.deepEqual(p.frames().filter(f => f.pid === next.pid).map(f => f.method), ["initialize", "session/resume", "session/prompt"]);
        assert.equal(first.params.sessionId, next.params.sessionId);
        assert.equal(first.params.sessionId, p.frames().find(f => f.method === "session/resume").params.sessionId);
        transcript(p, held.effects[0]!, false);
      });
    }
  },
  "8": () => withProxy({ actions: ["tree", "answer"] }, async p => {
    const held = await park(p);
    await p.stop();
    assert(p.records().some(r => r.kind === "term" && r.pid === held.child.pid));
    await p.start();
    answer(await p.request([a], held.input));
    assert.notEqual(p.sends()[0].params.sessionId, p.sends()[1].params.sessionId);
    assert(!p.frames().some(f => f.method === "session/resume"));
    transcript(p, held.effects[0]!, true);
  }),
  "5": () => withProxy({ actions: ["late-quota", "answer"] }, async p => {
    const wire = await p.request([a, b]);
    answer(wire);
    assert(p.records().some(r => r.kind === "late"));
    assert(!JSON.stringify(wire.events).includes("discarded-late"));
  }),
  "9": async () => {
    await siwc();
    await withProxy({ actions: ["transient", "answer"] }, async p => answer(await p.request([a, a])));
    await withProxy({ actions: ["overload", "overload", "overload"] }, async p => {
      terminal(await p.request([a, a, a]), "agy_acp_protocol");
    });
  },
};
await requireNamespace(import.meta.path, process.argv.slice(2));
await assertEgressBlocked();
for (const id of process.argv.length > 2 ? process.argv.slice(2) : Object.keys(cases)) {
  assert(Object.hasOwn(cases, id), "unknown case");
  await cases[id]!();
  console.log("PASS D12-" + id);
}
