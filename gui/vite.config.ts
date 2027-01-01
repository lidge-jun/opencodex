import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'
import { refreshDashboardCss } from './vite.css-refresh.ts'

// Bake the parent package version into the bundle as a fallback for moments when the runtime
// `/healthz` version is not reachable yet.
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
// The same commit scripts/update-contract.ts records for the server, so the dashboard can tell
// whether the running proxy is the build it came with. Docker builds without git and has none.
function buildCommit(): string | null {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null
  } catch {
    return null
  }
}
const proxyTarget = process.env.OPENCODEX_PROXY_TARGET
// Only pure static locale catalog/data files under src/i18n/ (the locale entries, their domain modules
// in locales/, native-main/ and the copy tables) are side-effect-free; stateful
// runtime modules (provider.tsx, translation-context.ts, loader.ts) keep default side-effect semantics.
const PURE_I18N_DATA_RE =
  /\/src\/i18n\/(?:catalogs|lab-translations|lab-en-overrides|en|de|fr|ko|zh|zh-TW|ru|ja|tr|vi|pt|es|[^/]+-(?:copy|labels|translations)|v2-pages\/[^/]+|native-main\/[^/]+|locales\/[^/]+\/[^/]+)\.ts$/

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), refreshDashboardCss()],
  // `@/` mirrors the registry blocks' import style (React Bits, Aceternity) so they drop in unchanged.
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  define: { __APP_VERSION__: JSON.stringify(version), __APP_BUILD_SHA__: JSON.stringify(buildCommit()) },
  build: {
    rolldownOptions: {
      treeshake: {
        // `src/i18n/translation-context.ts` re-exports `DICTS` from `catalogs.ts` for test compatibility;
        // marking only pure i18n data modules side-effect-free drops unused static locale
        // catalogs and emits the 11 non-English locales purely as lazy chunks.
        moduleSideEffects: (id) => !PURE_I18N_DATA_RE.test(id.replaceAll('\\', '/')),
      },
    },
  },
  /* [Decision Log]
  - 목적: 로컬 Vite GUI가 실행 중인 opencodex API를 same-origin으로 호출해 CORS 잡음 없이 실제 데이터를 보여준다.
  - 대안 분석: API 없이 정적 화면만 띄우면 기능 검증이 불가능하고, 별도 프록시 서버는 유지보수 대상이 늘며, Vite 내장 proxy는 개발 시에만 기존 서버를 재사용한다.
  - 선택 근거: 환경변수가 있을 때만 활성화되어 프로덕션 번들과 기본 개발 동작을 바꾸지 않고 로컬 통합 검증에 필요한 경로만 연결한다.
  */
  server: proxyTarget ? {
    proxy: {
      // Keep the original Host on forwarded requests: the backend mints loopback GUI
      // sessions bound to that origin, and /api session checks must see the same origin.
      '/opencodex-session': { target: proxyTarget, changeOrigin: false },
      '/api': { target: proxyTarget, changeOrigin: false },
      '/healthz': { target: proxyTarget, changeOrigin: false },
    },
  } : undefined,
})
