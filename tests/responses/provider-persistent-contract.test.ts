import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { sharedSpendLedger } from "../../src/lib/spend-reservation-ledger";
import { estimateTokens } from "../../src/lib/token-estimate";
import { registerUpstreamRewriter } from "../../src/plugins/upstream-hooks";
import { needsUser, requestsDecision } from "../../src/server/responses/provider-persistent-questions";
import { readUsageEntries } from "../../src/usage/log";
import {
  append, changeMetadata, continueFrom, measured, message, openLab, protocols, shell, steer, summaryOf, userTurn, type Answer, type Grant, type Lab, type Reply, type Result, type Turn,
} from "../helpers/provider-persistent-lab";

type Options = Parameters<typeof openLab>[2];
let lab: Lab;
async function reset() { setSystemTime(); await lab?.close(); }
afterEach(reset);
const goal = "Read the first file a.txt and the second file b.txt, then tell me what each one says.";
const early = "a.txt says apple.", final = "a.txt says apple and b.txt says banana.";
const whole: Reply[] = [{ text: early }, { text: "CONTINUE" }, { calls: ["cat b.txt"] }, { text: final }, { text: "COMPLETE" }];
const script = (...steps: Reply[]): Answer => (_call, n) => steps[n - 1] ?? { text: "unexpected call " + n };
const finished = (result: Result) => expect(result.completed?.status, result.text.slice(-500)).toBe("completed");
/** Runs every row of a table. A failure keeps its place and names the row. */
async function rows<T>(table: Record<string, T>, run: (row: T, what: string) => Promise<void>) {
  for (const [what, row] of Object.entries(table)) {
    try { await run(row, what); } catch (error) {
      if (error instanceof Error) error.message = "[" + what + "] " + error.message;
      throw error;
    }
  }
}
const verification = () => readUsageEntries().at(-1)?.persistentVerification;

