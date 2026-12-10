import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { resolveClassicOverlay } from './classic-overlay'

/*
 * The classic dashboard: the pre-redesign UI, built into dist/classic and served at /classic/.
 *
 * classic/src holds only the files the redesign changed, frozen at their pre-redesign content
 * (plus every old stylesheet, so CSS @import chains resolve inside the snapshot). Everything
 * else (API clients, hooks, locale catalogues, icons, pure helpers) is shared with src/, so the
 * classic UI keeps talking to the current proxy through the same code. The overlay plugin below
 * makes that work: an import resolves to the classic copy when one exists, otherwise to src/.
 */
const GUI = fileURLToPath(new URL('.', import.meta.url))
const SRC = join(GUI, 'src')

/** The parent package version, baked in as the fallback shown before /healthz answers. */
function packageVersion(): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const version = (parsed as { version?: unknown }).version
    return typeof version === 'string' ? version : '0.0.0'
  } catch (error) {
    throw new Error('classic dashboard build: cannot read ../package.json', { cause: error })
  }
}
const version = packageVersion()
const PURE_I18N_DATA_RE =
  /\/src\/i18n\/(?:catalogs|lab-translations|lab-en-overrides|en|de|fr|ko|zh|zh-TW|ru|ja|tr|vi|pt|es|[^/]+-(?:copy|labels|translations)|v2-pages\/[^/]+)\.ts$/

function classicOverlay(): Plugin {
  return {
    name: 'opencodex-classic-overlay',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      return resolveClassicOverlay(source, importer, (id, from) =>
        this.resolve(id, from, { ...options, skipSelf: true }))
    },
  }
}

export default defineConfig({
  root: join(GUI, 'classic'),
  base: '/classic/',
  // The favicon and logo are served from the dashboard root, which the main build fills.
  publicDir: false,
  plugins: [classicOverlay(), react()],
  define: { __APP_VERSION__: JSON.stringify(version) },
  build: {
    outDir: join(GUI, 'dist', 'classic'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 4096,
    rolldownOptions: {
      treeshake: {
        moduleSideEffects: (id) => !PURE_I18N_DATA_RE.test(id.replaceAll('\\', '/')),
      },
    },
  },
  resolve: { alias: { '@': SRC } },
})
