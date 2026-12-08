/**
 * The preset totals in the docs must be recounted from the registry, not restated by hand.
 *
 * Eight pages carry the number and seven of them are translations, so a preset landing in the
 * registry updates the English guide and silently leaves the rest behind. That is exactly what
 * happened: the English guide reached 95 (79 key-based) while ja, ko, fr, ru, tr, zh-CN and
 * zh-TW — and every quickstart including the English one — still said 94 (78 key-based). Nothing
 * failed, because both numbers read as plausible and no check compared them to the registry.
 *
 * AGENTS.md calls this class out directly: prefer deriving a count from the thing it describes
 * over restating it. The catalog counts derive from PROVIDER_REGISTRY and wizard counts from deriveInitProviders(), so the next preset that
 * lands fails this test in every locale at once instead of drifting.
 *
 * Each page is anchored by a locale-specific fragment rather than a number, so a reworded
 * sentence fails loudly and asks to be re-anchored. That is the intended behavior: a sentence
 * nobody can locate is a sentence nobody is checking.
 */
import { describe, expect, test } from "bun:test";
import { deriveInitProviders } from "../../src/providers/derive";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { repoPath } from "../helpers/repo-root";

const TOTAL = PROVIDER_REGISTRY.length;
const INIT_PRESETS = deriveInitProviders().length;
const KEY_PRESETS = PROVIDER_REGISTRY.filter(entry => entry.authKind === "key").length;

/** Guides state the total and the key-based split on one line. */
const GUIDES = [
  { locale: "es", path: "docs-site/src/content/docs/es/guides/api-key-catalog.md", anchor: "preajustes integrados" },
  { locale: "en", path: "docs-site/src/content/docs/guides/api-key-catalog.md", anchor: "opencodex ships" },
  { locale: "ja", path: "docs-site/src/content/docs/ja/guides/providers.md", anchor: "組み込みプリセットが" },
  { locale: "ko", path: "docs-site/src/content/docs/ko/guides/providers.md", anchor: "빌트인 프리셋이" },
  { locale: "fr", path: "docs-site/src/content/docs/fr/guides/providers.md", anchor: "préréglages intégrés" },
  { locale: "ru", path: "docs-site/src/content/docs/ru/guides/providers.md", anchor: "встроенными пресетами" },
  { locale: "tr", path: "docs-site/src/content/docs/tr/guides/providers.md", anchor: "yerleşik önayar ile" },
  { locale: "zh-cn", path: "docs-site/src/content/docs/zh-cn/guides/providers.md", anchor: "个密钥预设" },
  { locale: "zh-tw", path: "docs-site/src/content/docs/zh-tw/guides/providers.md", anchor: "個 key-based" },
] as const;

/** Quickstarts count selectable wizard presets, excluding deprecated registry rows and custom. */
const QUICKSTARTS = [
  { locale: "es", path: "docs-site/src/content/docs/es/getting-started/quickstart.md", anchor: "preajustes integrados disponibles" },
  { locale: "en", path: "docs-site/src/content/docs/getting-started/quickstart.md", anchor: "selectable built-in presets" },
  { locale: "ja", path: "docs-site/src/content/docs/ja/getting-started/quickstart.md", anchor: "選択可能な組み込みプリセット" },
  { locale: "ko", path: "docs-site/src/content/docs/ko/getting-started/quickstart.md", anchor: "선택 가능한 내장 프리셋" },
  { locale: "fr", path: "docs-site/src/content/docs/fr/getting-started/quickstart.md", anchor: "préréglages intégrés sélectionnables" },
  { locale: "ru", path: "docs-site/src/content/docs/ru/getting-started/quickstart.md", anchor: "доступных встроенных пресетов" },
  { locale: "tr", path: "docs-site/src/content/docs/tr/getting-started/quickstart.md", anchor: "önayardan birini" },
  { locale: "zh-cn", path: "docs-site/src/content/docs/zh-cn/getting-started/quickstart.md", anchor: "个可选内置预设中选择一个" },
  { locale: "zh-tw", path: "docs-site/src/content/docs/zh-tw/getting-started/quickstart.md", anchor: "個可選內建預設中選擇一個" },
] as const;

const STRUCTURE = {
  path: "structure/ops/docs-and-release.md",
  anchor: "documented split is",
} as const;

async function anchoredLine(path: string, anchor: string): Promise<string> {
  const source = await Bun.file(repoPath(path)).text();
  const lines = source.split("\n").filter(line => line.includes(anchor));
  expect(lines.length, `${path} has no line containing "${anchor}"; re-anchor this check`).toBe(1);
  return lines[0]!;
}

