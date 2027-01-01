import { describe, expect, spyOn, test } from "bun:test";
import { cmdAccount } from "../../src/cli/account";
import { CAPABILITIES } from "../../src/cli/capabilities";
import { CLI_COMMANDS } from "../../src/cli/registry";

/**
 * `ocx help <command>` prints one usage line, and it used to omit subcommands that had shipped long
 * before. This gate compares the first operand of each synopsis with the declared capabilities. It
 * does not compare deeper words such as `account main switch`.
 */

/** Listed names with no capability of their own. Exact, so a stale row fails. */
const LISTED_WITHOUT_CAPABILITY: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  chatgpt: { launch: "declared on the bare command", restore: "declared on the bare command", status: "declared on the bare command" },
  service: { remove: "alias of uninstall", claim: "no capability declared" },
  "codex-shim": { remove: "alias of uninstall" },
  tray: { remove: "alias of uninstall" },
  connect: { status: "no capability declared", revoke: "no capability declared" },
  disconnect: { agy: "documented on disconnect antigravity" },
  route: { combo: "alias of ocx combo" },
  effort: { status: "bare command" },
  fallback: { status: "bare command" },
  integration: { claude: "alias of ocx claude", grok: "alias of ocx grok" },
  commandcode: { status: "bare command", show: "alias of status", list: "alias of status", enable: "alias of integration client",
    disable: "alias of integration client", history: "alias of integration client", journal: "alias of history" },
};

/** Commands whose capabilities stop at the root, or that forward to another command. The list is exact too. */
const LISTED_BY_ROOT_ONLY: Readonly<Record<string, readonly string[]>> = {
  advisor: ["status", "activity", "consult", "mcp", "on", "off", "consent", "set"],
  "codex-provider": ["status", "allow", "revoke"],
  catalog: ["pull"],
  mmx: ["text"],
  zcode: ["status", "enable", "disable", "history", "restore"],
  cmd: ["status", "show", "list", "enable", "disable", "history", "journal", "restore"],
  client: ["list", "status", "on", "off", "doctor", "recover", "profiles", "history", "restore", "preview", "sync"],
  "api-key": ["list", "get", "create", "set", "rename", "rotate", "remove"],
};

const OPEN = "<[(";
const CLOSE = ">])";

/** Split on `separator` outside brackets. */
function splitTop(text: string, separator: string): string[] {
  const parts = [""];
  let depth = 0;
  for (const char of text) {
    if (OPEN.includes(char)) depth++;
    else if (CLOSE.includes(char)) depth--;
    if (char === separator && depth === 0) parts.push("");
    else parts[parts.length - 1] += char;
  }
  return parts;
}

/** Subcommand names in the first operand of each `ocx <name> ...` synopsis. */
function listedSubcommands(name: string, usage: string): Set<string> {
  const names = new Set<string>();
  for (const synopsis of usage.split("\n").flatMap(line => splitTop(line, ";"))) {
    const words = splitTop(synopsis.trim(), " ");
    if (words[0] !== "ocx" || words[1] !== name || words[2] === undefined) continue;
    const operand = words[2];
    const grouped = operand.startsWith("<") || operand.startsWith("[");
    // `[--tag one|two]` lists option values.
    if (grouped && operand[1] === "-") continue;
    const choices = splitTop(grouped ? operand.slice(1, -1) : operand, "|");
    // `<subcommand>`, `<url>` and `[filters]` name an operand, not a subcommand.
    if (grouped && choices.length === 1) continue;
    for (const choice of choices) {
      const word = choice.trim().split(/\s/)[0]!;
      if (/^[a-z]/.test(word)) names.add(word);
    }
  }
  return names;
}

function usageProblems(name: string, usage: string, declared: ReadonlySet<string>, exceptions: Readonly<Record<string, string>> = {}): string[] {
  const listed = listedSubcommands(name, usage);
  return [
    ...[...declared].filter(sub => !listed.has(sub)).map(sub => `${name}: usage omits ${sub}`),
    ...[...listed].filter(sub => !declared.has(sub) && !Object.hasOwn(exceptions, sub)).map(sub => `${name}: usage lists ${sub}, which has no capability`),
    ...Object.keys(exceptions).filter(sub => !listed.has(sub) || declared.has(sub)).map(sub => `${name}: stale exception ${sub}`),
  ];
}

