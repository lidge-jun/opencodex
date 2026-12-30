#!/usr/bin/env bun
/**
 * Render desktop app and tray icons from `src-tauri/icons/icon.svg` and `tray/icon.svg`.
 * Use `--check` to verify committed icons match the SVG sources.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildIco, render as renderSvg } from "../../scripts/lib/icon-render";

const desktopDir = dirname(dirname(fileURLToPath(import.meta.url)));
const iconsDir = join(desktopDir, "src-tauri", "icons");
const source = join(iconsDir, "icon.svg");

/** Square PNGs Tauri and the Windows store manifests reference, by output filename. */
const PNG_SIZES: Record<string, number> = {
  "32x32.png": 32,
  "64x64.png": 64,
  "128x128.png": 128,
  "128x128@2x.png": 256,
  "icon.png": 512,
  "Square30x30Logo.png": 30,
  "Square44x44Logo.png": 44,
  "Square71x71Logo.png": 71,
  "Square89x89Logo.png": 89,
  "Square107x107Logo.png": 107,
  "Square142x142Logo.png": 142,
  "Square150x150Logo.png": 150,
  "Square284x284Logo.png": 284,
  "Square310x310Logo.png": 310,
  "StoreLogo.png": 50,
};

/** Sizes an .icns carries, as iconutil names them. */
const ICNS_ENTRIES: Array<{ name: string; size: number }> = [
  { name: "icon_16x16.png", size: 16 },
  { name: "icon_16x16@2x.png", size: 32 },
  { name: "icon_32x32.png", size: 32 },
  { name: "icon_32x32@2x.png", size: 64 },
  { name: "icon_128x128.png", size: 128 },
  { name: "icon_128x128@2x.png", size: 256 },
  { name: "icon_256x256.png", size: 256 },
  { name: "icon_256x256@2x.png", size: 512 },
  { name: "icon_512x512.png", size: 512 },
  { name: "icon_512x512@2x.png", size: 1024 },
];

/** Sizes packed into the .ico, which stores each one as an embedded PNG. */
const ICO_SIZES = [16, 32, 48, 64, 128, 256];

/** Menu bar template icon (alpha-only, 44px = 22pt @2x) and dotted update variant. */
const TRAY_OUTPUT = "tray/icon.png";
const TRAY_SIZE = 44;
const traySource = join(iconsDir, "tray", "icon.svg");
const DOTTED_TRAY_OUTPUT = "tray/icon-update.png";
/** Bottom-right badge, in the coordinates of tray/icon.svg's viewBox. */
const DOTTED_TRAY_SVG = '<g id="update-dot"><circle cx="861" cy="806" r="118" fill="#ffffff"/><circle cx="861" cy="806" r="83" fill="#2f81f7"/></g>';

/** Strip backdrop corner radius for .icns; macOS applies its own icon mask. */
function fullBleedSource(target: string): string {
  const base = readFileSync(source, "utf8");
  const square = base.replace(/(<rect id="backdrop"[^>]*?) rx="\d+"/, "$1");
  if (square === base) throw new Error("icon.svg has no rounded backdrop to square off");
  const out = join(target, ".icon-full-bleed.svg");
  writeFileSync(out, square);
  return out;
}

function renderDottedTray(target: string): void {
  const dottedSvg = join(target, ".tray-update.svg");
  const base = readFileSync(traySource, "utf8");
  if (!base.includes("</svg>")) throw new Error("tray icon source is not SVG");
  writeFileSync(dottedSvg, base.replace("</svg>", DOTTED_TRAY_SVG + "</svg>"));
  try { render(TRAY_SIZE, join(target, DOTTED_TRAY_OUTPUT), dottedSvg); }
  finally { rmSync(dottedSvg, { force: true }); }
}

/** Render at `size` from `from`, defaulting to the app icon vector. */
function render(size: number, out: string, from: string = source): void {
  renderSvg(size, out, from);
}

/** Render all icons into `target` and report whether `iconutil` (.icns) was skipped. */
function generateInto(target: string): { produced: string[]; icnsSkipped: boolean } {
  mkdirSync(target, { recursive: true });
  const produced: string[] = [];
  for (const [name, size] of Object.entries(PNG_SIZES)) {
    render(size, join(target, name));
    produced.push(name);
  }

  const iconset = join(target, "icon.iconset");
  mkdirSync(iconset, { recursive: true });
  const square = fullBleedSource(target);
  try { for (const entry of ICNS_ENTRIES) render(entry.size, join(iconset, entry.name), square); }
  finally { rmSync(square, { force: true }); }
  const icns = spawnSync("iconutil", ["-c", "icns", iconset, "-o", join(target, "icon.icns")]);
  const icnsSkipped = icns.status !== 0;
  if (!icnsSkipped) produced.push("icon.icns");
  rmSync(iconset, { recursive: true, force: true });

  const icoParts: Array<{ size: number; bytes: Buffer }> = [];
  for (const size of ICO_SIZES) {
    const scratch = join(target, `.ico-${size}.png`);
    render(size, scratch);
    icoParts.push({ size, bytes: readFileSync(scratch) });
    rmSync(scratch, { force: true });
  }
  writeFileSync(join(target, "icon.ico"), buildIco(icoParts));
  produced.push("icon.ico");

  mkdirSync(join(target, "tray"), { recursive: true });
  render(TRAY_SIZE, join(target, TRAY_OUTPUT), traySource);
  produced.push(TRAY_OUTPUT);
  renderDottedTray(target);
  produced.push(DOTTED_TRAY_OUTPUT);

  return { produced, icnsSkipped };
}

function main(): number {
  if (!existsSync(source)) {
    console.error(`[icons] missing source: ${source}`);
    return 1;
  }
  if (!existsSync(traySource)) {
    console.error(`[icons] missing source: ${traySource}`);
    return 1;
  }
  const check = process.argv.includes("--check");
  if (!check) {
    // Render into scratch first so partial failures never corrupt committed icons.
    const scratch = mkdtempSync(join(tmpdir(), "ocx-icons-"));
    try {
      const { produced, icnsSkipped } = generateInto(scratch);
      if (icnsSkipped) {
        console.error("[icons] iconutil is unavailable here, so the .icns cannot be regenerated.");
        console.error("[icons] nothing was written; run this on a machine with iconutil.");
        return 1;
      }
      for (const name of produced) writeFileSync(join(iconsDir, name), readFileSync(join(scratch, name)));
      console.log(`[icons] regenerated ${produced.length} artifacts from ${source}`);
      return 0;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  const scratch = mkdtempSync(join(tmpdir(), "ocx-icons-"));
  try {
    const { produced, icnsSkipped } = generateInto(scratch);
    const drifted: string[] = [];
    for (const name of produced) {
      const fresh = join(scratch, name);
      const committed = join(iconsDir, name);
      if (!existsSync(committed) || !readFileSync(fresh).equals(readFileSync(committed))) {
        drifted.push(name);
      }
    }
    if (drifted.length > 0) {
      console.error(`[icons] these do not match their source: ${drifted.join(", ")}`);
      console.error("[icons] regenerate with: bun run icons");
      return 1;
    }
    console.log(`[icons] ${produced.length} generated icons match the source`);
    if (icnsSkipped) {
      console.error("[icons] iconutil is unavailable here, so icon.icns was NOT compared.");
      return 1;
    }
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

process.exit(main());
