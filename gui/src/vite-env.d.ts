/// <reference types="vite/client" />

// Injected at build time by vite.config.ts `define` as the UI version fallback.
declare const __APP_VERSION__: string;
// The commit the bundle was built from; null when git or the repository is not there (Docker).
declare const __APP_BUILD_SHA__: string | null;
