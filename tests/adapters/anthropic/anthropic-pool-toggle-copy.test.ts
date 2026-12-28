/**
 * The Claude pool toggle must not claim ownership of 429 failover.
 *
 * #3495 made reactive 429 rotation presence-activated and non-disableable, which left this
 * toggle describing behaviour it no longer controls: the off position said "Uses only the
 * active Claude account", so an operator would read a rate limit as terminal and could switch
 * the EXPERIMENTAL pool on to buy failover they already had. That is the opposite of what the
 * conditions notice directly beneath it is for.
 *
 * These assertions are deliberately about meaning rather than exact wording: a locale may
 * rephrase freely, but no locale may reintroduce a failover promise into the enabled strings,
 * and every locale must still say something in the disabled string. Copy drift in one of ten
 * files is exactly how the original inconsistency survived.
 */
import { describe, expect, test } from "bun:test";
import { DICTS } from "../../../gui/src/i18n/catalogs";

const LOCALES = ["en", "de", "fr", "ja", "ko", "pt", "ru", "tr", "vi", "zh", "zh-TW"] as const;

function valueOf(locale: (typeof LOCALES)[number], key: string): string {
  const value = (DICTS[locale] as Record<string, string>)[key];
  expect(value, `${key} is missing for ${locale}`).toBeDefined();
  return value!;
}

describe("Claude account pool toggle copy", () => {
  test("no locale promises 429 failover in the ENABLED descriptions", () => {
    // "429" is the load-bearing token: every locale writes the status code as digits, including
    // the CJK and Cyrillic ones, so this catches a reintroduced promise without needing to know
    // the surrounding language. The flag buys sticky sessions and proactive selection only.
    for (const locale of LOCALES) {
      expect(valueOf(locale, "anthropicPool.enabledDesc"), locale).not.toContain("429");
      expect(valueOf(locale, "anthropicPool.enabledNoProactiveDesc"), locale).not.toContain("429");
      expect(valueOf(locale, "anthropicPool.enabledFillFirstDesc"), locale).not.toContain("429");
      expect(valueOf(locale, "anthropicPool.enabledFillFirstNoThresholdDesc"), locale).not.toContain("429");
      expect(valueOf(locale, "anthropicPool.enabledRoundRobinDesc"), locale).not.toContain("429");
    }
  });

  test("every locale still states what the OFF position actually means", () => {
    // The off position must keep describing the one-account-per-session behaviour it does own.
    // An empty or removed string would silently drop the explanation rather than fix it.
    for (const locale of LOCALES) {
      const disabled = valueOf(locale, "anthropicPool.disabledDesc");
      expect(disabled.length, locale).toBeGreaterThan(20);
    }
  });

  test("every locale says the OFF position still fails over on a 429", () => {
    // The source locale is the one a maintainer reads when deciding what the toggle means, so
    // it carries the full statement: a 429 still moves while the pool is off. Every locale
    // repeats the status code in the off description and in the failover detail line.
    for (const locale of LOCALES) {
      expect(valueOf(locale, "anthropicPool.disabledDesc"), locale).toContain("429");
      expect(valueOf(locale, "anthropicPool.detailsFailover"), locale).toContain("429");
    }
    const disabled = valueOf("en", "anthropicPool.disabledDesc");
    expect(disabled).toContain("Proactive account selection is off");
    expect(disabled).toContain("can still switch after a rate-limit response (429)");
  });

  test("the pool notice states its conditions without promising compliance", () => {
    // The notice replaced an alarm ("not battle-tested ... keep this off") that told operators
    // nothing they could act on. What replaces it must name the conditions the pool is meant
    // for and still say it is experimental and unendorsed -- softer wording, not a softer claim.
    const warning = valueOf("en", "anthropicPool.experimentalWarning");
    for (const claim of [
      "subscriptions you own or are authorized to use",
      "not endorsed by Anthropic",
      "remains experimental",
      "genuine Claude Code client",
      "a person supervising the session",
      "Anthropic's current terms",
      "may not add capacity",
    ]) expect(warning).toContain(claim);
    for (const banned of ["battle-tested", "Keep this off", "safe", "compliant", "guarantee"]) {
      expect(warning).not.toContain(banned);
    }
    // Every locale names the client and the vendor in the notice it renders.
    for (const locale of LOCALES) {
      const localized = valueOf(locale, "anthropicPool.experimentalWarning");
      expect(localized, locale).toContain("Claude Code");
      expect(localized, locale).toContain("Anthropic");
    }
  });
});
