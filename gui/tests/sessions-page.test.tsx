import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { loadLocaleCatalog } from "../src/i18n/loader";
import { useI18n } from "../src/i18n/shared";
import { resolveAppHashChange } from "../src/app-routing";
import { MarkdownBlockBody } from "../src/components/session-inspector/MarkdownBlockBody";
import { sessionRows } from "../src/components/session-inspector/tree-layout";
import { buildBlockOutlineTree } from "../src/components/session-inspector/markdown-parser";
import { PromptOutline } from "../src/components/session-inspector/PromptOutline";
import {
  decideTurnSwitchScroll,
  loadSessionViewState,
  resetSessionViewMemoryForTests,
  saveSessionViewState,
} from "../src/components/session-inspector/scroll-memory";
import type { CapturedTurn, SessionSummary } from "../src/components/session-inspector/api";
import Sessions from "../src/pages/Sessions";
import { SessionSettingsPanel } from "../src/components/session-inspector/SessionSettingsPanel";

const globals = ["document", "window", "navigator", "localStorage", "HTMLElement", "Node", "Element", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;
let root: Root | null = null;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    HTMLElement: { configurable: true, value: testWindow.HTMLElement },
    Node: { configurable: true, value: testWindow.Node },
    Element: { configurable: true, value: testWindow.Element },
  });
  testWindow.localStorage.setItem("ocx-lang", "en");
  resetSessionViewMemoryForTests();
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  if (root) {
    await act(async () => { root!.unmount(); });
    root = null;
  }
  globalThis.fetch = originalFetch;
  testWindow.close();
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
  }
});

