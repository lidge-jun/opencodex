/** A recovering card speaks the language of the dashboard. The server's English text is only for a code this page does not know. */
import { expect, test } from "bun:test";
import { interpolate, LOCALES, type Locale, type TFn, type TKey } from "../src/i18n/shared";
import { loadLocaleCatalog } from "../src/i18n/loader";
import { NativeApiError } from "../src/pages/integrations/native-api";
import { recoveryText } from "../src/pages/integrations/recovery-copy";
import { describeRefusal } from "../src/pages/integrations/refusal-copy";
import { NATIVE_RECOVERY_CODES, nativeRecoveryReason, type NativeRecovery } from "../../src/integrations/native-recovery";

const AT = "2026-12-28T16:44:09.940Z";
const PATH = "/home/me/.codex/record.json";
const catalogs = new Map(await Promise.all(LOCALES.map(async ({ code }) => [code, await loadLocaleCatalog(code) as Record<TKey, string>] as const)));
const tOf = (locale: Locale): TFn => (key, vars) => interpolate(catalogs.get(locale)![key], vars);

test.each([...NATIVE_RECOVERY_CODES])("%s has its own text in every locale, with the same details and commands", code => {
  const recovery: NativeRecovery = { code, at: AT, path: PATH };
  const recoveryReason = nativeRecoveryReason(recovery);
  const texts = LOCALES.map(({ code: locale }) => {
    const text = recoveryText({ recovery, recoveryReason }, tOf(locale), locale)!;
    expect(text, locale).not.toMatch(/[{}]|undefined/);
    expect(text, locale).not.toContain(AT);
    expect(text.includes(PATH), locale).toBe(recoveryReason.includes(PATH));
    if (recoveryReason.includes(AT)) expect(text, locale).toContain(new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(AT)));
    for (const literal of ["ocx restore --set-aside-interrupted", "ocx restore", "ocx sync", "config.toml"]) {
      expect(text.includes(literal), `${locale}: ${literal}`).toBe(recoveryReason.includes(literal));
    }
    return text;
  });
  expect(new Set(texts).size).toBe(LOCALES.length);
});

test("a code from a newer server falls back to the server's text, and nothing interrupted has none", () => {
  const recovery = { code: "something-new" } as unknown as NativeRecovery;
  expect(recoveryText({ recovery, recoveryReason: "Newer reason." }, tOf("ko"), "ko")).toBe("Newer reason.");
  expect(recoveryText({}, tOf("ko"), "ko")).toBeNull();
});

test("a refusal about unreadable evidence names the client it is about", () => {
  const refusal = (clientId: string) => new NativeApiError(409, { error: "refused", code: "native_integration_refused", clientId, reason: "metadata_unreadable", message: "server text" } as never);
  expect(describeRefusal(tOf("en"), refusal("claude"), undefined, "/config")).toContain("Claude Code settings");
  expect(describeRefusal(tOf("en"), refusal("claude-desktop"), undefined, "/config")).toContain("Claude Desktop metadata at /config");
});