const declared = new Map<string, Set<string>>();
for (const { command: [root, sub] } of CAPABILITIES) {
  if (root !== undefined && sub !== undefined) declared.set(root, (declared.get(root) ?? new Set()).add(sub));
}

async function accountHelp(): Promise<string> {
  const lines: string[] = [];
  const error = spyOn(console, "error").mockImplementation(value => { lines.push(String(value)); });
  const log = spyOn(console, "log").mockImplementation(value => { lines.push(String(value)); });
  try { await cmdAccount(["not-a-subcommand"], {}); } finally { error.mockRestore(); log.mockRestore(); }
  return lines.join("\n");
}

const accountHelpProblems = (help: string): string[] => [...declared.get("account")!]
  .filter(sub => !new RegExp(`^  ocx account ${sub}(?: |$)`, "m").test(help));

describe("one-line usage lists the declared subcommands", () => {
  test("every command with declared subcommands is registered and complete", () => {
    const problems: string[] = [];
    for (const [name, subs] of declared) {
      const entry = CLI_COMMANDS.find(command => command.name === name);
      if (!entry) problems.push(`${name}: no registry entry`);
      else problems.push(...usageProblems(name, entry.usage, subs, LISTED_WITHOUT_CAPABILITY[name]));
    }
    expect(problems).toEqual([]);
    expect(Object.keys(LISTED_WITHOUT_CAPABILITY).filter(name => !declared.has(name))).toEqual([]);
  });

  test("a command without declared subcommands lists exactly the recorded names", () => {
    const listed = CLI_COMMANDS.filter(command => !command.hidden && !declared.has(command.name))
      .map(command => [command.name, [...listedSubcommands(command.name, command.usage)]] as const)
      .filter(([, names]) => names.length > 0);
    expect(Object.fromEntries(listed)).toEqual(LISTED_BY_ROOT_ONLY);
  });

  test("ocx account help has a line for every declared subcommand and the exact agy synopsis", async () => {
    const help = await accountHelp();
    expect(accountHelpProblems(help)).toEqual([]);
    const agy = CAPABILITIES.find(row => row.command.join(" ") === "account agy")!;
    expect(help).toContain(`\n  ${agy.usage}\n`);
    expect(accountHelpProblems(help.replace(/^  ocx account reauth .*$/m, ""))).toEqual(["reauth"]);
  });
});

describe("the usage check fails for the reason it names", () => {
  const subs = new Set(["one", "two"]);
  test.each([
    ["group", "ocx demo <one|two> ..."],
    ["optional group", "ocx demo [one|two] [--json]"],
    ["nested choices", "ocx demo <one <a|b>|two [--x <c|d>]>"],
    ["separate synopses", "ocx demo <url> [--flag]; ocx demo one <id>; ocx demo <two|one>"],
    ["separate lines", "ocx demo <one|two>\n  ocx demo one --file FILE"],
  ])("accepts %s", (_name, usage) => expect(usageProblems("demo", usage, subs)).toEqual([]));

  test.each<[string, string, Record<string, string>, string[]]>([
    ["missing name", "ocx demo <one> ...; ocx demo one", {}, ["demo: usage omits two"]],
    ["name only in a flag", "ocx demo one [--mode <two|x>]", {}, ["demo: usage omits two"]],
    ["option values", "ocx demo [--tag one|two]", {}, ["demo: usage omits one", "demo: usage omits two"]],
    ["undeclared name", "ocx demo <one|two|three>", {}, ["demo: usage lists three, which has no capability"]],
    ["placeholder", "ocx demo <subcommand>", {}, ["demo: usage omits one", "demo: usage omits two"]],
    ["stale exception", "ocx demo <one|two>", { three: "gone" }, ["demo: stale exception three"]],
    ["exception that gained a capability", "ocx demo <one|two>", { two: "alias" }, ["demo: stale exception two"]],
  ])("rejects %s", (_name, usage, exceptions, problems) => {
    expect(usageProblems("demo", usage, subs, exceptions)).toEqual(problems);
  });

  test("another command's synopsis does not count", () => {
    expect(usageProblems("demo", "ocx demos <one|two>", subs)).toHaveLength(2);
  });
});