describe("documented provider preset counts match the registry", () => {
  test("TRAE CN quickstart scopes empty-key setup to the manual custom provider", async () => {
    const page = await Bun.file(repoPath(QUICKSTARTS.find(row => row.locale === "en")!.path)).text();
    const note = page.match(/For \*\*TRAE CN\*\*[^\n]*(?:\n[^\n]+)*/)?.[0] ?? "";
    expect(note).toContain("select `custom` in step 1");
    expect(note).toContain("experimental `trae-cn` adapter");
    expect(note).toContain("Install and sign in to the official CLI first");
    expect(note).toContain("leave the custom provider’s API key empty");
    expect(note).toContain("[TRAE CN setup](/guides/trae-cn/)");
    expect(PROVIDER_REGISTRY.some(entry => entry.id === "trae-cn")).toBe(false);
    expect(deriveInitProviders().some(entry => entry.id === "trae-cn")).toBe(false);
  });

  const translatedTraeNotes: Record<string, string> = {
    es: "**TRAE CN** se configura manualmente seleccionando `custom` y el adaptador experimental `trae-cn`. Instala el CLI oficial, inicia sesión y deja vacía la clave de API del proveedor personalizado.",
    ja: "**TRAE CN** は `custom` を選び、実験的な `trae-cn` アダプターを手動で設定します。公式 CLI をインストールしてログインし、カスタムプロバイダーの API キーは空のままにしてください。",
    ko: "**TRAE CN**은 `custom`을 선택하고 실험적 `trae-cn` 어댑터를 수동으로 설정합니다. 공식 CLI를 설치하고 로그인한 후 사용자 지정 공급자의 API 키는 비워 두세요.",
    fr: "**TRAE CN** se configure manuellement en sélectionnant `custom` et l’adaptateur expérimental `trae-cn`. Installez le CLI officiel, connectez-vous et laissez vide la clé API du fournisseur personnalisé.",
    ru: "**TRAE CN** настраивается вручную через `custom` с экспериментальным адаптером `trae-cn`. Установите официальный CLI, войдите в аккаунт и оставьте API-ключ пользовательского провайдера пустым.",
    tr: "**TRAE CN**, `custom` seçilip deneysel `trae-cn` bağdaştırıcısı elle yapılandırılarak kullanılır. Resmi CLI uygulamasını yükleyip oturum açın ve özel sağlayıcının API anahtarını boş bırakın.",
    "zh-cn": "**TRAE CN** 需选择 `custom` 并手工配置实验性的 `trae-cn` adapter。请先安装官方 CLI 并登录，自定义提供方的 API 密钥留空。",
    "zh-tw": "**TRAE CN** 需選擇 `custom` 並手動設定實驗性的 `trae-cn` adapter。請先安裝官方 CLI 並登入，自訂提供者的 API 金鑰留空。",
  };
  for (const quickstart of QUICKSTARTS.filter(row => row.locale !== "en")) {
    test(`${quickstart.locale} quickstart gives manual custom-provider and CLI sign-in guidance`, async () => {
      const page = await Bun.file(repoPath(quickstart.path)).text();
      const note = page.split("\n").map(line => line.trim()).find(line => line.startsWith("**TRAE CN**")) ?? "";
      expect(note.startsWith(translatedTraeNotes[quickstart.locale]!)).toBe(true);
      expect(note).toContain("`custom`");
      expect(note).toContain("`trae-cn`");
      expect(note).toContain("(/guides/trae-cn/)");
    });
  }

  test("the registry is the only source of the numbers under test", () => {
    // A derived count that collapsed to zero would make every assertion below vacuous.
    expect(TOTAL).toBeGreaterThan(0);
    expect(INIT_PRESETS).toBeGreaterThan(0);
    expect(INIT_PRESETS).toBeLessThanOrEqual(TOTAL);
    expect(KEY_PRESETS).toBeGreaterThan(0);
    expect(KEY_PRESETS).toBeLessThanOrEqual(TOTAL);
  });

  for (const guide of GUIDES) {
    test(`${guide.locale} provider guide states ${TOTAL} presets and ${KEY_PRESETS} key-based`, async () => {
      const line = await anchoredLine(guide.path, guide.anchor);
      const counts = [...line.matchAll(/\d+/g)].map(match => Number(match[0]));
      expect(counts[0], `${guide.path} total`).toBe(TOTAL);
      expect(counts[1], `${guide.path} key-based split`).toBe(KEY_PRESETS);
    });
  }

  for (const quickstart of QUICKSTARTS) {
    test(`${quickstart.locale} quickstart states ${INIT_PRESETS} selectable presets`, async () => {
      const line = await anchoredLine(quickstart.path, quickstart.anchor);
      const prose = line.replace(/^\s*\d+[.)]\s+/, "");
      expect(Number(prose.match(/\d+/)?.[0]), `${quickstart.path} selectable presets`).toBe(INIT_PRESETS);
    });
  }

  test("the structure ops record carries the same split", async () => {
    const line = await anchoredLine(STRUCTURE.path, STRUCTURE.anchor);
    const counts = [...line.matchAll(/\d+/g)].map(match => Number(match[0]));
    expect(counts[0]).toBe(TOTAL);
    expect(counts[1]).toBe(KEY_PRESETS);
  });
});
