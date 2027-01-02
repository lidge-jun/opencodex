import { describe, expect, test } from "bun:test";
import themeCss from "../../src/design/theme.css" with { type: "text" };
import bridgeCss from "../../src/design/bridge.css" with { type: "text" };
import stylesCss from "../../src/styles.css" with { type: "text" };

type Rgba = readonly [number, number, number, number];
type ThemeMode = "light" | "dark";

function parseRootTokens(css: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of cleaned.matchAll(/:root\s*\{([^}]*)\}/g)) {
    const body = match[1] ?? "";
    for (const decl of body.split(";")) {
      const colon = decl.indexOf(":");
      if (colon < 0) continue;
      const name = decl.slice(0, colon).trim();
      const value = decl.slice(colon + 1).trim();
      if (name.startsWith("--") && value) tokens[name] = value;
    }
  }
  return tokens;
}

function splitTopLevelArgs(input: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      args.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  args.push(input.slice(start).trim());
  return args;
}

function resolveTokenValue(
  name: string,
  tokens: Readonly<Record<string, string>>,
  mode: ThemeMode,
  seen = new Set<string>(),
): string {
  if (seen.has(name)) throw new Error(`Cyclic CSS token: ${name}`);
  const raw = tokens[name];
  if (!raw) throw new Error(`Missing CSS token: ${name}`);
  seen.add(name);
  return resolveExpr(raw, tokens, mode, seen);
}

function resolveExpr(
  expr: string,
  tokens: Readonly<Record<string, string>>,
  mode: ThemeMode,
  seen: Set<string>,
): string {
  const trimmed = expr.trim();
  if (trimmed.startsWith("light-dark(") && trimmed.endsWith(")")) {
    const [light, dark] = splitTopLevelArgs(trimmed.slice("light-dark(".length, -1));
    if (!light || !dark) throw new Error(`Invalid light-dark(): ${trimmed}`);
    return resolveExpr(mode === "light" ? light : dark, tokens, mode, new Set(seen));
  }
  const varMatch = /^var\((--[A-Za-z0-9-]+)\)$/.exec(trimmed);
  if (varMatch) {
    return resolveTokenValue(varMatch[1]!, tokens, mode, new Set(seen));
  }
  return trimmed;
}

function parseColor(value: string): Rgba {
  const hexMatch = /^#([0-9a-f]{6})$/i.exec(value);
  if (hexMatch) {
    const hex = hexMatch[1]!;
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
      1,
    ];
  }
  const rgbaComma = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)$/i.exec(value);
  if (rgbaComma) {
    return [
      Number(rgbaComma[1]),
      Number(rgbaComma[2]),
      Number(rgbaComma[3]),
      rgbaComma[4] !== undefined ? Number(rgbaComma[4]) : 1,
    ];
  }
  const rgbSpace = /^rgba?\(\s*(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)(?:\s*\/\s*(\d+(?:\.\d+)?)(%?))?\s*\)$/i.exec(value);
  if (rgbSpace) {
    const rawAlpha = rgbSpace[4] !== undefined ? Number(rgbSpace[4]) : 1;
    const alpha = rgbSpace[5] === "%" ? rawAlpha / 100 : rawAlpha;
    return [Number(rgbSpace[1]), Number(rgbSpace[2]), Number(rgbSpace[3]), alpha];
  }
  throw new Error(`Unsupported color syntax: ${value}`);
}

function compositeOver(fg: Rgba, bg: Rgba): Rgba {
  const a = fg[3];
  return [
    fg[0] * a + bg[0] * (1 - a),
    fg[1] * a + bg[1] * (1 - a),
    fg[2] * a + bg[2] * (1 - a),
    1,
  ];
}

function relativeLuminance(color: Rgba): number {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(color[0]) + 0.7152 * channel(color[1]) + 0.0722 * channel(color[2]);
}

