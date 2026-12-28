import { z } from "zod";
import { ENGINE_KINDS } from "../verifier/types";
import {
  contentSchema,
  dottedIdSchema,
  filePathSchema,
  headerListSchema,
  httpMethodSchema,
  idSchema,
  originSchema,
  replyPartSchema,
  requestPathSchema,
  statusSchema,
  textSchema,
  uniqueList,
  utcTimeSchema,
} from "./common";

export const PLATFORMS = ["linux", "macos", "windows"] as const;
export type Platform = (typeof PLATFORMS)[number];

/** Exactly as the time zone database spells it: TZ=asia/seoul and TZ=+09:00 silently mean UTC on Linux. */
const timeZoneSchema = z.string().refine((value) => {
  if (value === "UTC" || value === "GMT") return true;
  if (!/^[A-Z][A-Za-z]+(?:\/[A-Z][A-Za-z0-9_+-]+)+$/.test(value)) return false;
  try {
    const known = new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone;
    // An older name such as Asia/Calcutta can resolve to its successor.
    return known === value || known.toLowerCase() !== value.toLowerCase();
  } catch {
    return false;
  }
}, "must be a time zone name such as Asia/Seoul, in its exact spelling");

/** The headers that carry a token. auth sends the run's own token, which a case file cannot contain. */
const CREDENTIAL_HEADERS = ["authorization", "cookie", "proxy-authorization", "x-api-key", "x-goog-api-key", "x-opencodex-api-key"];
const authSchema = z.enum(["data-plane", "none"]);
const clientHeadersSchema = headerListSchema.refine(
  (headers) => headers.every(([name]) => !CREDENTIAL_HEADERS.includes(name.toLowerCase())),
  "must not contain a credential header, use auth",
);

const CREDENTIAL_PARAMETERS = ["key", "api_key", "token", "access_token"];
const clientPathSchema = requestPathSchema.refine(
  // Parsed, because a name can be percent-encoded.
  (value) => ![...new URLSearchParams(/\?.*/.exec(value)?.[0]).keys()].some((name) => CREDENTIAL_PARAMETERS.includes(name.toLowerCase())),
  "must not contain a credential, use auth",
);

const requestFields = {
  method: httpMethodSchema,
  path: clientPathSchema,
  headers: clientHeadersSchema.optional(),
  body: contentSchema.optional(),
};

/** What a step can wait for. "of" names the http, admin or ws.open step that is observed. */
const awaitStepSchema = z.discriminatedUnion("event", [
  z.strictObject({ do: z.literal("await"), event: z.literal("client.head"), of: idSchema }),
  z.strictObject({ do: z.literal("await"), event: z.literal("client.delta"), of: idSchema, text: z.string().min(1, "must not be empty") }),
  z.strictObject({ do: z.literal("await"), event: z.literal("client.event"), of: idSchema, type: textSchema }),
  z.strictObject({ do: z.literal("await"), event: z.literal("client.closed"), of: idSchema }),
  z.strictObject({ do: z.literal("await"), event: z.literal("upstream.request"), upstream: idSchema, count: z.int().min(1) }),
  z.strictObject({ do: z.literal("await"), event: z.literal("upstream.closed"), upstream: idSchema, count: z.int().min(1) }),
]);

export const caseStepSchema = z.discriminatedUnion("do", [
  z.strictObject({ do: z.literal("http"), id: idSchema, request: z.strictObject({ ...requestFields, auth: authSchema }) }),
  /** A management API request. The runner sends the run's admin token. */
  z.strictObject({ do: z.literal("admin"), id: idSchema, request: z.strictObject(requestFields) }),
  z.strictObject({ do: z.literal("ws.open"), id: idSchema, path: clientPathSchema, auth: authSchema, headers: clientHeadersSchema.optional() }),
  z.strictObject({ do: z.literal("ws.send"), of: idSchema, message: contentSchema }),
  z.strictObject({ do: z.literal("ws.close"), of: idSchema, code: z.int().min(1000).max(4999).optional() }),
  awaitStepSchema,
  z.strictObject({ do: z.literal("release"), gate: idSchema }),
  z.strictObject({ do: z.literal("abort"), of: idSchema }),
  z.strictObject({ do: z.literal("pauseRead"), of: idSchema }),
  z.strictObject({ do: z.literal("resumeRead"), of: idSchema }),
  /** Moves the controlled clock. */
  z.strictObject({ do: z.literal("advance"), ms: z.int().min(1) }),
  z.strictObject({ do: z.literal("restartEngine") }),
  z.strictObject({ do: z.literal("kill"), signal: z.enum(["SIGKILL", "SIGTERM", "SIGINT"]) }),
  z.strictObject({ do: z.literal("swapEngine"), to: z.enum(ENGINE_KINDS) }),
  /** The record holds it as the moment "snapshot:<id>". */
  z.strictObject({ do: z.literal("snapshotState"), id: idSchema }),
]);
export type CaseStep = z.infer<typeof caseStepSchema>;