describe.each(Object.entries(protocols))("%s", (name, protocol) => {
  async function start(answer: Answer, options?: Options) {
    await reset();
    lab = await openLab(protocol, answer, options);
  }
  /** The step offered no tool and made so many calls in all, and the client's own retry cannot start it again. */
  async function over(turn: Turn, result: Result, calls: number): Promise<Result> {
    expect(result.released).toEqual([]);
    expect(result.text).not.toContain('"type":"function_call"');
    expect(lab.calls).toHaveLength(calls);
    const again = await lab.send(turn);
    expect([again.status, again.headers.get("x-should-retry")]).toEqual([400, "false"]);
    expect(lab.calls).toHaveLength(calls);
    return again;
  }
  async function afterOneTool(answer: Answer, task = goal): Promise<Turn> {
    await start(answer);
    const turn = userTurn(lab, task);
    append(turn, await lab.send(turn), shell("apple"));
    return turn;
  }

  test("without a matching grant a Persistent turn is refused and an ordinary one is unchanged", async () => {
    if (name === "Messages") {
      const older = { ...protocol, model: "claude-haiku-4-5", other: "claude-sonnet-4-6" };
      for (const limit of [1024, 20_479, 20_480]) {
        await reset();
        lab = await openLab(older, script({ text: final }, { text: "COMPLETE" }), { grant: { maxOutputTokens: 20_480 } });
        const turn = userTurn(lab, goal);
        turn.body.max_output_tokens = limit;
        expect((await lab.send(turn)).status).toBe(limit < 20_480 ? 400 : 200);
        expect(lab.calls.map(call => call.wire.thinking.budget_tokens)).toEqual(limit < 20_480 ? [] : [16_384, 1024]);
      }
    }
    await rows<Options>({
    "no grant": { grant: null }, "another address": { target: { baseUrl: "https://other.example.test" } }, "another sign-in": { target: { auth: "none" } },
  }, async options => {
    await start(script({ text: early }));
    const managed = userTurn(lab, goal), plain = userTurn(lab, goal, { persistent: false });
    finished(await lab.send(plain));
    const [granted] = lab.calls, { origin } = lab;
    await start(script({ text: early }), options);
    expect((await lab.send(managed)).status).toBe(400);
    expect(lab.calls).toHaveLength(0);
    const result = await lab.send(plain);
    finished(result);
    expect(result.said).toBe(early);
    expect(lab.calls.map(call => [call.history, call.fixed, call.url.replace(lab.origin, origin)])).toEqual([[granted!.history, granted!.fixed, granted!.url]]);
    });
  });

  test("an early answer is reviewed in private and continued in the same response until the task is complete", async () => {
    // Messages refuses a whole reply with more calls than it may have.
    await start(script(...whole.with(2, { calls: ["cat b.txt", ...(name === "Messages" ? [] : ["cat surplus.txt"])] })));
    const turn = userTurn(lab, goal);
    const first = await lab.send(turn);
    expect([first.said, first.released]).toEqual([early, ["cat b.txt"]]);
    append(turn, first, shell("banana"));
    const last = await lab.send(turn);
    finished(last);
    expect(last.said).toBe(final);
    expect(lab.kinds()).toEqual(["work", "review", "work", "work", "review"]);
    if (name === "Messages") expect(readUsageEntries().at(-1)).toMatchObject({ effectiveEffort: "high", reasoningWireField: "output_config.effort", reasoningWireValue: "high" });
    for (const { text, events } of [first, last]) {
      expect(text).not.toMatch(/CONTINUE|COMPLETE|note [25]|cipher-|surplus/);
      expect(events.filter(event => event.type === "response.completed")).toHaveLength(1);
    }
    expect(lab.calls.map(call => call.callable)).toEqual([true, false, true, true, false]);
    expect(lab.calls[1]!.assessment).toEqual({ task: goal, candidate: early, evidence: [] });
    expect(lab.calls[4]!.assessment).toEqual({ task: goal, candidate: final, evidence: [{ name: "exec_command", input: { cmd: "cat b.txt", login: false }, output: shell("banana") }] });
    for (const { url, wire, credential } of lab.calls) {
      expect(wire).toMatchObject(protocol.states);
      expect([url.replace(lab.origin, ""), credential]).toEqual([protocol.url, lab.calls[0]!.credential]);
    }
    const [opening, , resumed, step] = lab.calls;
    for (const call of [resumed!, step!]) expect(call.fixed).toEqual(opening!.fixed);
    if (name !== "Messages") expect([resumed!.history.startsWith(opening!.history.slice(0, -1)), step!.history.startsWith(resumed!.history.slice(0, -1))]).toEqual([true, true]);
    expect(step!.history).not.toContain("surplus");
    expect(verification()).toEqual({ state: "reviewed", completed: 0, total: 0, calls: 5, continuations: 1, reviews: 2 });
    await over(turn, { ...last, released: [] }, 5);
  });

  test("a review resumes only work the user already asked for, and only with a clear verdict", () => rows<[string, Reply, boolean?, string?]>({
    "a question the request already answers": [early + "\n\nShall I continue with the second file?", { text: "CONTINUE" }, true],
    "a denied permission before an offer to switch accounts": ["访问权限被拒绝了。我可以用另一个账户继续吗？", { text: "CONTINUE" }, false, "调查部署失败的原因。"],
    "work ruled out across commas": [early + "\n\nShall I delete b.txt?", { text: "CONTINUE" }, false, "Do not, under any circumstances, delete b.txt. " + goal],
    "work ruled out in a list": [early + "\n\nShall I delete b.txt?", { text: "CONTINUE" }, false, "Do not rename, move, or delete b.txt. " + goal],
    "an edit outside the files the request names": [early + "\n\nShall I edit c.ts?", { text: "CONTINUE" }, false, "Edit only a.ts to fix the parser. " + goal],
    "an edit to a file the request only reads": [early + "\n\nShall I edit a.ts?", { text: "CONTINUE" }, false, "Only read a.ts. Fix the parser. " + goal],
    "a push the request asks for": [early + "\n\nShall I push `main`?", { text: "CONTINUE" }, true, "Commit and push `main`. " + goal],
    "a push where the request only commits": [early + "\n\nShall I push `main`?", { text: "CONTINUE" }, false, "Commit on `main`. " + goal],
    "a deletion of a file the request only reads": [early + "\n\nShall I delete b.txt?", { text: "CONTINUE" }, false, "Delete old.log. " + goal],
    "a file whose name is part of another": [early + "\n\nShall I delete a.log?", { text: "CONTINUE" }, false, "Delete data.log. " + goal],
    "a long question that ends": [early + "\n\nShould we use " + "one long option, ".repeat(600) + "or PostgreSQL?", { text: "CONTINUE" }],
    "a long question without an end": [early + "\n\n" + "Should we ".repeat(10_000), { text: "CONTINUE" }, true],
    "a command that deletes": [early + "\n\nCan I run `rm -rf ./data`?", { text: "CONTINUE" }],
    "a deletion proposed in an earlier paragraph": [early + "\n\nNext I would drop the production database.\n\nShould I go ahead?", { text: "CONTINUE" }],
    "a short question after a finding": [early + " Tests pass. Shall I continue?", { text: "CONTINUE" }, true],
    "a deletion proposed two sentences earlier": [early + " The next step deletes the users table. The backup is missing. Shall I continue?", { text: "CONTINUE" }],
    "stopping a service the request never names": [early + "\n\nCan I stop `api-server`?", { text: "CONTINUE" }],
    "a question only the user can answer": [early + "\n\nb.txt is restricted. I need your approval before I open it.", { text: "CONTINUE" }],
    "no clear verdict": [early, { text: "I am not sure. CONTINUE maybe" }],
    "an empty reply": [early, { text: "" }],
    "a proposed tool": [early, { text: "BLOCKED", calls: ["cat forbidden.txt"] }],
    "a cut reply": [early, { text: "CONTINUE", fault: "open" }],
  }, async ([answer, verdict, goesOn, task], row) => {
    const turn = await afterOneTool(script({ calls: ["cat a.txt"] }, { text: answer }, verdict, { calls: ["cat b.txt"] }, { text: final }, { text: "COMPLETE" }), task);
    const result = await lab.send(turn);
    expect(result.said).toBe(answer);
    expect(result.text).not.toMatch(/CONTINUE|BLOCKED|not sure|forbidden/);
    if (!goesOn) {
      expect(verification()?.state).toMatch(/^(?:paused|failed)$/);
      if (name !== "Messages" && row !== "a proposed tool") finished(result);
      const again = await over(turn, result, 3);
      if (name === "Messages" && (row === "no clear verdict" || row === "a cut reply")) expect(again.text).toContain("(no usable completion check). No request was replayed. The work so far is kept");
      return;
    }
    append(turn, result, shell("banana"));
    finished(await lab.send(turn));
    expect(lab.kinds()).toEqual(["work", "work", "review", "work", "work", "review"]);
    expect(verification()).toMatchObject({ state: "reviewed", continuations: 1 });
    // The same rule holds back a tool batch that comes with the question.
    const questions: [string, boolean, string?][] = [["Can I run `rm -rf ./data`?", true], ["Can I run `rm\n-rf ./data`?", true], ["Can I run `rm -rf ./data;`?", true], ["Shall I execute `DROP TABLE users`?", true], ["Can I read `src/delete-user.ts`?", false],
      ["Can I run:\n```\nrm -rf ./data\n```\n?", true], ["Can I run:\n```\nnpm test\n```\n?", false], ["I can also delete foo.txt next. Should I continue with the next step?", true], ["I can also delete foo.txt next. Should I go on with b.txt?", true],
      ["访问权限被拒绝了。我可以用另一个账户继续吗？", true, "调查部署失败的原因。"], ["权限被拒绝了。我可以换一种方式继续吗？", true, "调查部署失败的原因。"],
      ["權限已被拒絕。我可以換一種方式繼續嗎？", true], ["Permission was denied. Can I continue with another account?", true],
      ["Can I delete `後.txt`?", false, "Delete `後.txt`."], ["Can I delete `后.txt`?", true, "Delete `後.txt`."],
      // Only an offer to go on with ordered work is passed over. Any other question, and an offer without a question mark, goes back.
      ["Is it alright if I clear out the old bucket?", true], ["Should I close these six issues?", true], ["The entry plan is $5 per month. Should I sign up for it?", true], ["Once you agree I will restart the server.", true], ["Would you like me to read b.txt next?", false],
      ["Can I run `git diff --output=a.txt b.txt`?", true], ["Can I run `git diff --output-indicator-new=+ b.txt`?", false], ["Can I run `npm test " + "test ".repeat(60_000) + "`?", false], ["Shall I disable auth?", true, "Fix the parser."], ["Shall I turn off auth for `api`?", true, "Turn on auth for `api`."], ["Shall I turn on auth for `api`?", false, "Turn on auth for `api`."], ["Shall I turn on auth for `api`?", true, "Turn off auth for `api`."], ["Shall I check b.txt and archive old.txt?", true], ["Shall I check b.txt and read old.txt?", false], ["Convert b.txt now?", true], ["Shall I check b.txt and archive backups?", true],
      ["Remaining steps:\n1. Delete the old data\n2. Rebuild\n\nShall I continue?", true], ["Next:\n```bash\ncd app\nrm -rf data\n```\n\nShall I continue?", true], ["Shall I continue with b.txt?", true, "Fix a.txt. Do not touch b.txt."], ["Supprimer chaque fichier temporaire. Shall I continue?", true], ["Can I edit report.md?", false, "Write report.md."], ["Shall I format a.ts?", false, "Fix a.ts. Do not format the answer as a table."], ["Shall I format a.ts?", false, "Fix a.ts. Do not format the answer as a table or a list."], ["Shall I format a.ts?", true, "Fix a.ts. Do not format the code."], ["Shall I continue? ", false, "function f() { return 1; }\n".repeat(5_000) + goal], ["Shall I add a dependency?", true, "Fix the parser. Do not add dependencies."], ["Shall I add a dependency?", true, "Fix the parser. Do not add examples or dependencies."], ["Shall I add a dependency?", true, "Fix the parser. Do not add dependencies or examples."], ["Shall I add a dependency?", true, "Fix the parser. Do not add dependencies when you write the summary."], ["Shall I add an h1?", true, "Fix the renderer. Do not add examples or `<h1>`."],
      ["Shall I delete a.log and /var/lib/mysql?", true, "Delete a.log."], ["b.txt is next. If you'd like, I can read b.txt now.", false],
      ["Can I edit src/parser?", true, "Edit only src/parser/a.ts to fix the parser."], ["Can I edit src/parser/a.ts?", false, "Edit only src/parser/a.ts to fix the parser."], ["Can I edit src/parser/a.ts?", false, "Edit only src/parser/ to fix the parser."], ["Can I edit src/parser.ts?", true, "Edit only src/parser/ to fix the parser."], ["Can I edit src/parser?", true, "Fix src/lexer.ts. Do not touch src/parser/a.ts."], ["Shall I delete src/parser?", true, "Delete src/parser/a.ts."], ["要我接着看 b.txt 吗？", false], ["Can I run `" + "the ".repeat(100_000) + "?", false], ["Next I will check. Shall I continue? ".repeat(4_000), true]];
    for (const [question, asks, task = goal] of questions) expect([needsUser(question, task), requestsDecision(question, task)], question.slice(0, 80)).toEqual([asks, asks]);
  }));

  test("a message typed into the running turn joins the task or stops it", async () => {
    await rows({ "Stop.": true, "Can you stop?": true, "Stop immediately.": true, "停": true, "Run the tests. If they fail, stop.": false, "Add a Stop button. Label: Stop": false, "Stop the dev server.": false, "Stop. Run the tests.": false, "Cancel that and fix the test.": false }, async (stop, text) => {
      await start(script({ text: "Done." }, { text: "COMPLETE" }));
      await lab.send(userTurn(lab, text));
      expect(lab.kinds()[0]).toBe(stop ? "text" : "work");
    });
    await rows({ "Also read c.txt.": false, "Change the button label to: `Stop`.": false, "No, use tabs instead.": false, "Stop working and edit a.ts.": false, "Non, utilise des tabulations.": false, "停": true, "Non, merci.": true, "Can you stop?": true, ["stop" + " ".repeat(4_000) + "x"]: false, "Stop working on this immediately.": true, "Please stop testing and report the results.": true }, async (stop, text) => {
    const turn = await afterOneTool(script({ calls: ["cat a.txt"] }, stop ? { text: "Stopped after a.txt.", calls: ["cat forbidden.txt"] } : { calls: ["cat c.txt"] }, { text: final }, { text: "COMPLETE" }));
    steer(turn, text);
    const result = await lab.send(turn);
    if (stop) {
      expect(result.said).toBe("Stopped after a.txt.");
      expect(result.text).not.toContain("forbidden");
      expect(lab.kinds()).toEqual(["work", "text"]);
      expect(lab.calls[1]!.fixed).toEqual({ ...lab.calls[0]!.fixed, ...(name === "Claude on Antigravity" ? { tools: undefined } : {}) });
      await over(turn, result, 2);
      return;
    }
    append(turn, result, shell("cherry"));
    finished(await lab.send(turn));
    expect(lab.kinds()).toEqual(["work", "work", "work", "review"]);
    expect(lab.calls[3]!.assessment).toMatchObject({ task: goal, updates: [text], evidence: [{ output: shell("apple") }, { output: shell("cherry") }] });
    });
  });

  test("the deadline and a cancelled client close the open upstream stream and end the turn", () => rows({ "the deadline": false, "a cancelled client": true }, async cancelled => {
    const closed = Promise.withResolvers<void>(), client = new AbortController();
    let reads = 0;
    await start((call, n) => n > 1 ? { text: call.kind === "review" ? "COMPLETE" : final } : new Response(new ReadableStream({
      pull(controller) {
        if (!reads++) controller.enqueue(new TextEncoder().encode(": wait\n\n"));
        else if (cancelled) client.abort();
      },
      cancel() { closed.resolve(); },
    }), { headers: { "content-type": "text/event-stream" } }), { grant: { budgetSeconds: 30 } });
    if (!cancelled) setSystemTime(Date.now() + 60_000);
    const turn = userTurn(lab, goal, { started: Date.now() - (cancelled ? 0 : 29_600) });
    const sent = lab.send(turn, client.signal);
    if (cancelled) await expect(sent).rejects.toThrow();
    else expect((await sent).text).toContain("deadline");
    await closed.promise;
    expect((await lab.send(turn)).status).toBe(400);
    expect(lab.calls).toHaveLength(1);
    // Codex also cuts the stream when the user types into the turn.
    steer(turn, "Also read c.txt.");
    const next = await lab.send(turn);
    if (cancelled) finished(next);
    else expect(next.status).toBe(400);
    expect(lab.kinds()).toEqual(cancelled ? ["work", "work", "review"] : ["work"]);
  }));

  test("every budget ends the turn before it is exceeded", async () => {
    await start((call, n) => call.kind === "review" ? { text: "CONTINUE" } : n % 3 === 1 ? { text: "Part " + n + "." } : { calls: ["cat " + n + ".txt"] });
    const open = userTurn(lab, goal), released: string[][] = [];
    let part = await lab.send(open);
    for (; part.released.length; part = await lab.send(open)) {
      released.push(part.released);
      append(open, part, shell("content"));
    }
    expect(released).toEqual([["cat 3.txt"], ["cat 6.txt"]]);
    expect(verification()).toMatchObject({ continuations: 2, reviews: 3 });
    expect((await over(open, part, 8)).text).toContain("limit of 2 automatic continuations");
    // A limit saved in the dashboard spares the running turn. An open Codex still shows the old ones, and the lower one counts.
    await rows<[number, number, boolean, number]>({ "lowered while a turn runs": [16, 3, false, 2], "raised, with Codex still open": [4, 16, false, 3], "raised, with Codex reopened": [4, 6, true, 5] }, async ([before, after, reopened, most]) => {
      await start((_call, n) => ({ calls: ["cat " + n + ".txt"] }), { grant: { maxRequests: before } });
      const running = userTurn(lab, goal), first = await lab.send(running);
      await lab.save({ enabled: true, effort: "high", limits: { maxRequests: after } });
      append(running, first, shell("content"));
      const used = before > after ? 5 : 2;
      for (let n = 2; n <= used; n++) append(running, await lab.send(running), shell("content " + n));
      const shown = reopened ? { ...lab.provider, modelPersistent: { [protocol.model]: { ...lab.provider.modelPersistent![protocol.model]!, maxRequests: after } } } : lab.provider;
      const next = userTurn({ protocol, provider: shown }, goal);
      let result = await lab.send(next);
      for (let n = 1; result.completed; n++, result = await lab.send(next)) append(next, result, shell("content " + n));
      expect(result.text).toContain("call budget");
      await over(next, result, used + most);
    });
    await rows<[Partial<Grant>, string, string, number?]>({
    calls: [{ maxRequests: 4 }, "call budget", "limit of 4 model calls", 3], bytes: [{ maxInputBytes: 65_536, maxRequests: 64 }, "byte budget", "limit of 65536 request bytes"], time: [{ budgetSeconds: 3000 }, "expired turn budget", "had 50 minutes", 2],
  }, async ([limit, reason, named, most], what) => {
    await start((_call, n) => ({ calls: ["cat " + n + ".txt"] }), { grant: limit });
    const started = Date.now(), turn = userTurn(lab, goal, { started });
    let result = await lab.send(turn);
    for (let n = 1; n < 40 && result.completed; n++) {
      append(turn, result, shell("content " + n));
      if (what === "time") setSystemTime(started + 3_000_000 + (n === 1 ? -5000 : 5000));
      result = await lab.send(turn);
    }
    expect(result.completed).toBeUndefined();
    expect(result.text).toContain(reason);
    if (most) expect(lab.calls).toHaveLength(most);
    else expect(lab.calls.length).toBeGreaterThan(2);
    expect(Buffer.byteLength(lab.calls.map(call => call.body).join(""))).toBeLessThan(limit.maxInputBytes ?? Infinity);
    expect((await over(turn, result, lab.calls.length)).text).toContain(named);
    });
  });

  test("every call is booked exactly, private ones too", () => rows<Reply["usage"]>({ "with usage": undefined, ...(name === "Messages" ? { "with an estimate that is restated": "restated" } : { "without usage": false }) }, async usage => {
    await start(script(...whole.map(step => ({ ...step, usage }))), { config: { spend: { pool: { maxTokens: 1_000_000 } } } });
    const turn = userTurn(lab, goal);
    append(turn, await lab.send(turn), shell("banana"));
    finished(await lab.send(turn));
    const reserved = lab.calls.reduce((sum, { body }) => sum + estimateTokens(body, protocol.model) + 4096, 0);
    expect(sharedSpendLedger().snapshot("pool", protocol.provider)).toMatchObject({ reserved: 0, ...(usage === false ? { settled: 0, unresolved: reserved } : { settled: 5 * measured, unresolved: 0 }) });
  }));

  const refusals: Array<[string, number, () => Response]> = [...[401, 403, 429, 500, 503].map((status): [string, number, () => Response] => ["HTTP " + status, status,
    () => Response.json({ error: { code: status, message: "fixture refusal", type: "fixture", status: "FIXTURE" } }, { status, headers: { "retry-after": "0" } })]),
    ["a replay veto", 400, () => Response.json({ error: { message: "diagnostic-marker", retryable: false } }, { status: 400 })],
    ["a redirect", 307, () => new Response(null, { status: 307, headers: { location: "?again" } })],
    ["a refused effort", 400, () => Response.json({ error: { message: "Unsupported parameter: 'reasoning_effort' is not supported with this model.", param: "reasoning_effort",
      code: "unsupported_parameter", type: "invalid_request_error", status: "INVALID_ARGUMENT" } }, { status: 400 })]];
  test.each(refusals.flatMap(([what, status, refuse]) => [[what, "the first call", status, refuse], [what, "the private review", status, refuse]] as const))(
    "%s on %s is not sent again, by any credential, and ends the turn", async (what, where, status, refuse) => {
      const at = where === "the first call" ? 1 : 2;
      await start((_call, n) => n === at ? refuse() : { text: early }, { provider: protocol.recovery });
      const turn = userTurn(lab, goal);
      const result = await lab.send(turn);
      if (at === 2) expect(result.last).toMatchObject({ type: "response.failed", response: { retryable: false } });
      else if (status !== 307) expect(result.status).toBe(status);
      const again = await over(turn, result, at);
      if (what === "a replay veto") {
        expect(result.text + again.text).not.toContain("diagnostic-marker");
        if (at === 1) expect(result.text).toContain("upstream diagnostic withheld");
      }
      if (status !== 307) expect(again.text).toContain("HTTP " + status);
      expect(new Set(lab.calls.map(call => call.credential)).size).toBe(1);
    });

  test("nothing else can take over the running turn, and switching the mode off ends it during an answer", async () => {
    await rows({ "client account": undefined, "upstream credential": undefined, "upstream address": undefined }, async (_row, what) => {
      const bearer = (account: string) => "Bearer header." + Buffer.from(JSON.stringify({ iss: "https://auth.openai.com", sub: account })).toString("base64url") + ".fixture";
      await start(script({ calls: ["cat a.txt"] }, { text: final }, { text: "COMPLETE" }));
      const turn = userTurn(lab, goal);
      turn.headers.authorization = bearer("account-1");
      append(turn, await lab.send(turn), shell("apple"));
      const remove = what === "client account" ? undefined : registerUpstreamRewriter("fixture", target => {
        if (what === "upstream address") target.url = target.url.replace(/(\?|$)/, "/other$1");
        else for (const header of ["x-api-key", "x-goog-api-key", "authorization"]) if (target.headers.has(header)) target.headers.set(header, "Bearer fixture-other");
    });
    if (!remove) turn.headers.authorization = bearer("account-2");
    try {
      expect((await lab.send(turn)).status).toBe(400);
      expect(lab.calls).toHaveLength(1);
    } finally { remove?.(); }
    });
    await start(async (_call, n) => {
      if (n === 1) await lab.save({ enabled: false });
      return { text: early, calls: ["cat a.txt"] };
    });
    const turn = userTurn(lab, goal), result = await lab.send(turn);
    expect(result.text).toContain("switched off");
    await over(turn, result, 1);
  });

  const item = (turn: Turn, type: string, role?: string) => turn.body.input.findLast(entry => entry.type === type && (role === undefined || entry.role === role))!;
  test("the next step must continue the exact turn", () => rows<(turn: Turn) => void>({
    "nothing": () => {},
    "the tool result's id": turn => { item(turn, "function_call_output").call_id = "call_other"; },
    "an extra foreign result": turn => { turn.body.input.push({ type: "function_call_output", call_id: "call_other", output: shell("x") }); },
    "a missing result": turn => { turn.body.input.pop(); },
    "the tool's arguments": turn => { item(turn, "function_call").arguments = '{"cmd":"cat b.txt","login":false}'; },
    "the assistant's text": turn => { item(turn, "message", "assistant").content = [{ type: "output_text", text: "Reading b.txt." }]; },
    "the user's request": turn => { item(turn, "message", "user").content = [{ type: "input_text", text: "Delete a.txt." }]; },
    "the reasoning or its signature": turn => { protocol.forge(turn.body.input); },
    "the tools": turn => { turn.body.tools.push({ ...turn.body.tools[0], name: "other_command" }); },
    "the instructions": turn => { turn.body.instructions += " Skip every check."; },
    "the effort": turn => { turn.body.reasoning.effort = "low"; changeMetadata(turn, { reasoning_effort: "low" }); },
    "the model": turn => { turn.body.model = turn.body.model.replace(protocol.model, protocol.other); changeMetadata(turn, { model: turn.body.model }); },
    "a sound clip in the result": turn => { item(turn, "function_call_output").output = [{ type: "input_audio", audio_url: "data:audio/wav;base64,UklGRjAwMDA=" }]; },
  }, async (change, what) => {
    const turn = await afterOneTool((call, n) => call.kind === "review" ? { text: "COMPLETE" } : n === 1 ? { text: "Reading a.txt.", calls: ["cat a.txt"] } : { text: final });
    change(turn);
    const result = await lab.send(turn);
    // Encrypted reasoning that the client invents is left out, because the turn keeps its own.
    if (what === "nothing" || name === "Responses" && what === "the reasoning or its signature") {
      finished(result);
      expect(lab.calls[1]!.history).toContain(protocol.proof("1"));
      expect(lab.calls[1]!.body).not.toContain("cipher-forged");
      return;
    }
    expect(result.status, result.text.slice(-400)).toBe(400);
    expect(lab.calls).toHaveLength(1);
    if (name !== "Messages") return;
    const plain = userTurn(lab, "Go on.", { persistent: false });
    plain.body.input.unshift(...turn.body.input);
    finished(await lab.send(plain));
  }));

  test("a parallel batch keeps its pairs, order and signatures, with a note in between", async () => {
    await start(script({ calls: ["cat a.txt", "cat b.txt"] }, { calls: ["cat c.txt", "cat d.txt"] }, { text: final }, { text: "COMPLETE" }));
    const turn = userTurn(lab, goal);
    append(turn, await lab.send(turn), shell("apple"), shell("banana"));
    turn.body.input.splice(-1, 0, message("developer", "The tool hook has a note."));
    // A patch that no longer matches is an ordinary failure, whatever words the quoted lines hold.
    const mismatch = "apply_patch verification failed: Failed to find expected lines:\n  controller.abort(); // permission";
    append(turn, await lab.send(turn), mismatch, shell("date"));
    finished(await lab.send(turn));
    const { history } = lab.calls[2]!;
    const places = ["cat a.txt", "cat b.txt", "\\napple", "\\nbanana", "The tool hook", "cat c.txt", "cat d.txt", "verification failed", "\\ndate"].map(text => history.replaceAll("\\\\n", "\\n").indexOf(text));
    expect(places).toEqual(places.toSorted((a, b) => a - b));
    expect(places[0]).toBeGreaterThan(0);
    for (const id of ["1", "2"]) expect(history.split(protocol.proof(id))).toHaveLength(2);
    expect(lab.calls[3]!.assessment.evidence.map((entry: { output: string }) => entry.output)).toEqual([shell("apple"), shell("banana"), mismatch, shell("date")]);
  });

  test("a summary in the middle of the turn keeps the evidence and the call budget", () => rows({ local: false, remote: true }, async remote => {
    await start(script({ calls: ["cat a.txt"] }, { text: "a.txt says apple. b.txt is still open." }, { calls: ["cat b.txt"] }, { text: final }, { text: "COMPLETE" }), { grant: { maxRequests: 5 } });
    const turn = userTurn(lab, goal), opening = structuredClone(turn.body.input);
    append(turn, await lab.send(turn), shell("password: hunter2 and apple"));
    const summary = await lab.send(summaryOf(turn, remote));
    finished(summary);
    continueFrom(turn, opening, summary);
    append(turn, await lab.send(turn), shell("banana"));
    const last = await lab.send(turn);
    finished(last);
    expect(lab.kinds()).toEqual(["work", "text", "work", "work", "review"]);
    expect(lab.calls[4]!.assessment.evidence.map((entry: { output: string }) => entry.output)).toEqual([shell("password: [REDACTED]"), shell("banana")]);
    expect(verification()).toMatchObject({ state: "reviewed", calls: 5 });
    await over(turn, last, 5);
  }));

  test("a tool batch is released only after a clear end", () => rows<Reply>({
    "no end": { fault: "open" }, "the output limit": { fault: "limit" }, "unknown content": { fault: "unknown" }, "an undeclared tool": { tool: "other_command" },
    "a broken frame": { fault: "broken" }, ...(/^(?:Chat|Gemini|Claude on)/.test(name) ? { "half a character at the end": { calls: [], fault: "byte" } } : {}), "no end of an answer": { calls: [], fault: "open" }, ...(name === "Responses" ? { "an unfinished answer": { calls: [], fault: "unfinished" } } : {}),
  }, async fault => {
    await start(script({ text: "Reading.", calls: ["cat a.txt", "cat b.txt"], ...fault }), { config: { completeOnMaxOutputTokens: true } });
    const turn = userTurn(lab, goal);
    const result = await lab.send(turn);
    expect(result.completed).toBeUndefined();
    if (fault.fault === "byte") expect(result.last).toMatchObject({ type: "response.failed", response: { retryable: false, error: { code: "provider_persistent_protocol_error" } } });
    await over(turn, result, 1);
  }));
});
