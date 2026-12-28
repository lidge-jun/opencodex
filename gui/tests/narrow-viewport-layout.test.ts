import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { InEffectSummary } from "../src/components/v2-subagents/InEffectSummary";
import { LanguageProvider } from "../src/i18n/provider";
import { DICTS } from "../src/i18n/shared";
import { effectiveDeclaration, withoutComments } from "./helpers/css-declarations";

/*
 * Layouts that ran past, or were crushed inside, a 390px phone or a 900px desktop window.
 * body uses overflow-x: clip, so an element past the right edge cannot be scrolled to and
 * document.scrollWidth still reports a clean page. happy-dom performs no layout, so these
 * assertions hold the rule behind each measured defect; the rendered check is a browser's job.
 */
const en = DICTS.en;
const read = (path: string) => Bun.file(new URL("../src/" + path, import.meta.url)).text();
const css = async (path: string) => withoutComments(await read(path));

/** Bodies of every at-rule with this prelude, so a rule outside it cannot satisfy the assertion. */
function atRule(sheet: string, prelude: string): string {
  const bodies: string[] = [];
  for (let at = sheet.indexOf(prelude); at >= 0; at = sheet.indexOf(prelude, at + 1)) {
    const open = sheet.indexOf("{", at);
    let depth = 1;
    let end = open + 1;
    while (depth > 0 && end < sheet.length) {
      if (sheet[end] === "{") depth++;
      else if (sheet[end] === "}") depth--;
      end++;
    }
    bodies.push(sheet.slice(open + 1, end - 1));
  }
  if (bodies.length === 0) throw new Error("at-rule not found: " + prelude);
  return bodies.join("\n");
}

test("Home's card grid can shrink below its longest unbroken row", async () => {
  // Without an explicit track the implicit one is auto: measured 583px wide on a 390px page.
  expect(await read("pages/Home.tsx")).toContain('cn("grid grid-cols-[minmax(0,1fr)] gap-4"');
});

test("the model settings rows cannot widen their grid past the panel", async () => {
  const sheet = await css("styles-models-workspace.css");
  const narrow = atRule(sheet, "@media (max-width: 1160px)");
  // A bare 1fr is minmax(auto, 1fr): rows measured 433px inside a 310px panel.
  expect(effectiveDeclaration(narrow, ".models-control-top-row", "grid-template-columns")).toBe("minmax(0, 1fr)");
  expect(effectiveDeclaration(sheet, ".shadow-follow-row", "flex-wrap")).toBe("wrap");
  expect(effectiveDeclaration(sheet, ".shadow-follow-provider", "overflow-wrap")).toBe("anywhere");
});

test("the Models subtitle gets the full row on a phone", async () => {
  const phone = atRule(await css("design/pages/models.css"), "@media (max-width: 640px)");
  expect(effectiveDeclaration(phone, ".page-head:has(~ .models-page-tabs)", "flex-wrap")).toBe("wrap");
  expect(effectiveDeclaration(phone, ".page-head:has(~ .models-page-tabs) > :first-child", "flex")).toBe("1 1 100%");
});