const scriptedReplySchema = z.strictObject({
  match: z.strictObject({ method: httpMethodSchema, path: requestPathSchema, credential: idSchema.optional() }),
  /** How often this entry answers. A request beyond that must not find a reply. */
  times: z.int().min(1),
  reply: z.strictObject({
    status: statusSchema,
    headers: headerListSchema,
    body: z.array(replyPartSchema),
    /** What follows the last part: a complete message, FIN before the last chunk, TCP RST, or an open connection. */
    end: z.enum(["complete", "fin", "reset", "hold"]).optional(),
    headerDelayMs: z.int().min(1).max(30_000).optional(),
  }),
});

const targetSchema = z.enum(["supported", "pending", "not-applicable"]);

const caseObjectSchema = z.strictObject({
  v: z.literal(1),
  id: dottedIdSchema,
  summary: textSchema,
  origin: originSchema,
  covers: z.strictObject({ endpoint: textSchema, client: textSchema, adapter: textSchema, scenario: textSchema, phase: textSchema }),
  /** The engine's home folder. Synthetic content only. */
  home: z.strictObject({ config: contentSchema, files: z.record(filePathSchema, contentSchema) }),
  time: z.discriminatedUnion("mode", [
    z.strictObject({ mode: z.literal("real"), timeZone: timeZoneSchema }),
    z.strictObject({ mode: z.literal("controlled"), startAt: utcTimeSchema, timeZone: timeZoneSchema }),
  ]),
  /** Scripted servers by name. origin is the real address that the engine believes it is calling. */
  upstreams: z.record(
    idSchema,
    z.strictObject({
      origin: z.string().refine(
        (value) => /^https?:/.test(value) && URL.canParse(value) && new URL(value).origin === value,
        "must be an http or https origin without a path, such as https://api.anthropic.com",
      ),
      script: z.array(scriptedReplySchema),
    }),
  ),
  steps: z.array(caseStepSchema).min(1, "must not be empty"),
  expect: z.strictObject({
    /** Every upstream request, in order. Any further request is a failure. */
    dispatches: z.array(
      z.strictObject({ id: idSchema, upstream: idSchema, credential: idSchema.optional(), bodySameAs: idSchema.optional() }),
    ),
    /** By the id of the step that sent the request. status null means that no response head arrived. */
    client: z.record(
      idSchema,
      z.strictObject({
        status: statusSchema.nullable(),
        terminal: textSchema.nullable().optional(),
        terminalCount: z.int().min(0).optional(),
        text: z.string().optional(),
      }),
    ),
    /**
     * Pairs of moments, the earlier one first. A gate is "gate:<name>". A step has <id>.sent, <id>.head,
     * <id>.delta:<text>, <id>.event:<type> and <id>.closed. A dispatch has <id>.request and <id>.closed.
     */
    happensBefore: z.array(z.tuple([textSchema, textSchema])),
    state: z.array(
      z.strictObject({
        read: z.string().regex(/^file:.+$/, "must be a file in the engine's home, such as file:usage.jsonl"),
        newRows: z.int().min(0),
      }),
    ),
    after: z.strictObject({
      activeTurns: z.int().min(0),
      openUpstreamSockets: z.int().min(0),
      engineChildren: z.int().min(0),
      stopSignal: z.enum(["SIGTERM", "SIGINT", "SIGKILL"]),
    }),
  }),
  targets: z.strictObject({ ts: targetSchema, rust: targetSchema }),
  platforms: uniqueList(z.enum(PLATFORMS)).optional(),
  /** Older cases that this one replaces. */
  supersedes: uniqueList(idSchema).optional(),
});
export type ParityCase = z.infer<typeof caseObjectSchema>;

type Report = (path: (string | number)[], message: string) => void;

const STEP_MOMENT = /^(?:sent|head|closed|(?:delta|event):.+)$/s;
const DISPATCH_MOMENT = /^(?:request|closed)$/;

/** Whether the pairs contradict each other: a moment would have to come before itself. */
function hasCycle(pairs: readonly (readonly [string, string])[]): boolean {
  let open = [...pairs];
  for (;;) {
    // A pair whose first moment is never a second one cannot be part of a cycle.
    const later = new Set(open.map(([, second]) => second));
    const rest = open.filter(([first]) => later.has(first));
    if (rest.length === open.length) return open.length > 0;
    open = rest;
  }
}

/** Two home files that cannot exist together on every platform. */
function checkHomeFiles(names: readonly string[], report: Report): void {
  const taken = new Map<string, string>([["config.json", "home.config"]]);
  for (const name of names) {
    const key = name.normalize("NFC").toLowerCase();
    const other = taken.get(key) ?? [...taken].find(([path]) => path.startsWith(key + "/") || key.startsWith(path + "/"))?.[1];
    if (other !== undefined) report(["home", "files", name], "conflicts with " + other);
    taken.set(key, name);
  }
}

