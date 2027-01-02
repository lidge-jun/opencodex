/** Compares only results the client reports. The proxy never runs a command or reads a client file. */
import { createHash } from "node:crypto";
import type { AdapterEvent } from "../../types";
import { isInitialProjectContext } from "./provider-persistent-context";
import { historyHash } from "./provider-persistent-history";

type Row = Record<string, unknown>;
const row = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const MAX_CHECKS = 16;
const header = "OCX-CHECKS ";
const fileName = /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,79}(?:\.[a-zA-Z0-9_-]{1,24}){1,3}$/;
const numberNames = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const numberNamesZh = "零一二三四五六七八九十";
type Check = { commands: string[]; file?: string; hops: number; expected?: string };

function readCheck(file: string, hops: number, expected?: string): Check {
  return { commands: [historyHash("/bin/cat ./" + file), historyHash("/bin/cat " + file)],
    file: historyHash(file), hops, expected };
}

// JSON.parse keeps the last of two conflicting keys, so count them in the source.
export function uniqueJson(raw: string): unknown {
  let remaining = 0;
  for (const token of raw.matchAll(/"(?:[^"\\]|\\.)*"|:/g)) {
    if (token[0] === ":") remaining++;
  }
  const result: unknown = JSON.parse(raw, (_key, value) => {
    if (row(value)) remaining -= Object.keys(value).length;
    return value;
  });
  if (remaining !== 0) throw new Error("Ambiguous check");
  return result;
}

function declaredChecks(value: unknown): Check[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > MAX_CHECKS) return;
  const checks: Check[] = [];
  for (const check of value) {
    if (!row(check) || check.sha256 !== undefined
      && (typeof check.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(check.sha256))) return;
    const expected = check.sha256 === undefined ? undefined : historyHash(check.sha256);
    if (typeof check.read === "string" && fileName.test(check.read)) {
      if (Object.keys(check).some(k => k !== "read" && k !== "follow" && k !== "sha256")) return;
      const hops = check.follow === undefined ? 0 : check.follow;
      if (typeof hops !== "number" || !Number.isSafeInteger(hops) || hops < 0) return;
      checks.push(readCheck(check.read, hops, expected));
    } else {
      if (typeof check.cmd !== "string" || !check.cmd.trim() || check.cmd.length > 1024 || /[\r\n\0]/.test(check.cmd)
        || Object.keys(check).some(k => k !== "cmd" && k !== "sha256")) return;
      checks.push({ commands: [historyHash(check.cmd)], hops: 0, expected });
    }
  }
  const commands = checks.flatMap(check => check.commands);
  if (new Set(commands).size !== commands.length
    || checks.reduce((total, check) => total + check.hops + 1, 0) > MAX_CHECKS) return;
  return checks;
}