function contrastRatio(fg: Rgba, bg: Rgba): number {
  const opaqueBg = bg[3] < 1 ? compositeOver(bg, [255, 255, 255, 1]) : bg;
  const effectiveFg = fg[3] < 1 ? compositeOver(fg, opaqueBg) : fg;
  const l1 = relativeLuminance(effectiveFg);
  const l2 = relativeLuminance(opaqueBg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("WCAG 2.2 AA design-token contrast", () => {
  const v2Tokens = {
    ...parseRootTokens(stylesCss),
    ...parseRootTokens(themeCss),
    ...parseRootTokens(bridgeCss),
  };
  const v1Tokens = parseRootTokens(stylesCss);

  for (const mode of ["light", "dark"] as const) {
    test(`v2 text and semantic foregrounds meet 4.5:1 across all surfaces in ${mode} mode`, () => {
      const surfaces = ["--ocx-bg", "--ocx-surface", "--ocx-surface-2", "--ocx-raised", "--rail"] as const;
      const foregrounds = [
        "--ocx-fg",
        "--ocx-fg-muted",
        "--ocx-fg-subtle",
        "--faint",
        "--ocx-highlight",
        "--ocx-success",
        "--ocx-warning",
        "--ocx-danger",
      ] as const;

      const failures: string[] = [];
      for (const fgName of foregrounds) {
        const fg = parseColor(resolveTokenValue(fgName, v2Tokens, mode));
        for (const bgName of surfaces) {
          const bg = parseColor(resolveTokenValue(bgName, v2Tokens, mode));
          const ratio = contrastRatio(fg, bg);
          if (ratio < 4.5) {
            failures.push(`${mode} ${fgName} on ${bgName}: ${ratio.toFixed(2)}:1 (< 4.5:1)`);
          }
        }
      }
      expect(failures).toEqual([]);
    });

    test(`v2 button and soft status pill pairs meet 4.5:1 in ${mode} mode`, () => {
      const failures: string[] = [];
      const solidPairs = [
        ["--ocx-on-accent", "--ocx-accent"],
        ["--ocx-on-accent", "--ocx-danger"],
      ] as const;
      for (const [fgName, bgName] of solidPairs) {
        const ratio = contrastRatio(
          parseColor(resolveTokenValue(fgName, v2Tokens, mode)),
          parseColor(resolveTokenValue(bgName, v2Tokens, mode)),
        );
        if (ratio < 4.5) failures.push(`${mode} ${fgName} on ${bgName}: ${ratio.toFixed(2)}:1`);
      }

      const softPairs = [
        ["--ocx-highlight", "--ocx-highlight-soft"],
        ["--ocx-success", "--ocx-success-soft"],
        ["--ocx-warning", "--ocx-warning-soft"],
        ["--ocx-danger", "--ocx-danger-soft"],
      ] as const;
      const hosts = ["--ocx-bg", "--ocx-surface", "--ocx-surface-2"] as const;
      for (const [fgName, softName] of softPairs) {
        const fg = parseColor(resolveTokenValue(fgName, v2Tokens, mode));
        const soft = parseColor(resolveTokenValue(softName, v2Tokens, mode));
        for (const hostName of hosts) {
          const host = parseColor(resolveTokenValue(hostName, v2Tokens, mode));
          const effectiveBg = compositeOver(soft, host);
          const ratio = contrastRatio(fg, effectiveBg);
          if (ratio < 4.5) {
            failures.push(`${mode} ${fgName} on ${softName}/${hostName}: ${ratio.toFixed(2)}:1 (< 4.5:1)`);
          }
        }
      }
      expect(failures).toEqual([]);
    });

    test(`v2 focus indicators and UI control tokens meet 3:1 in ${mode} mode`, () => {
      const failures: string[] = [];
      const surfaces = ["--ocx-bg", "--ocx-surface", "--ocx-surface-2", "--rail"] as const;
      for (const ringName of ["--ocx-highlight", "--accent-ring"] as const) {
        const ring = parseColor(resolveTokenValue(ringName, v2Tokens, mode));
        for (const bgName of surfaces) {
          const bg = parseColor(resolveTokenValue(bgName, v2Tokens, mode));
          const ratio = contrastRatio(ring, bg);
          if (ratio < 3.0) failures.push(`${mode} ${ringName} on ${bgName}: ${ratio.toFixed(2)}:1 (< 3.0:1)`);
        }
      }

      const toggleOff = parseColor(resolveTokenValue("--toggle-off-bg", v2Tokens, mode));
      for (const bgName of ["--ocx-bg", "--ocx-surface", "--ocx-raised"] as const) {
        const bg = parseColor(resolveTokenValue(bgName, v2Tokens, mode));
        const ratio = contrastRatio(toggleOff, bg);
        if (ratio < 3.0) failures.push(`${mode} --toggle-off-bg on ${bgName}: ${ratio.toFixed(2)}:1 (< 3.0:1)`);
      }

      const toggleDot = parseColor(resolveTokenValue("--toggle-dot-color", v2Tokens, mode));
      const toggleOn = parseColor(resolveTokenValue("--toggle-on-bg", v2Tokens, mode));
      expect(contrastRatio(toggleDot, toggleOn)).toBeGreaterThanOrEqual(3.0);
      expect(failures).toEqual([]);
    });

    test(`v1 standalone tokens meet 4.5:1 text and 3:1 UI control contrast in ${mode} mode`, () => {
      const failures: string[] = [];
      const surfaces = ["--bg", "--surface", "--raised"] as const;
      for (const fgName of ["--text", "--muted", "--faint", "--green", "--amber", "--red", "--blue"] as const) {
        const fg = parseColor(resolveTokenValue(fgName, v1Tokens, mode));
        for (const bgName of surfaces) {
          const bg = parseColor(resolveTokenValue(bgName, v1Tokens, mode));
          const ratio = contrastRatio(fg, bg);
          if (ratio < 4.5) failures.push(`v1 ${mode} ${fgName} on ${bgName}: ${ratio.toFixed(2)}:1 (< 4.5:1)`);
        }
      }
      const accentRatio = contrastRatio(
        parseColor(resolveTokenValue("--accent-ink", v1Tokens, mode)),
        parseColor(resolveTokenValue("--accent", v1Tokens, mode)),
      );
      if (accentRatio < 4.5) failures.push(`v1 ${mode} --accent-ink on --accent: ${accentRatio.toFixed(2)}:1`);

      const toggleOff = parseColor(resolveTokenValue("--toggle-off-bg", v1Tokens, mode));
      const toggleOn = parseColor(resolveTokenValue("--toggle-on-bg", v1Tokens, mode));
      const toggleDot = parseColor(resolveTokenValue("--toggle-dot-color", v1Tokens, mode));
      const surface = parseColor(resolveTokenValue("--surface", v1Tokens, mode));
      if (contrastRatio(toggleOff, surface) < 3.0) {
        failures.push(`v1 ${mode} --toggle-off-bg on --surface: ${contrastRatio(toggleOff, surface).toFixed(2)}:1`);
      }
      if (contrastRatio(toggleDot, toggleOn) < 3.0) {
        failures.push(`v1 ${mode} --toggle-dot-color on --toggle-on-bg: ${contrastRatio(toggleDot, toggleOn).toFixed(2)}:1`);
      }
      if (contrastRatio(toggleDot, toggleOff) < 3.0) {
        failures.push(`v1 ${mode} --toggle-dot-color on --toggle-off-bg: ${contrastRatio(toggleDot, toggleOff).toFixed(2)}:1`);
      }

      const v1SoftPairs = [
        ["--green", "--green-soft"],
        ["--amber", "--amber-soft"],
        ["--red", "--red-soft"],
        ["--blue", "--blue-soft"],
      ] as const;
      for (const [fgName, softName] of v1SoftPairs) {
        const fg = parseColor(resolveTokenValue(fgName, v1Tokens, mode));
        const soft = parseColor(resolveTokenValue(softName, v1Tokens, mode));
        for (const hostName of surfaces) {
          const effectiveBg = compositeOver(soft, parseColor(resolveTokenValue(hostName, v1Tokens, mode)));
          const ratio = contrastRatio(fg, effectiveBg);
          if (ratio < 4.5) {
            failures.push(`v1 ${mode} ${fgName} on ${softName}/${hostName}: ${ratio.toFixed(2)}:1 (< 4.5:1)`);
          }
        }
      }
      expect(failures).toEqual([]);
    });
  }
});

describe("WCAG 2.2 AA reduced-motion support", () => {
  test("global and bridge stylesheets disable transitions and animations under prefers-reduced-motion: reduce", () => {
    expect(stylesCss).toMatch(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{\s*\*\s*\{[^}]*transition\s*:\s*none\s*!important[^}]*animation\s*:\s*none\s*!important/);
    const bridgeBlocks = [...bridgeCss.matchAll(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{([\s\S]*?)\n\}/g)];
    const bridgeInline = [...bridgeCss.matchAll(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{([^\n]+)\}/g)];
    const allBlocks = [...bridgeBlocks.map(m => m[1] ?? ""), ...bridgeInline.map(m => m[1] ?? "")];
    expect(allBlocks.length).toBeGreaterThanOrEqual(4);
    expect(allBlocks.some(block => /transition\s*:\s*none/.test(block))).toBe(true);
    expect(allBlocks.some(block => /animation\s*:\s*none/.test(block))).toBe(true);
  });
});
