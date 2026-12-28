import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LanguageProvider } from "../src/i18n/provider";
import { DashboardOverviewHead } from "../src/pages/dashboard-overview-head";

function render(engineSelection?: unknown, engineSelectionUnavailable = false) {
  const health = { status: "ok", version: "3", uptime: 10, engineSelection, engineSelectionUnavailable };
  return renderToStaticMarkup(<LanguageProvider><DashboardOverviewHead locale="en" health={health}
    providers={[]} usage30d={null} usageLoading={false} healthLoading={false} startupHealth={null}
    projectConfigWarnings={[]} /></LanguageProvider>);
}

test("Modern proxy overview renders the requested and running engine with localized blockers, then clears them on reset", () => {
  const blocked = render({ requested: "rust", engine: "ts", blockers: [
    { kind: "version", id: "rust-engine", message: "API message" },
    { kind: "home", id: "home-lock-unsupported", message: "API message" },
  ] });
  expect(blocked).toContain("Requested engine");
  expect(blocked).toContain(">rust<");
  expect(blocked).toContain("Running engine");
  expect(blocked).toContain(">ts<");
  expect(blocked).toContain("Rust is unavailable");
  expect(blocked).toContain("lock this home");
  expect(blocked).not.toContain("API message");
  const reset = render({ requested: "ts", engine: "ts", blockers: [] });
  expect(reset).toContain("Running engine");
  expect(reset).not.toContain("Rust is unavailable");
  const future = render({ requested: "<future>", engine: "ts", blockers: [
    { kind: "version", id: "unknown-engine", message: "unknown" },
    { kind: "provider", id: "local", message: "Provider unavailable" },
  ] });
  expect(future).toContain("&lt;future&gt;");
  expect(future).toContain("does not recognize");
  expect(future).toContain("Provider unavailable");
  expect(render(undefined, true)).toContain("Engine selection unavailable");
  expect(render()).not.toContain("Running engine");
  expect(render({ blockers: [null] })).not.toContain("Running engine");
});