/** Names that point nowhere would leave a run waiting, or an expectation unchecked. */
function checkCaseNames(value: ParityCase, report: Report): void {
  checkHomeFiles(Object.keys(value.home.files), report);
  if (Object.values(value.targets).every((target) => target === "not-applicable")) report(["targets"], "must include an engine that the case applies to");
  if (value.supersedes?.includes(value.id)) report(["supersedes"], "must not name the case itself");
  const released = new Set(value.steps.flatMap((step) => (step.do === "release" ? [step.gate] : [])));
  const gates = new Set<string>();
  for (const [name, upstream] of Object.entries(value.upstreams)) {
    upstream.script.forEach((entry, index) => entry.reply.body.forEach((part, at) => {
      if (!("gate" in part)) return;
      gates.add(part.gate);
      if (!released.has(part.gate)) report(["upstreams", name, "script", index, "reply", "body", at, "gate"], "no step releases this gate");
    }));
  }
  const needUpstream = (name: string, path: (string | number)[]) => {
    if (!Object.hasOwn(value.upstreams, name)) report(path, "unknown upstream " + JSON.stringify(name));
  };
  const exchanges = new Set<string>();
  const sockets = new Set<string>();
  const ids = new Set<string>();
  value.steps.forEach((step, index) => {
    const at = (...path: (string | number)[]) => ["steps", index, ...path];
    if ("id" in step) {
      if (ids.has(step.id)) report(at("id"), "duplicate step id " + JSON.stringify(step.id));
      ids.add(step.id);
      if (step.do !== "snapshotState") exchanges.add(step.id);
      if (step.do === "ws.open") sockets.add(step.id);
    }
    if ("of" in step) {
      const socketOnly = step.do === "ws.send" || step.do === "ws.close";
      if (!(socketOnly ? sockets : exchanges).has(step.of)) {
        report(at("of"), "no earlier " + (socketOnly ? "ws.open" : "request") + " step has the id " + JSON.stringify(step.of));
      }
    }
    if ("upstream" in step) needUpstream(step.upstream, at("upstream"));
    if (step.do === "release" && !gates.has(step.gate)) report(at("gate"), "no upstream reply has the gate " + JSON.stringify(step.gate));
    if (step.do === "advance" && value.time.mode !== "controlled") report(at("do"), "needs time.mode \"controlled\"");
  });
  const dispatches = new Set<string>();
  value.expect.dispatches.forEach((dispatch, index) => {
    const at = (key: string) => ["expect", "dispatches", index, key];
    needUpstream(dispatch.upstream, at("upstream"));
    const script = Object.hasOwn(value.upstreams, dispatch.upstream) ? value.upstreams[dispatch.upstream]!.script : null;
    if (script && dispatch.credential !== undefined && script.every((entry) => entry.match.credential !== undefined && entry.match.credential !== dispatch.credential)) {
      report(at("credential"), "no reply of this upstream matches the credential " + JSON.stringify(dispatch.credential));
    }
    if (dispatch.bodySameAs !== undefined && !dispatches.has(dispatch.bodySameAs)) {
      report(at("bodySameAs"), "no earlier dispatch has the id " + JSON.stringify(dispatch.bodySameAs));
    }
    if (dispatches.has(dispatch.id)) report(at("id"), "duplicate dispatch id " + JSON.stringify(dispatch.id));
    dispatches.add(dispatch.id);
  });
  for (const id of Object.keys(value.expect.client)) {
    if (!exchanges.has(id)) report(["expect", "client", id], "no request step has this id");
  }
  value.expect.happensBefore.forEach((pair, index) => pair.forEach((moment, side) => {
    const problem = momentProblem(moment, gates, exchanges, dispatches);
    if (problem !== null) report(["expect", "happensBefore", index, side], problem);
  }));
  if (hasCycle(value.expect.happensBefore)) report(["expect", "happensBefore"], "contains a cycle");
}

function momentProblem(moment: string, gates: ReadonlySet<string>, steps: ReadonlySet<string>, dispatches: ReadonlySet<string>): string | null {
  if (moment.startsWith("gate:")) return gates.has(moment.slice(5)) ? null : "names a gate that no reply has";
  // Ids may contain dots, so the longest id that fits is the owner.
  const owner = [...steps, ...dispatches].filter((id) => moment.startsWith(id + ".")).sort((a, b) => b.length - a.length)[0];
  if (owner === undefined) return "names no gate, step or dispatch of this case";
  const what = moment.slice(owner.length + 1);
  if ((steps.has(owner) && STEP_MOMENT.test(what)) || (dispatches.has(owner) && DISPATCH_MOMENT.test(what))) return null;
  return "is not a moment that " + JSON.stringify(owner) + " has";
}

/** One scenario, stored as cases/<area>/<id>/case.json. */
export const caseSchema = caseObjectSchema.superRefine((value, ctx) => {
  checkCaseNames(value, (path, message) => ctx.addIssue({ code: "custom", path, message }));
});