function conditional(text: string): boolean {
  return /[?？]|\b(?:if|unless|before|until|not|never|don['’]t|do not|wait|ask|skip|except|only|permission|approval|approve|confirm|instead|but|without|pause|cancel|first check with|verify with me)\b|[勿禁莫别否]|不要|除非|等待|授权|确认|同意|批准|如果|询问|问我|暂停|取消/iu.test(text);
}

function reportOnly(text: string): boolean {
  return /^(?:report|return|check|verify|compare|summarize|describe|print) (?:the )?(?:final )?(?:them|both|files?|marker|values?|contents?|results?|findings|differences|outcome|status|mismatch|verified)(?: or (?:verified|mismatch|success|failure))?(?:,? then stop)?$/i.test(text)
    || /^(?:核对|检查|汇报|报告|返回|核验)(?:最终)?(?:结果|状态|内容|差异|标记)$/.test(text);
}

function readTask(text: string): Check[] | undefined {
  if (text.length > 1024 || /[\r\n!！]/.test(text) || conditional(text)) return;
  const statements = text.replace(/^请/, "").replace(/, then (compare|report|summarize) /i, ". $1 ").split(/(?:\.(?:\s+|$)|[。])/).filter(Boolean);
  const first = statements.shift();
  if (!first || !statements.every(reportOnly)) return;
  const chain = /^(?:start (?:at|with)|begin (?:at|with)|read|open) (\S+?)(?:,? (?:and |then )?|, and )follow (?:the )?(\w{1,7}) (?:local )?(?:file )?(?:pointers?|links?|references?|hops?)$/i.exec(first)
    ?? /^从\s*(\S+?)\s*(?:开始|出发)[，, ]*(?:沿着|跟随|依次读取|沿)\s*(\d{1,2}|[一二三四五六七八九十])\s*(?:个|条|次)?(?:本地)?(?:文件)?(?:指针|链接|引用)$/.exec(first);
  if (chain) {
    const raw = chain[2]!.toLowerCase();
    const count = /^\d{1,2}$/.test(raw) ? Number(raw) : numberNames.includes(raw) ? numberNames.indexOf(raw) : numberNamesZh.indexOf(raw);
    if (count < 1) return;
    return declaredChecks([{ read: chain[1], follow: count }]);
  }
  const list = /^(?:read|inspect|check) (.+)$/i.exec(first) ?? /^(?:依次)?读取\s*(.+)$/.exec(first);
  if (!list) return;
  const files = list[1]!.split(/,\s*(?:and )?| and |[、，和]/i);
  return declaredChecks(files.map(name => ({ read: name.trim() })));
}

function commandTask(text: string): Check[] | undefined {
  if (text.length > 4096 || /[\r\n]/.test(text)) return;
  const start = /^(?:run |verify with |test with |(?:请)?(?:依次)?运行\s*)/i.exec(text);
  if (!start) return;
  const parts = text.slice(start[0].length).replace(/[.。]$/, "").split("`");
  if (parts.length < 3 || parts.length > 2 * MAX_CHECKS + 1 || parts.length % 2 === 0
    || parts[0] || parts.at(-1)) return;
  const checks: { cmd: string }[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    if (i > 1 && !/^(?:,? (?:and |then |and then )?(?:run )?|[和、，]\s*(?:再运行|然后运行)?\s*)$/iu.test(parts[i - 1]!)) return;
    const cmd = parts[i]!;
    if (!/^[\w./-]+(?: [\w./:=@+-]+)*$/.test(cmd)) return;
    checks.push({ cmd });
  }
  return declaredChecks(checks);
}

function implementationTask(text: string): Check[] | undefined {
  if (text.length > 4096 || conditional(text) || /\b(?:sample|example|discuss|explain|quote|consider|maybe|after|once|hold|pending|consent|authorize)\b|例子|示例|比如|等待|征得|之后/iu.test(text)) return;
  const parts = text.split(/(?:\.\s+|。[\t ]*|\r?\n)/);
  if (parts.at(-1) === "") parts.pop();
  const [work, verify] = parts;
  if (parts.length !== 2 || !work || !verify) return;
  if (/^(?:please )?(?:fix|implement|update|build|repair|refactor|inspect|check|add|test|analyze|reproduce|diagnose|resolve) [\p{L}\d ./_-]{1,384}$/iu.test(work)
    && /^(?:verify|test) with /i.test(verify)) return commandTask(verify);
  if (/^(?:请)?(?:修复|实现|更新|重构|检查|添加|分析|复现|排查|解决|修改)[\p{L}\d ./_-]{1,384}$/u.test(work)
    && /^运行.+验证$/u.test(verify)) return commandTask(verify.slice(0, -2).trim());
}

export function rootTaskText(input: unknown[], clock: number, turnId?: unknown): string | undefined {
  if (clock < 0) return;
  const tail = input.slice(clock + 1);
  const context = tail[0];
  const project = row(context) && isInitialProjectContext(context, turnId);
  if (project) tail.shift();
  const user = tail.shift();
  if (!row(user) || user.role !== "user" || (user.type !== undefined && user.type !== "message")
    || !Array.isArray(user.content) || user.content.length !== 1 || !row(user.content[0])
    || user.content[0].type !== "input_text" || typeof user.content[0].text !== "string"
    || tail.some(m => !row(m) || m.role !== "developer" || !Array.isArray(m.content)
      || m.content.length !== 1 || m.content.some(p => !row(p) || p.type !== "input_text" || typeof p.text !== "string"
        || !/^<current_time_reminder>It is \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\.<\/current_time_reminder>$/.test(p.text)))) return;
  const meta = user.internal_chat_message_metadata_passthrough;
  if (project && (context.internal_chat_message_metadata_passthrough === undefined) !== (meta === undefined)) return;
  if (meta !== undefined && (!row(meta) || !turnId || meta.turn_id !== turnId || !Array.isArray(meta.content_item_kinds)
    || meta.content_item_kinds.length !== 1 || meta.content_item_kinds[0] !== "user.text")) return;
  return user.content[0].text.trim() || undefined;
}

export function rootChecks(input: unknown[], clock: number, turnId?: unknown): PersistentChecks | "invalid" | undefined {
  const text = rootTaskText(input, clock, turnId);
  if (!text) return;
  if (text === header.trim()) return "invalid";
  if (text.startsWith(header)) {
    if (text.length > 16_384) return "invalid";
    try {
      const spec = uniqueJson(text.slice(header.length));
      const task = row(spec);
      if (task && (typeof spec.task !== "string" || !spec.task.trim() || spec.task.length > 8192 || conditional(spec.task)
        || Object.keys(spec).some(k => k !== "task" && k !== "checks"))) return "invalid";
      const checks = declaredChecks(task ? spec.checks : spec);
      return checks ? new PersistentChecks(checks, task ? "task" : "checks", true) : "invalid";
    } catch { return "invalid"; }
  }
  const shorthand = readTask(text) ?? commandTask(text);
  if (shorthand) return new PersistentChecks(shorthand, "inferred");
  const finalChecks = implementationTask(text);
  return finalChecks && new PersistentChecks(finalChecks, "task");
}

// These signals can veto a send. They never prove completion or grant another attempt.
export function requestsPause(text: string): boolean {
  if (/\b(?:go[ -]ahead|no (?:further )?progress|stuck|give up|need help)\b|没有进展|无进展|卡住|请给出|请指示|请告知/iu.test(text)) return true;
  text = text.replace(/\b(?:(?:0|zero|no) (?:failures?|errors?|failed)|without errors?)\b/giu, "");
  if (/\b(?:let me know|decision|your (?:go[ -]ahead|choice|direction|reply|answer|feedback|review)|whether to (?:continue|proceed)|advise|please (?:provide|choose|decide|respond))\b|是否继续|决定|请示|请回复|征求|需要选择/iu.test(text)) return true;
  return /[?？]|\b(?:abort(?:ed)?|stop(?:ped)?|halt(?:ed)?|paus(?:e|ed|ing)|await(?:ing)?|waiting|permission|approv\w*|consent|confirm(?:ation)?|authori[sz](?:e|ation)|declin\w*|refus\w*|block(?:ed|er)?|need (?:your|input)|cannot|can['’]t|unable|denied|error|fail(?:ed|ure)?|cancel\w*|quota|budget|deadline|mismatch|permiso|autorización|aprobación|consentimiento|autorisation|genehmigung)\b|需要(?:你|您|用户)|请(?:你|先|提供|选择|授权)|审批|批准|确认|许可|权限|授权|同意|等待|中止|阻塞|受阻|暂停|停止|拒绝|无法|不能|取消|失败|错误|不匹配|許可|承認|승인/iu.test(text);
}

function matches(check: Check, input: unknown): boolean {
  return row(input) && input.login === false && typeof input.cmd === "string" && input.cmd.length <= 1024
    && Object.keys(input).length === 2 && check.commands.includes(historyHash(input.cmd));
}

function successfulOutput(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 64_000 || value.includes("\uFFFD")) return;
  const match = /^(?:Chunk ID: [a-f0-9]{1,32}\n)?Wall time: \d{1,9}\.\d{4} seconds\nProcess exited with code 0\n(?:Original token count: \d{1,9}\n)?Output:\n/.exec(value);
  if (!match) return;
  const output = value.slice(match[0].length);
  if (/tokens truncated|lines truncated|output truncated|\0/iu.test(output)) return;
  return output;
}

export class PersistentChecks {
  private readonly visited = new Set<string>();
  private readonly done = new Set<string>();
  private restricted: boolean;
  private failed?: string;
  private progress = true;
  private resumed = false;
  private inactive = false;
  readonly total: number;
  constructor(private readonly checks: Check[], private readonly mode: "inferred" | "checks" | "task", readonly declared = false) {
    this.total = this.remaining;
    this.restricted = mode === "checks";
  }

  get failure() { return this.failed; }
  get status() { return this.inactive ? "inactive" : this.failed ? "failed" : this.checks.length ? "pending" : "satisfied"; }
  get remaining() { return this.checks.reduce((n, c) => n + c.hops + 1, 0); }
  get fresh() { return this.progress && this.status === "pending"; }

  claim() {
    this.resumed = true;
    this.progress = false;
    this.restricted = true;
  }

  observe(body: Row, offset: number, wireName: (name: string) => string) {
    if (this.status !== "pending") return;
    const messages = body.messages;
    const assistant = Array.isArray(messages) ? messages[offset] : undefined;
    const next = Array.isArray(messages) ? messages[offset + 1] : undefined;
    const calls = Array.isArray(assistant?.content) ? assistant.content.filter((p: Row) => p.type === "tool_use") : [];
    const results = Array.isArray(next?.content) ? next.content.filter((p: Row) => p.type === "tool_result") : [];
    this.progress = false;
    const check = this.checks[0]!;
    const exec = wireName("exec_command");
    if (this.mode === "task" && !this.restricted && !calls.some((c: Row) => this.recognizes(c.input))) {
      const poll = wireName("write_stdin");
      this.progress = !!calls.length && calls.length === results.length
        && calls.every((c: Row) => c.name === exec || c.name === poll)
        && results.every((r: Row) => !r.is_error && successfulOutput(r.content) !== undefined);
      return;
    }
    const paired = calls.length === 1 && results.length === 1 && calls[0].name === exec
      && calls[0].id === results[0].tool_use_id && !results[0].is_error;
    if (!this.restricted && this.mode === "inferred" && (!paired || !matches(check, calls[0].input))) {
      this.inactive = true;
      return;
    }
    if (!paired) {
      if (this.restricted || calls.some((call: Row) => this.recognizes(call.input))) this.failed = "unverifiable check result";
      return;
    }
    const output = successfulOutput(results[0].content);
    if (output === undefined) {
      this.failed = "check did not produce a complete successful result";
      return;
    }
    if (!matches(check, calls[0].input)) {
      this.failed = "unexpected verification command";
      return;
    }
    this.restricted = true;
    if (check.file) this.visited.add(check.file);
    for (const hash of check.commands) this.done.add(hash);
    if (check.hops > 0) {
      const file = output.endsWith("\n") ? output.slice(0, -1) : output;
      if (!fileName.test(file) || this.visited.has(historyHash(file))) {
        this.failed = "invalid or repeated file reference";
        return;
      }
      const pending = readCheck(file, check.hops - 1, check.expected);
      if (pending.commands.some(hash => this.done.has(hash) || this.checks.some(c => c.commands.includes(hash)))) {
        this.failed = "duplicate verification command";
        return;
      }
      this.checks[0] = pending;
    } else {
      if (check.file && !check.expected && !output.trim()) {
        this.failed = "empty verification file";
        return;
      }
      if (check.expected && check.expected !== historyHash(createHash("sha256").update(output).digest("hex"))) {
        this.failed = "verification output digest mismatch";
        return;
      }
      this.checks.shift();
    }
    this.progress = true;
  }

  private recognizes(input: unknown): boolean {
    if (!row(input) || typeof input.cmd !== "string" || input.cmd.length > 1024) return false;
    const hash = historyHash(input.cmd);
    return this.checks.some(check => check.commands.includes(hash));
  }

  toolFailure(events: readonly AdapterEvent[], visibleText: boolean): string | undefined {
    if (this.inactive || (this.mode === "inferred" && !this.restricted)) return;
    if (visibleText && this.resumed) return "a verification tool cannot accompany an answer";
    if (this.failed) return this.failed;
    const next = this.checks[0];
    if (!next) return "all checks already satisfied";
    const invalid = "tool outside the pending verification step";
    let args = "";
    let name: string | undefined;
    let count = 0;
    for (const event of events) {
      if (event.type === "tool_call_start") {
        if (name || ++count > 1) return this.restricted ? invalid : undefined;
        name = event.name;
      } else if (event.type === "tool_call_delta") {
        if (args.length + event.arguments.length > 8192) return this.restricted ? invalid : undefined;
        args += event.arguments;
      } else if (event.type === "tool_call_end" && event.incomplete) return invalid;
    }
    if (count !== 1 || name !== "exec_command") return this.restricted ? invalid : undefined;
    try {
      const input = uniqueJson(args);
      if (matches(next, input)) return;
      if (this.restricted || this.recognizes(input)) return invalid;
    } catch { return invalid; }
  }
}
