import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoPath } from "../helpers/repo-root";
import { codeBlockLocale } from "../../docs-site/src/data/code-block-locale";
import { LINK_READINESS_REASONS } from "../../src/client/link-readiness";

const root = repoPath("docs-site/src/content/docs");
const source = (path: string): string => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

test("Google adapter reference documents 429 retry evidence", () => {
  const google = source(join(root, "reference/adapters.md")).split("## `google`\n")[1]?.split("\n## ")[0];
  expect(google).toMatch(/`429`[^.]*`Retry-After`/);
});

const config = source(repoPath("docs-site/astro.config.mjs"));
// Use the configured locale directories rather than freezing today's page count.
const localeFolders = new Set([...config.matchAll(/^\s*["']?([a-z]{2}(?:-[a-z]{2})?)["']?:\s*\{\s*label:/gm)]
  .map(match => match[1]!));

type MarkdownRange = { start: number; end: number };

function matchingInlineCodeEnd(markdown: string, at: number, length: number): number | undefined {
  let slash = at;
  while (slash > 0 && markdown[slash - 1] === "\\") slash--;
  if ((at - slash) % 2 === 1) return undefined;
  const closing = new RegExp("(?<!`)`{" + length + "}(?!`)", "g");
  closing.lastIndex = at + length;
  const match = closing.exec(markdown);
  if (!match) return undefined;
  // Code spans can wrap within a paragraph. They cannot cross a blank line or a fenced block.
  const crossedBlock = /\n[ \t]*(?:\n|(?:`{3,}|~{3,})[^\n]*\n)/;
  if (crossedBlock.test(markdown.slice(at + length, match.index + length + 1))) return undefined;
  return match.index + length;
}

/** Locate fenced examples and HTML comments without treating code spans as comments. */
function markdownRanges(markdown: string) {
  const lines = [...markdown.matchAll(/[^\n]*(?:\n|$)/g)].filter(line => line[0].length);
  const fences: (MarkdownRange & { content: string })[] = [];
  const comments: MarkdownRange[] = [];
  let commentStart: number | undefined;
  let inlineEnd = 0;
  const unquote = (line: string): string => line.replace(/^(?:[ \t]*>[ \t]?)+/, "");
  const quoteDepth = (line: string): number => (line.match(/^(?:[ \t]*>[ \t]?)+/)?.[0].match(/>/g) ?? []).length;
  for (let i = 0; i < lines.length; i++) {
    const { 0: line, index: start = 0 } = lines[i]!;
    const opening = commentStart === undefined ? /^[ \t]*(`{3,}|~{3,})([^\n]*)\n?$/.exec(unquote(line)) : null;
    if (!opening || (opening[1]![0] === "`" && opening[2]!.includes("`"))) {
      for (const marker of line.matchAll(/`+|<!--|-->/g)) {
        const at = start + marker.index;
        if (at < inlineEnd) continue;
        if (marker[0][0] === "`") {
          if (commentStart === undefined) inlineEnd = matchingInlineCodeEnd(markdown, at, marker[0].length) ?? at;
        } else if (marker[0] === "<!--") commentStart ??= at;
        else if (commentStart !== undefined) {
          comments.push({ start: commentStart, end: at + marker[0].length });
          commentStart = undefined;
        }
      }
      continue;
    }
    const depth = quoteDepth(line);
    const contentStart = start + line.length;
    let closing = i + 1;
    for (; closing < lines.length; closing++) {
      const closeLine = lines[closing]![0];
      if (quoteDepth(closeLine) !== depth) continue;
      const fence = /^[ \t]*(`+|~+)[ \t]*\n?$/.exec(unquote(closeLine))?.[1];
      if (fence?.[0] === opening[1]![0] && fence.length >= opening[1]!.length) break;
    }
    const contentEnd = lines[closing]?.index ?? markdown.length;
    const end = closing < lines.length ? contentEnd + lines[closing]![0].length : markdown.length;
    fences.push({ start, end, content: markdown.slice(contentStart, contentEnd) });
    i = closing;
  }
  if (commentStart !== undefined) comments.push({ start: commentStart, end: markdown.length });
  return { fences, comments };
}

/** Extract fenced example bodies for command and config verification. */
function codeBlocks(markdown: string): string[] {
  return markdownRanges(markdown).fences.map(block => block.content);
}

/** Remove fenced code and optionally hide HTML comments for visible-prose checks. */
function withoutFencedCode(markdown: string, hideComments = false): string {
  const { fences, comments } = markdownRanges(markdown);
  const omit = hideComments ? [...fences, ...comments].sort((a, b) => a.start - b.start) : fences;
  let prose = "", previous = 0;
  for (const range of omit) {
    prose += markdown.slice(previous, range.start) + "\n";
    previous = range.end;
  }
  return prose + markdown.slice(previous);
}

/** Read prose code spans, respecting escaped openers, matching backtick runs and wrapped lines. */
function inlineCode(markdown: string): Set<string> {
  const prose = withoutFencedCode(markdown);
  const values = new Set<string>();
  let end = 0;
  for (const run of prose.matchAll(/`+/g)) {
    const at = run.index;
    if (at < end) continue;
    const length = run[0].length;
    const closingEnd = matchingInlineCodeEnd(prose, at, length);
    if (closingEnd === undefined) continue;
    // Backslashes are literal inside code spans; wrapped whitespace is normalized.
    values.add(prose.slice(at + length, closingEnd - length).replace(/\s*\n\s*/g, " ").trim());
    end = closingEnd;
  }
  return values;
}

describe("documentation contracts", () => {
  test("lists every Remote Link readiness reason next to the Child status instructions", () => {
    const path = join(root, "guides/remote-link.md");
    const status = source(path).split('<a id="several-routes-to-one-child"></a>', 1)[0]!;
    const paragraph = status.split(/\n\s*\n/)
      .find(part => part.includes("`GET /readyz`") && part.includes("`Retry-After: 1`"));
    expect(paragraph, path).toBeDefined();
    const listed = inlineCode(paragraph ?? "");
    expect(LINK_READINESS_REASONS.filter(reason => !listed.has(reason)), path).toEqual([]);
  });

  test("the A6API credit quota section is visibly present in the English API-key catalog", () => {
    const english = source(join(root, "guides/api-key-catalog.md"));
    const visibleLines = withoutFencedCode(english, true).split("\n");
    expect(visibleLines).toContain("## A6API credit quota");
    expect(withoutFencedCode("<!--\n## A6API credit quota\n-->\n", true).split("\n")).not.toContain("## A6API credit quota");
    expect(withoutFencedCode("~~~md\n## A6API credit quota\n~~~\n", true).split("\n")).not.toContain("## A6API credit quota");
  });

  test("qualifies hosted-search re-asks and send-budget accounting in provider reference", () => {
    const row = source(join(root, "reference/configuration/providers.md"))
      .split("\n")
      .find(line => line.startsWith("| `terminalContinuationGuard?` |"));
    expect(row).toMatch(/only when tools are available on that iteration/);
    expect(row).toMatch(/without another send/);
    expect(row).toMatch(/charged against the request send budget and configured spend ceilings/);
    expect(row).toMatch(/refuses it before dispatch/);
  });

  test.each([
    ["en", /routing policy aliases.*combo aliases/],
    ["fr", /alias de politique de routage.*alias de combos/],
    ["ja", /ルーティングポリシーのエイリアス.*コンボのエイリアス/],
    ["ko", /라우팅 정책 별칭.*콤보 별칭/],
    ["ru", /псевдонимы политик маршрутизации.*псевдонимы комбо/],
    ["tr", /yönlendirme politikası takma adları.*kombo takma adları/],
    ["zh-cn", /路由策略别名.*组合别名/],
    ["zh-tw", /路由政策別名.*組合別名/],
  ] as const)("Claude guide %s documents router aliases before provider fallback", (locale, aliases) => {
    const path = join(root, locale === "en" ? "" : locale, "guides/claude-code.md");
    if (!existsSync(path)) return;
    const guide = source(path);
    const paragraph = guide.split(/\n\s*\n/).find(text =>
      text.includes("`ocx claude config set --native-passthrough off`") && text.includes("`defaultModel`"));
    expect(paragraph).toBeDefined();
    expect(paragraph!.split("`defaultModel`")[0]!.replace(/\s+/g, " ")).toMatch(aliases);
  });

  test("the canonical Claude passthrough guide distinguishes ingress aliases from router aliases", () => {
    const guide = source(join(root, "guides/claude-code.md"));
    const passthrough = guide.slice(guide.indexOf("`ocx claude config set --native-passthrough off`"),
      guide.indexOf("**Rate limits on passthrough.**")).replace(/\s+/g, " ");
    expect(passthrough).toMatch(/Claude picker and Desktop ingress aliases resolve before `modelMap`/);
    expect(passthrough).toMatch(/a `modelMap` entry keyed by a raw model ID.+(?:either|both) /i);
    expect(passthrough).toMatch(/router.+provider-model alias/);
  });

  test("guides/kiro-request-credits.md describes the USD estimate and credit calculation shown per Combo attempt", () => {
    expect(source(join(root, "guides/kiro-request-credits.md"))).toContain(
      "The Combo attempt table shows the USD estimate for each attempt and the calculation for each credit-priced attempt.",
    );
  });

  test("code-block controls use the content locale on Windows and POSIX", () => {
    expect(codeBlockLocale({ path: "C:\\Work\\Docs Site\\src\\content\\docs\\es\\guides\\pi.md" })).toBe("es");
    expect(codeBlockLocale({ url: new URL("file:///C:/Work/Docs%20Site/src/content/docs/es/guides/pi.md") })).toBe("es");
    expect(codeBlockLocale({ path: "/workspace/docs-site/src/content/docs/zh-cn/guides/pi.md" })).toBe("zh-CN");
    expect(codeBlockLocale({ url: new URL("https://opencodex.me/es/guides/pi/") })).toBe("es");
    expect(codeBlockLocale({ path: "/workspace/docs-site/src/content/docs/guides/pi.md" })).toBe("en");
    expect(codeBlockLocale({})).toBe("en");
    expect(config).toContain("getBlockLocale");
  });

  test("compares list-indented command fences and excludes them from inline prose", () => {
    for (const [indent, fence] of [["", "```"], ["  ", "```"], ["   ", "~~~"], ["\t", "````"]]) {
      const canonical = ["1. Run `droid exec`:", "", `${indent}${fence}bash`,
        `${indent}droid exec --model glm-5.2 'Reply with DROID_OK only.'`,
        `${indent}printf '\`fenced-code-only\`'`, `${indent}${fence}`, ""].join("\n");
      expect(codeBlocks(canonical)).toHaveLength(1);
      expect(codeBlocks(canonical.replace("glm-5.2", "wrong-model"))).not.toEqual(codeBlocks(canonical));
      expect([...inlineCode(canonical)]).toEqual(["droid exec"]);
    }
  });

  test("longer closing fences cannot hide changed commands or leak code into prose", () => {
    for (const indent of ["", "  ", "   ", "\t"]) {
      for (const marker of ["`", "~"]) {
        const markdown = ["Run `ocx export`:", "", `${indent}${marker.repeat(3)}bash`,
          `${indent}ocx export --client pi`, `${indent}echo '\`code-only\`'`,
          `${indent}${marker.repeat(4)}`, "", "Then use `models.json`."].join("\n");
        expect(codeBlocks(markdown)).toHaveLength(1);
        expect(codeBlocks(markdown.replace("--client pi", "--client wrong"))).not.toEqual(codeBlocks(markdown));
        expect([...inlineCode(markdown)]).toEqual(["ocx export", "models.json"]);
        expect(withoutFencedCode(markdown)).not.toContain("code-only");
      }
    }
  });

  test("shorter or mixed fences stay inside the block and an unclosed block reaches EOF", () => {
    for (const marker of ["`", "~"]) {
      const other = marker === "`" ? "~" : "`";
      const body = ["ocx start", marker.repeat(3), other.repeat(5), "echo '`code-only`'", ""].join("\n");
      const opening = marker.repeat(4) + "bash\n";
      expect(codeBlocks(opening + body + marker.repeat(4) + "\n")).toEqual([body]);
      expect(codeBlocks(opening + body)).toEqual([body]);
      expect([...inlineCode(opening + body)]).toEqual([]);
    }
    expect(codeBlocks("```not `an opening`\nordinary prose\n")).toEqual([]);
  });

  test("checks commands inside quoted examples and removes them from prose", () => {
    const markdown = ["Read `config.json`:", "", "> ```bash", "> ocx start", "> echo '`quoted-code`'", "> ````", ""].join("\n");
    expect(codeBlocks(markdown)).toEqual(["> ocx start\n> echo '`quoted-code`'\n"]);
    expect(codeBlocks(markdown.replace("ocx start", "ocx wrong"))).not.toEqual(codeBlocks(markdown));
    expect([...inlineCode(markdown)]).toEqual(["config.json"]);
  });

  test("closing fences must match the opening quote context", () => {
    for (const quote of ["", "> ", "> > "]) {
      for (const marker of ["`", "~"]) {
        const fence = marker.repeat(3);
        const body = [`${quote}> ${fence}`, `${quote}ocx start`, `${quote}echo '\`code-only\`'`, ""].join("\n");
        const markdown = [`Read \`config.json\`:`, "", `${quote}${fence}text`, body + `${quote}${fence}`,
          "", "Then use `models.json`."].join("\n");
        expect(codeBlocks(markdown)).toEqual([body]);
        expect(codeBlocks(markdown.replace("ocx start", "ocx wrong"))).not.toEqual(codeBlocks(markdown));
        expect([...inlineCode(markdown)]).toEqual(["config.json", "models.json"]);
        expect(withoutFencedCode(markdown)).not.toContain("code-only");
      }
    }
  });

  test("foreground proxy recipes separate subsequent terminal commands in every locale", () => {
    let checked = 0;
    for (const [guide, start, next] of [
      ["guides/remote-workspace.md", "OCX_REMOTE_WORKSPACE_ENABLED=1 ocx start", "ocx gui"],
      ["guides/web-dashboard.md", "ocx start\n", "bun run dev:gui"],
      ["guides/minimax.md", "ocx start\n", "ocx integration client enable --client mcode\nocx mcode"],
    ] as const) {
      for (const locale of ["", ...localeFolders]) {
        const path = join(root, locale, guide);
        if (!existsSync(path)) continue;
        const blocks = codeBlocks(source(path));
        const foreground = blocks.find(block => block.includes(start));
        expect(foreground, path).toBeDefined();
        expect(foreground, `${path} foreground start blocks later shell commands`).not.toContain(next);
        expect(blocks, `${path} next command runs in a separate terminal block`).toContain(next + "\n");
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(1);
  });

  test("quickstart presents foreground start commands as separate alternatives in every locale", () => {
    for (const locale of ["", ...localeFolders]) {
      const path = join(root, locale, "getting-started/quickstart.md");
      if (!existsSync(path)) continue;
      const blocks = codeBlocks(source(path));
      const defaultStart = blocks.find(block => /^ocx start[ \t]+#/m.test(block));
      expect(defaultStart, path).toBeDefined();
      expect(defaultStart, path).not.toContain("ocx start --port 8080");
      expect(defaultStart, path).not.toContain("ocx status");
      expect(defaultStart, path).not.toContain("ocx gui");
      expect(blocks, path).toContain("ocx start --port 8080\n");
      const portRecovery = source(path).split(/\n\s*\n/)
        .find(block => block.includes("`ocx start --port <port>`"));
      expect(portRecovery, `${path} same-home recovery`).toContain("OPENCODEX_HOME");
      expect(portRecovery, `${path} stop owning instance first`).toContain("`ocx stop`");
    }
  });

  test("agent setup runs init before binding a listener and uses the configured combo provider", () => {
    for (const locale of ["", ...localeFolders]) {
      const path = join(root, locale, "getting-started/for-agents.md");
      if (!existsSync(path)) continue;
      const commands = codeBlocks(source(path)).join("\n");
      const init = commands.search(/^ocx init\s*$/m);
      const start = commands.search(/^ocx (?:start|service)\s*$/m);
      expect(init, `${path} interactive setup`).toBeGreaterThanOrEqual(0);
      expect(start, `${path} setup before listener bind`).toBeGreaterThan(init);
      expect(commands, path).toMatch(/ocx provider add anthropic-apikey\b/);
      expect(commands, path).toContain("anthropic-apikey/claude-opus-4-8");
      expect(commands, path).not.toContain("anthropic/claude-opus-4-8");
    }
  });

  test("edit links target the current development branch", () => {
    expect(config).toContain('baseUrl: "https://github.com/lidge-jun/opencodex/edit/dev/docs-site/"');
    expect(config).not.toContain("/edit/main/");
  });

  test("provider quickstarts pass environment references without shell expansion", () => {
    for (const locale of ["", ...localeFolders]) {
      const path = join(root, locale, "getting-started/for-agents.md");
      if (!existsSync(path)) continue;
      const examples = codeBlocks(source(path)).join("\n");
      expect(examples, `${locale || "en"} provider CLI reference`).toContain("--api-key '${ANTHROPIC_API_KEY}'");
    }
    const comboExamples = codeBlocks(source(join(root, "guides/combos.md"))).join("\n");
    expect(comboExamples, "en JEV CLI reference").toContain("--api-key '${TYPESAFE_API_KEY}'");
  });

  test("remote credential examples require a protected transport in every locale", () => {
    for (const locale of ["", ...localeFolders]) {
      const opencodePath = join(root, locale, "guides/opencode.md");
      if (existsSync(opencodePath)) {
        const opencode = codeBlocks(source(opencodePath))
          .find(block => block.includes('"x-opencodex-api-key"'));
        expect(opencode, `${locale || "en"} OpenCode example`).toBeDefined();
        const options = JSON.parse(`{${opencode}}`).options;
        expect(new URL(options.baseURL).protocol, `${locale || "en"} OpenCode transport`).toBe("https:");
        expect(options.headers["x-opencodex-api-key"]).toBe("{env:OPENCODEX_OPENCODE_API_KEY}");
      }
      const grokPath = join(root, locale, "guides/grok-build.md");
      if (existsSync(grokPath)) {
        const grok = codeBlocks(source(grokPath))
          .find(block => block.includes("[model_providers.opencodex]")
            && /api_key = "(?!opencodex-loopback")[^"]+"/.test(block));
        expect(grok, `${locale || "en"} Grok remote example`).toBeDefined();
        expect(grok, `${locale || "en"} Grok transport`).toMatch(/base_url = "https:\/\//);
      }
    }
  });

  test("Video Bridge key-auth examples parse and reference the environment in every locale", () => {
    for (const locale of ["", ...localeFolders]) {
      const path = join(root, locale, "guides/video-bridge.md");
      if (!existsSync(path)) continue;
      const block = codeBlocks(source(path)).find(text => text.includes('"xai"'));
      expect(block, path).toBeDefined();
      const config = JSON.parse(block!.replace(/^[ \t]*>[ \t]?/gm, ""));
      expect(config.providers.xai, path).toMatchObject({ apiKey: "${XAI_API_KEY}", authMode: "key" });
      expect(source(path).match(/`authMode: "key"`/g)?.length ?? 0, path).toBeGreaterThan(0);
    }
  });

  test("Executor pairing examples read secrets silently and clear variables in every locale", () => {
    for (const locale of ["", ...localeFolders]) {
      const path = join(root, locale, "guides/remote-workspace.md");
      if (!existsSync(path)) continue;
      const blocks = codeBlocks(source(path)).filter(text => text.includes("ocx remote-workspace pair"));
      expect(blocks.length, path).toBeGreaterThan(0);
      for (const block of blocks) {
        expect(block, path).not.toContain("ONE-TIME-CODE");
        expect(block, path).toMatch(/read -r -s|Read-Host [^\n]+-AsSecureString/);
        expect(block, path).toContain("--pairing-code-stdin");
        expect(block, path).toMatch(/unset pairing_code|Remove-Variable pairingCode/);
        if (block.includes("read -r -s -p")) {
          expect(block, `${path} requires an actual Bash session`).toContain("# Bash only: if using zsh, run bash first in this terminal.");
        }
      }
    }
  });

  test("Hub pairing recipes provide stdin authority before connecting in every locale", () => {
    for (const locale of ["", ...localeFolders]) {
      const path = join(root, locale, "guides/remote-hub.md");
      if (!existsSync(path)) continue;
      const examples = codeBlocks(source(path)).filter(block => block.includes("ocx connect")
        && /--(?:pairing-code|admin-token)-stdin/.test(block));
      expect(examples.length, path).toBeGreaterThan(0);
      for (const block of examples) {
        expect(block, path).toContain("read -r -s");
        expect(block, path).toMatch(/printf '%s\\n' "\$[a-z_]+" \| ocx connect/);
        expect(block, path).toMatch(/unset (?:pairing_code|admin_token)/);
      }
    }
  });

  test("Pi and agent quickstarts retain current reasoning and separate credential planes", () => {
    for (const locale of ["", ...localeFolders]) {
      const piPath = join(root, locale, "guides/pi.md");
      if (existsSync(piPath)) {
        const pi = source(piPath);
        for (const identifier of ['"reasoning": true', "thinkingLevelMap", "noReasoningModels"]) {
          expect(pi, `${locale || "en"} Pi reasoning metadata`).toContain(identifier);
        }
      }
      const agentsPath = join(root, locale, "getting-started/for-agents.md");
      if (existsSync(agentsPath)) {
        const agents = source(agentsPath);
        for (const identifier of ["config.apiKeys", "OCX_API_TOKEN_FILE", "service-api-token", "OPENCODEX_ADMIN_AUTH_TOKEN"]) {
          expect(agents, `${locale || "en"} agent credential planes`).toContain(identifier);
        }
      }
      const serverPath = join(root, locale, "reference/configuration/server.md");
      if (existsSync(serverPath)) {
        const server = source(serverPath);
        for (const identifier of ["config.apiKeys", "OCX_API_TOKEN_FILE", "service-api-token", "OPENCODEX_ADMIN_AUTH_TOKEN"]) {
          expect(server, `${locale || "en"} remote-access credential planes`).toContain(identifier);
        }
      }
    }
  });

  test("documented admission tables match the implemented header matrix", async () => {
    const { AUTH_MATRIX } = await import("../../src/server/auth-cors");
    const accepted = new Set(["accepted", "aceptado", "accepté", "허용", "허용됨", "受け入れられる", "受け入れ", "принимается", "kabul edilir", "接受"]);
    const rejected = new Set(["not accepted", "no aceptado", "non accepté", "허용되지 않음", "受け入れられません", "не принимается", "kabul edilmez", "不接受"]);
    for (const locale of ["", ...localeFolders]) {
      const path = join(root, locale, "reference/configuration/server.md");
      if (!existsSync(path)) continue;
      const text = source(path);
      const endpoints = ["/v1/responses", "/v1/chat/completions"];
      if (locale === "") endpoints.push("/v1/usage/windows");
      for (const endpoint of endpoints) {
        const row = text.split("\n").find(line => line.startsWith(`| \`${endpoint}\` |`));
        expect(row, `${locale || "en"} ${endpoint}`).toBeDefined();
        const cells = row!.split("|").slice(2, -1).map(cell => cell.replace(/\*/g, "").trim());
        expect(cells.every(cell => accepted.has(cell) || rejected.has(cell)), `${locale || "en"} recognized admission labels`).toBe(true);
        const actual = AUTH_MATRIX.find(item => item.endpoint === endpoint)!;
        expect(cells.map(cell => accepted.has(cell)), `${locale || "en"} ${endpoint}`)
          .toEqual([actual.bearer, actual.dedicated, actual.xApiKey].map(value => value === "accepted"));
      }
    }
  });

  test("every translated Pi quickstart keeps the non-secret loopback export contract", () => {
    for (const locale of localeFolders) {
      const path = join(root, locale, "guides/pi.md");
      if (!existsSync(path)) continue;
      const text = source(path);
      const examples = codeBlocks(text);
      const provider = examples.find(block => block.includes('"providers"'));
      expect(provider, `${locale} Pi provider example`).toBeDefined();
      expect(JSON.parse(provider!).providers.opencodex.apiKey, `${locale} Pi apiKey`).toBe("opencodex-loopback");
      expect(examples.join("\n"), `${locale} Pi export commands`).not.toContain("export OPENCODEX_API_KEY");
    }
  });
});