describe("Sessions page", () => {
  function ChangeLanguage() {
    const { setLocale } = useI18n();
    return <button onClick={() => setLocale("ko")}>한국어</button>;
  }

  test.each([500, 501])("a detail 404 after Clear status %i preserves the error until a successful retry", async status => {
    testWindow.location.hash = "#sessions?session=cleared";
    const settings = {
      settings: { enabled: true, persistToDisk: true, maxSessions: 40, maxTurnsPerSession: 120, maxDiskMb: 64, redactSecrets: true },
      effectiveEnabled: true, envForced: false, sessionCount: 0, activeSessionCount: 0, storageBytes: 512, hasStoredSnapshots: true,
    };
    let clears = 0;
    let detailAfterClear = false;
    let respond!: (res: Response) => void;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/clear")) {
        if (++clears === 1) return new Promise<Response>(resolve => { respond = resolve; });
        settings.storageBytes = 0;
        return Response.json({ ok: true, cleared: 1, settings });
      }
      if (url.includes("/sessions/cleared")) {
        if (clears > 0) detailAfterClear = true;
        return new Response(null, { status: 404 });
      }
      return Response.json({ generatedAt: Date.now(), sessions: [], settings });
    }) as typeof fetch;
    const host = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<LanguageProvider><ChangeLanguage /><Sessions apiBase="http://127.0.0.1:10101" /></LanguageProvider>);
    });
    const click = (label: string) => act(async () => {
      const button = [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
      expect(button?.disabled).toBe(false);
      button!.click();
    });
    const confirmDialog = (label: string) => act(async () => {
      const dialog = testWindow.document.querySelector("dialog");
      expect(dialog).not.toBeNull();
      const accept = [...dialog!.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
      expect(accept).toBeDefined();
      accept!.click();
      await Promise.resolve();
    });
    await click("Settings");
    await click("Clear all");
    await confirmDialog("Clear all");
    // A failed directory read can also hide the remaining file from the next storage count.
    settings.storageBytes = 0;
    settings.hasStoredSnapshots = false;
    const expected = status === 501 ? "Saved captures remain on disk" : "500 Clear failed";
    await act(async () => {
      respond(status === 501 ? Response.json({ error: "session_clear_unsupported" }, { status })
        : new Response(null, { status, statusText: "Clear failed" }));
    });
    expect(detailAfterClear).toBe(true);
    expect(host.textContent).toContain(expected);
    const ko = await loadLocaleCatalog("ko");
    await click("한국어");
    const localized = status === 501 ? ko["sessions.clearUnsupported"] : expected;
    expect(host.textContent).toContain(localized);
    if (status === 501) {
      expect(host.textContent).not.toContain(expected);
      expect(host.textContent).toContain("session-inspector/sessions");
      expect(host.textContent).toContain("x64");
    }
    await click(ko["sessions.clearAll"]);
    await confirmDialog(ko["sessions.clearAll"]);
    expect(clears).toBe(2);
    expect(host.textContent).not.toContain(localized);
  });

  test("Clear all reaches unloaded captures, including empty files, but respects busy and empty states", async () => {
    const host = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(host);
    root = createRoot(host);
    let clicks = 0;
    const button = async (storageBytes: number, hasStoredSnapshots?: boolean, options: { busy?: boolean; retry?: boolean; count?: number } = {}) => {
      const state = {
        settings: { enabled: false, persistToDisk: false, maxSessions: 40, maxTurnsPerSession: 120, maxDiskMb: 64, redactSecrets: true },
        effectiveEnabled: false, envForced: false, sessionCount: options.count ?? 0, activeSessionCount: 0, storageBytes, hasStoredSnapshots,
      };
      await act(async () => {
        root!.render(<LanguageProvider><SessionSettingsPanel state={state} busy={!!options.busy} retryClear={options.retry}
          onUpdate={() => {}} onClearAll={() => { clicks++; }} /></LanguageProvider>);
      });
      return [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === "Clear all")!;
    };
    expect((await button(0)).disabled).toBe(true);
    // A legacy proxy can clear only the sessions it has loaded.
    expect((await button(1024)).disabled).toBe(true);
    expect((await button(1024, undefined, { retry: true })).disabled).toBe(true);
    expect((await button(1024, undefined, { count: 1 })).disabled).toBe(false);
    expect((await button(1024, true)).disabled).toBe(false);
    expect((await button(0, true, { busy: true })).disabled).toBe(true);
    (await button(0, true)).click();
    expect(clicks).toBe(1);
    expect((await button(0, false)).disabled).toBe(true);
  });

  test("lists sessions and opens the inspector with tree, divergence banner, cache cutoff, and outline", async () => {
    const settings = {
      settings: { enabled: true, persistToDisk: true, maxSessions: 40, maxTurnsPerSession: 120, maxDiskMb: 64, redactSecrets: true },
      effectiveEnabled: true,
      envForced: false,
      sessionCount: 1,
      activeSessionCount: 1,
      storageBytes: 4096,
    };
    const summary: SessionSummary = {
      id: "sess-demo-1",
      title: "Explain prompt caching",
      client: "claude-code",
      providers: ["anthropic"],
      models: ["claude-sonnet-4-6"],
      wireFormats: ["anthropic"],
      startedAt: Date.now() - 20_000,
      lastActivityAt: Date.now() - 2_000,
      active: true,
      inFlightCount: 0,
      turnCount: 2,
      branchCount: 1,
      cacheBreakCount: 1,
      latestInputTokens: 4000,
      totalInputTokens: 6000,
      totalCacheReadTokens: 2000,
      totalCacheWriteTokens: 1000,
      avgCacheHitRate: 0.5,
    };
    const turn2 = {
      id: "turn-2",
      turnNumber: 2,
      timestamp: Date.now() - 2_000,
      inFlight: false,
      status: 200,
      durationMs: 1500,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      wireFormat: "anthropic",
      payloadSource: "outbound",
      usage: { inputTokens: 4000, outputTokens: 200, cacheReadInputTokens: 2000 },
      requestMetadata: { max_tokens: 4096 },
      settingsSnapshot: { model: "claude-sonnet-4-6" },
      settingsFingerprint: "abc123",
      totalEstimatedTokens: 4000,
      blocks: [
        {
          id: "blk-0",
          index: 0,
          section: "system",
          sectionIndex: 0,
          kind: "system",
          label: "System",
          text: "# Working principles\n\nFollow tests.",
          preview: "Working principles",
          headings: [{ id: "blk-0-h-0", level: 1, title: "Working principles", charOffset: 0, estimatedTokens: 2000 }],
          cacheControl: { type: "ephemeral", ttl: "5m" },
          estimatedTokens: 2000,
          cumulativeEstimatedTokens: 2000,
          contentHash: "h1",
          wireHash: "w1",
        },
        {
          id: "blk-1",
          index: 1,
          section: "messages",
          sectionIndex: 0,
          kind: "user",
          label: "User",
          text: "Explain prompt caching",
          preview: "Explain prompt caching",
          estimatedTokens: 2000,
          cumulativeEstimatedTokens: 4000,
          contentHash: "h2",
          wireHash: "w2",
        },
      ],
      responseBlocks: [
        {
          id: "resp-0",
          index: 0,
          section: "response",
          sectionIndex: 0,
          kind: "assistant",
          role: "assistant",
          label: "Assistant",
          text: "Prompt caching reuses exact token prefixes.",
          preview: "Prompt caching reuses exact token prefixes.",
          estimatedTokens: 120,
          cumulativeEstimatedTokens: 120,
          contentHash: "r1",
          wireHash: "r1",
        },
      ],
      divergence: {
        status: "diverged",
        parentTurnId: "turn-1",
        parentTurnNumber: 1,
        firstDivergentBlockIndex: 0,
        firstDivergentSection: "system",
        firstDivergentLabel: "System",
        reason: "system-changed",
        sharedPrefixBlocks: 0,
        parentTotalBlocks: 2,
        overlapRatio: 0,
      },
      cacheCutoff: {
        cachedTokens: 2000,
        totalInputTokens: 4000,
        hitRate: 0.5,
        estimatedCutoffBlockIndex: 0,
        estimatedCutoffPercentInBlock: 100,
        confidence: "reported",
        breakpointBlockIndices: [0],
      },
      tree: { parentTurnId: "turn-1", branchId: "main", branchDepth: 0, isBranchPoint: false },
    };

    const child = { ...summary, id: "worker", title: "Worker task", parentSessionId: summary.id, isSubagent: true };
    const nested = { ...child, id: "nested", parentSessionId: child.id };
    expect(sessionRows([nested, child, summary]).map(r => r.depth)).toEqual([0, 1, 2]);
    expect(sessionRows([nested])[0]?.depth).toBe(0);
    let resolveSlow: ((r: Response) => void) | undefined;
    globalThis.fetch = (async (input: string | URL | Request) => {
      if (String(input).includes("turnId=turn-1")) {
        return new Promise<Response>(resolve => { resolveSlow = resolve; });
      }
      if (String(input).includes("sessions/worker")) {
        const worker = { ...turn2, id: "child-turn", model: "worker-model",
          continuation: { mode: "inferred-delta", incomplete: true, deltaBlockCount: 1, inheritedBlockCount: 0 } };
        return Response.json({ summary: child, turns: [worker], selectedTurn: worker });
      }
      const url = String(input);
      if (url.includes("/api/session-inspector/sessions/sess-demo-1")) {
        return new Response(JSON.stringify({
          summary,
          turns: [
            {
              id: "turn-1", turnNumber: 1, timestamp: Date.now() - 20_000, inFlight: false, status: 200,
              provider: "anthropic", model: "claude-sonnet-4-6", wireFormat: "anthropic", blockCount: 2,
              totalEstimatedTokens: 2000, breakpointCount: 1, automaticCache: false,
              divergence: { status: "first", sharedPrefixBlocks: 0, parentTotalBlocks: 0, overlapRatio: 1 },
              tree: { parentTurnId: null, branchId: "main", branchDepth: 0, isBranchPoint: false },
            },
            {
              id: "turn-2", turnNumber: 2, timestamp: Date.now() - 2_000, inFlight: false, status: 200,
              provider: "anthropic", model: "claude-sonnet-4-6", wireFormat: "anthropic", blockCount: 2,
              totalEstimatedTokens: 4000, inputTokens: 4000, cachedTokens: 2000, cacheHitRate: 0.5,
              breakpointCount: 1, automaticCache: false, divergence: turn2.divergence, tree: turn2.tree,
            },
          ],
          selectedTurn: turn2,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ generatedAt: Date.now(), settings, sessions: [child, summary] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const host = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(<LanguageProvider><Sessions apiBase="http://127.0.0.1:10101" /></LanguageProvider>);
    });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });

    expect(host.textContent).toContain("Explain prompt caching");
    expect(host.textContent).toContain("1 break");
    expect(host.textContent).not.toContain("1 breaks");

    // Click the session row to open the inspector
    const sessionBtn = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("Explain prompt caching"));
    expect(sessionBtn).toBeDefined();
    await act(async () => { sessionBtn!.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });

    // Verify all 4 columns: Collapsible Sessions Rail, Tree, Prompt+Response Inspector, and Right Outline!
    expect(host.querySelector(".si-col-sessions")).not.toBeNull();
    expect(host.querySelector(".si-col-tree")).not.toBeNull();
    expect(host.querySelector(".si-col-main")).not.toBeNull();
    expect(host.querySelector(".si-col-outline")).not.toBeNull();
    expect(host.querySelector(".si-divergence-banner")?.textContent).toContain("Cache prefix diverged");
    expect(host.querySelector(".si-cutoff-line")?.textContent).toContain("2000");
    expect(host.querySelector(".si-col-outline")?.textContent).toContain("Working principles");
    expect(host.querySelector(".si-response-divider")).not.toBeNull();
    expect(host.querySelector(".si-col-main")?.textContent).toContain("Prompt caching reuses exact token prefixes.");

    // Collapse & re-expand the compact Sessions sidebar
    const collapseBtn = host.querySelector<HTMLButtonElement>(".si-rail-collapse-btn");
    expect(collapseBtn).not.toBeNull();
    await act(async () => { collapseBtn!.click(); });
    expect(host.querySelector(".si-col-sessions--collapsed")).not.toBeNull();
    const expandBtn = host.querySelector<HTMLButtonElement>(".si-rail-expand-btn");
    expect(expandBtn).not.toBeNull();
    await act(async () => { expandBtn!.click(); });
    expect(host.querySelector(".si-col-sessions--collapsed")).toBeNull();

    await act(async () => { host.querySelector<HTMLButtonElement>(".si-tree-row")!.click(); });
    expect(resolveSlow).toBeDefined();
    await act(async () => {
      host.querySelector<HTMLButtonElement>(".si-col-tree details button")!.click();
    });
    expect(host.querySelector(".si-col-main")?.textContent).toContain("Partial context");
    await act(async () => { resolveSlow!(Response.json({ summary, turns: [], selectedTurn: turn2 })); });
    expect(host.querySelector(".si-col-main")?.textContent).toContain("worker-model");
    expect(host.querySelector(".si-col-tree button")?.textContent).toContain("Parent session");
    await act(async () => { host.querySelector<HTMLButtonElement>(".si-col-tree button")!.click(); });
    expect(host.querySelector(".si-col-tree details button")?.textContent).toContain("Worker task");
  });

  test("renders blockquotes, GFM tables, syntax-highlighted code blocks, and color-paired XML tags with toggleable formatting", async () => {
    const sample = [
      "> - sdfsdf",
      "> **test**",
      "",
      "| Tool | Status |",
      "| --- | ---: |",
      "| `bash` | **ready** |",
      "",
      "For example:",
      "",
      "```js",
      "const command = [",
      '  "pwd",',
      '].join("\\n");',
      "const result = await tools.bash({ command });",
      "```",
      "",
      "<skill>",
      "  <name>audit-workbench-corrector</name>",
      "  <description>NBHarness Workbench&apos;s automatic corrector.</description>",
      "  <location>I:\\Programming\\NBHarness\\SKILL.md</location>",
      "</skill>",
    ].join("\n");

    const host = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <MarkdownBlockBody
          text={sample}
          formatting={{ markdown: true, syntaxHighlight: true, xmlTags: true }}
        />,
      );
    });

    // Blockquote contains nested list item + bold text
    const quote = host.querySelector("blockquote.si-md-quote");
    expect(quote).not.toBeNull();
    expect(quote?.querySelector("ul li")?.textContent).toContain("sdfsdf");
    expect(quote?.querySelector("strong")?.textContent).toBe("test");

    // GFM table renders header & aligned cells with inline markdown
    const table = host.querySelector("table.si-md-table");
    expect(table).not.toBeNull();
    expect(table?.querySelectorAll("thead th").length).toBe(2);
    expect(table?.querySelector("tbody td code")?.textContent).toBe("bash");
    expect(table?.querySelector("tbody td strong")?.textContent).toBe("ready");

    // Syntax-highlighted JS code block
    const pre = host.querySelector("pre.si-md-pre");
    expect(pre?.querySelector(".si-md-lang")?.textContent).toBe("js");
    expect(pre?.querySelector(".si-tok-kw")?.textContent).toBe("const");
    expect(pre?.querySelector(".si-tok-str")?.textContent).toBe('"pwd"');

    // Paired XML tags share one color class, expose sticky scope metadata, and decode &apos;
    const skillBlock = host.querySelector<HTMLElement>(".si-xml-block");
    expect(skillBlock).not.toBeNull();
    expect(skillBlock?.dataset.siScopeKind).toBe("xml");
    expect(skillBlock?.dataset.siScopeLabel).toBe("<skill>");
    expect(skillBlock?.dataset.siScopeHint).toBe("audit-workbench-corrector");
    expect(skillBlock?.querySelector(".si-xml-block-head .si-xml-tag-label")?.textContent).toBe("<skill>");
    expect(skillBlock?.querySelector(".si-xml-block-foot .si-xml-tag-label")?.textContent).toBe("</skill>");
    const pairRows = [...(skillBlock?.querySelectorAll(".si-xml-pair-row") ?? [])];
    expect(pairRows.length).toBe(3);
    expect(pairRows[1]?.textContent).toContain("NBHarness Workbench's automatic corrector.");

    // Disabling all formatting switches to raw verbatim text
    await act(async () => {
      root!.render(
        <MarkdownBlockBody
          text={sample}
          formatting={{ markdown: false, syntaxHighlight: false, xmlTags: false }}
        />,
      );
    });
    expect(host.querySelector("pre.si-raw-text")).not.toBeNull();
    expect(host.querySelector("blockquote")).toBeNull();
    expect(host.querySelector(".si-xml-block")).toBeNull();
    expect(host.textContent).toContain("&apos;");
  });

  test("preserves #sessions?session=<id> deep-link query in app routing", () => {
    const resolved = resolveAppHashChange("sessions?session=conv-123");
    expect(resolved.page).toBe("sessions");
    expect(resolved.replaceTo).toBeNull();
  });

  test("preserves scroll position across unchanged prefix turns and jumps to earlier context changes", () => {
    const makeTurn = (id: string, texts: string[]): CapturedTurn => ({
      id,
      turnNumber: 1,
      timestamp: Date.now(),
      inFlight: false,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      wireFormat: "anthropic",
      payloadSource: "outbound",
      requestMetadata: {},
      settingsSnapshot: {},
      settingsFingerprint: "fp",
      totalEstimatedTokens: 1000,
      divergence: { status: "append-only", sharedPrefixBlocks: texts.length, parentTotalBlocks: texts.length, overlapRatio: 1 },
      cacheCutoff: { cachedTokens: 0, confidence: "none", breakpointBlockIndices: [] },
      tree: { parentTurnId: null, branchId: "main", branchDepth: 0, isBranchPoint: false },
      blocks: texts.map((text, index) => ({
        id: `blk-${index}`,
        index,
        section: index === 0 ? "system" : "messages",
        sectionIndex: index,
        kind: index === 0 ? "system" : "user",
        label: index === 0 ? "System" : "User",
        text,
        preview: text.slice(0, 40),
        estimatedTokens: 100,
        cumulativeEstimatedTokens: (index + 1) * 100,
        contentHash: `hash-${text}`,
        wireHash: `wire-${text}`,
      })),
    });

    const t1 = makeTurn("t1", ["System prompt v1", "First user question", "Follow-up message"]);
    const t2Append = makeTurn("t2", ["System prompt v1", "First user question", "Follow-up message", "New turn appended"]);
    const t3ChangedSystem = makeTurn("t3", ["Completely rewritten system prompt with new rules and sections", "First user question", "Follow-up message"]);

    // Append-only next turn keeps scroll at blk-2 (+48px)
    const keep = decideTurnSwitchScroll(t1, t2Append, { scrollTop: 640, anchorId: "blk-2", anchorOffsetTop: 48 });
    expect(keep).toEqual({ kind: "preserve", anchorId: "blk-2", anchorOffsetTop: 48, scrollTop: 640 });

    // Significant change in blk-0 BEFORE current scroll position (blk-2) jumps up to blk-0
    const jump = decideTurnSwitchScroll(t1, t3ChangedSystem, { scrollTop: 640, anchorId: "blk-2", anchorOffsetTop: 48 });
    expect(jump).toEqual({ kind: "jump-to-change", blockId: "blk-0", blockIndex: 0 });

    // Per-session view state persists and restores across navigation
    saveSessionViewState("sess-mem-1", {
      selectedTurnId: "t2",
      followLatestTurn: false,
      scrollTop: 520,
      anchorId: "blk-1",
      anchorOffsetTop: 32,
      collapsedBlocks: ["blk-0"],
    });
    resetSessionViewMemoryForTests();
    const restored = loadSessionViewState("sess-mem-1");
    expect(restored?.selectedTurnId).toBe("t2");
    expect(restored?.scrollTop).toBe(520);
    expect(restored?.anchorId).toBe("blk-1");
    expect(restored?.collapsedBlocks).toEqual(["blk-0"]);
  });

  test("nests <project_instructions path =\"...\"> inside <project_context> in outline with clickable matching DOM IDs", async () => {
    const sample = [
      "<project_context>",
      '<project_instructions path ="I:\\Programming\\NBHarness\\AGENTS.md">',
      "# Working principles",
      "Follow rules.",
      "</project_instructions> ",
      "",
      "</project_context>",
    ].join("\n");

    const tree = buildBlockOutlineTree("blk-0", sample);
    expect(tree.length).toBe(1);
    expect(tree[0]?.tagName).toBe("project_context");
    expect(tree[0]?.children.length).toBe(1);
    expect(tree[0]?.children[0]?.tagName).toBe("project_instructions");
    expect(tree[0]?.children[0]?.hint).toBe("NBHarness/AGENTS.md");
    expect(tree[0]?.children[0]?.children[0]?.label).toBe("Working principles");

    const jumped: Array<{ anchorId: string; parentBlockId?: string }> = [];
    const turn: CapturedTurn = {
      id: "t-nested",
      turnNumber: 1,
      timestamp: Date.now(),
      inFlight: false,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      wireFormat: "anthropic",
      payloadSource: "outbound",
      requestMetadata: {},
      settingsSnapshot: {},
      settingsFingerprint: "fp",
      totalEstimatedTokens: 200,
      divergence: { status: "first", sharedPrefixBlocks: 0, parentTotalBlocks: 0, overlapRatio: 1 },
      cacheCutoff: { cachedTokens: 0, confidence: "none", breakpointBlockIndices: [] },
      tree: { parentTurnId: null, branchId: "main", branchDepth: 0, isBranchPoint: false },
      blocks: [{
        id: "blk-0",
        index: 0,
        section: "system",
        sectionIndex: 0,
        kind: "system",
        label: "System",
        text: sample,
        preview: "project_context",
        estimatedTokens: 200,
        cumulativeEstimatedTokens: 200,
        contentHash: "h1",
        wireHash: "w1",
      }],
    };

    const host = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <LanguageProvider>
          <div>
            <MarkdownBlockBody text={sample} blockId="blk-0" />
            <PromptOutline
              turn={turn}
              activeAnchorId={null}
              onJumpToAnchor={(anchorId, parentBlockId) => jumped.push({ anchorId, parentBlockId })}
            />
          </div>
        </LanguageProvider>,
      );
    });

    // Nested outline structure renders <project_instructions> inside .si-outline-tree--nested under <project_context>
    const nestedList = host.querySelector(".si-outline-tree--nested");
    expect(nestedList).not.toBeNull();
    const instrBtn = [...(nestedList?.querySelectorAll<HTMLButtonElement>("button.si-outline-sublink") ?? [])]
      .find(b => b.textContent?.includes("<project_instructions>"));
    expect(instrBtn).toBeDefined();

    // Clicking the nested tag fires onJumpToAnchor with an ID that exists directly in the rendered Markdown DOM!
    await act(async () => { instrBtn!.click(); });
    expect(jumped.length).toBe(1);
    expect(jumped[0]?.parentBlockId).toBe("blk-0");
    const targetEl = testWindow.document.getElementById(jumped[0]!.anchorId);
    expect(targetEl).not.toBeNull();
    expect(targetEl?.getAttribute("data-si-scope-label")).toBe("<project_instructions>");
  });
});