test("a Codex account's actions leave the name its own line on a phone", async () => {
  const row = await read("components/v2-accounts/account-row.tsx");
  expect(row).toMatch(/acc-row__head [^"]*max-sm:flex-wrap/);
  expect(row).toMatch(/acc-row__actions [^"]*max-sm:basis-full/);
});

test("prompt layer notes wrap, and take their own line on a phone", async () => {
  const sheet = await css("styles-codex-set.css");
  expect(() => effectiveDeclaration(sheet, ".codex-set-prompt__note", "white-space")).toThrow("property not found");
  expect(effectiveDeclaration(sheet, ".codex-set-prompt__note", "min-width")).toBe("0");
  const phone = atRule(sheet, "@media (max-width: 640px)");
  const under = ":is(.codex-set-prompt__key, .codex-set-prompt__note)";
  expect(effectiveDeclaration(phone, ".codex-set-prompt__row:has(> " + under + ")", "flex-wrap")).toBe("wrap");
  expect(effectiveDeclaration(phone, ".codex-set-prompt__row > " + under, "flex")).toBe("1 1 100%");
  // After the switch in order, so the switch stays on the name's line.
  expect(effectiveDeclaration(phone, ".codex-set-prompt__row > " + under, "order")).toBe("1");
  expect(effectiveDeclaration(phone, ".codex-set-prompt__row > .codex-set-prompt__reset", "order")).toBe("2");
});

test("Claude Desktop model names keep the first line, and its status bar clears the app header", async () => {
  const sheet = await css("styles/claude-page.css");
  const phone = atRule(sheet, "@media (max-width: 640px)");
  expect(effectiveDeclaration(phone, ".claude-desktop-list-row", "flex-wrap")).toBe("wrap");
  expect(effectiveDeclaration(phone, ".claude-desktop-list-names", "flex")).toBe("1 1 calc(100% - 36px)");
  const drawer = atRule(sheet, "@media (max-width: 760px)");
  // The sticky header is 53px tall below 761px.
  expect(Number.parseInt(effectiveDeclaration(drawer, ".claude-page .claude-status-bar", "top"), 10)).toBeGreaterThan(53);
});

test("provider headers wrap their actions instead of squeezing the title", async () => {
  const shell = await css("styles/provider-workspace-shell.css");
  expect(effectiveDeclaration(shell, ".pws-detail-head-main", "flex-wrap")).toBe("wrap");
  expect(effectiveDeclaration(shell, ".pws-detail-title-wrap", "flex")).toBe("1 1 240px");
  const overview = await css("styles/provider-overview-dashboard.css");
  expect(effectiveDeclaration(overview, ".pws-dashboard-header", "flex-wrap")).toBe("wrap");
});

test("the pacing override form reflows before its button leaves the panel", async () => {
  const sheet = await css("styles/provider-workspace-settings.css");
  const prelude = "@container provider-workspace (max-width: 1100px)";
  expect(effectiveDeclaration(atRule(sheet, prelude), ".pwi-pacing-grid--model", "grid-template-columns")).toBe("repeat(3, minmax(0, 1fr))");
  // The one-column phone layout has equal specificity, so it only wins by coming later.
  expect(sheet.lastIndexOf("@media (max-width: 760px)")).toBeGreaterThan(sheet.indexOf(prelude));
});

test("fixed wording is not cut to fit a narrow tile", async () => {
  // A hidden "Change" hint reserved 65px of a 156px tile, so its label ended in an ellipsis;
  // floating the hint instead covered the label on hover and focus.
  const html = renderToStaticMarkup(createElement(LanguageProvider, null, createElement(InEffectSummary, {
    chosen: ["gpt-fixture"], max: 16, firstModel: "", firstEffort: "", pin: null, onJump: () => {},
  })));
  const tiles = html.match(/<button[^]*?<\/button>/g) ?? [];
  expect(tiles).toHaveLength(3);
  for (const tile of tiles) {
    expect(tile).not.toMatch(/class="[^"]*\b(?:absolute|truncate|opacity-0)\b/);
  }
  expect(tiles[0]).toContain(">" + en["subagentsV2.nowOrder"] + "</span>");
  const usage = await read("components/v2-usage/usage-metrics.tsx");
  expect(usage).toContain('{foot && <span className="text-xs');
  const dashboard = await css("styles-dashboard-workspace.css");
  expect(effectiveDeclaration(dashboard, ".memory-models-controls > .custom-select:last-child", "flex")).toBe("0 0 140px");
});

test("the log cost and duration columns hold their longest one-word labels", async () => {
  // Russian needs 96px for both the duration heading and an unavailable cost; 84px cut them.
  const logs = await read("pages/Logs.tsx");
  for (const column of ["cost", "duration"]) {
    const width = logs.match(new RegExp("logs-col-" + column + " w-\\[(\\d+)px\\]"))?.[1];
    expect(Number(width)).toBeGreaterThanOrEqual(96);
  }
});

test("client config and account table actions wrap when labels are long", async () => {
  expect(effectiveDeclaration(await css("styles-apikeys-workspace.css"), ".awi-clientconfig-row-actions", "flex-wrap")).toBe("wrap");
  const table = atRule(await css("components/provider-workspace/account-quota-table.css"), "@container (max-width: 760px)");
  expect(effectiveDeclaration(table, ".aqt-row > .aqt-actions-cell", "grid-column")).toBe("1 / -1");
});
