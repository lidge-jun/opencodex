import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { normalizePath, type Plugin } from 'vite'

// Chokidar's default atomic window is 100 ms and Vite can suppress rapid duplicate changes.
// Wait past that window so ordinary CSS change/add events settle before replaying a rename.
const SETTLE_MS = 120
const MAX_TRACKED = 128

function fileIdentity(file: string): string | undefined {
  try {
    const info = statSync(file, { bigint: true })
    if (info.isFile()) return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
  } catch {
    // A deletion or an inaccessible file still belongs to Vite's ordinary watcher.
  }
}

/** Refresh only dashboard CSS already loaded by Vite, not every file the OS watcher sees. */
export function refreshReplacedDashboardCss(): Plugin {
  let dispose: (() => void) | undefined
  return {
    name: 'opencodex-css-rename-refresh',
    apply: 'serve',
    configureServer(server) {
      dispose?.()
      dispose = undefined
      const watch = server.config.server.watch
      // A custom atomic window owns rename coalescing; our fixed delay must not preempt it.
      if (watch === null || watch?.ignored !== undefined || watch?.awaitWriteFinish
        || watch?.atomic !== undefined) return

      const { watcher } = server
      const srcDir = resolve(server.config.root, 'src')
      const src = normalizePath(srcDir) + '/'
      let realSrc: string | undefined
      try {
        const resolved = normalizePath(realpathSync(srcDir)) + '/'
        if (resolved !== src) realSrc = resolved
      } catch {
        // Ignore missing/unresolvable src directories; logical path matching still applies.
      }
      const canonicalize = (file: string) =>
        realSrc && file.startsWith(realSrc) ? src + file.slice(realSrc.length) : file
      const graph = server.environments.client.moduleGraph
      const pending = new Map<string, ReturnType<typeof setTimeout>>()
      const observed = new Map<string, string>()

      const tracked = (file: string) =>
        file.startsWith(src) && file.endsWith('.css') && !!graph.getModulesByFile(file)?.size

      // FSEvents reports the real target of a symlinked CSS file, which lives outside `src`.
      // Map it back to the logical module Vite loaded so the suppressed rename is not dropped.
      // `@import`-only CSS is a file-only node, absent from `idToModuleMap`, so scan the file map.
      const logicalImported = (file: string): string | undefined => {
        if (file.startsWith(src)) return undefined
        for (const key of graph.fileToModulesMap.keys()) {
          const loaded = normalizePath(key)
          if (!loaded.startsWith(src) || !loaded.endsWith('.css')) continue
          try {
            if (normalizePath(realpathSync(loaded)) === file) return loaded
          } catch {
            // A missing target cannot match; its own watcher event handles the deletion.
          }
        }
      }

      const observe = (file: string) => {
        const path = canonicalize(normalizePath(resolve(server.config.root, file)))
        if (!tracked(path)) return
        const identity = fileIdentity(path)
        if (identity === undefined) return
        observed.delete(path)
        if (observed.size >= MAX_TRACKED) observed.delete(observed.keys().next().value!)
        observed.set(path, identity)
      }

      const raw = (event: string, name: string, info: { watchedPath?: string } | undefined) => {
        if (typeof name !== 'string') return
        // Chokidar passes through fs.watch and optional Darwin FSEvents with different shapes.
        // Directory fs.watch events carry a relative path (basename or nested path under recursive
        // watch); file-watch events resolve to file.css/file.css and cannot match the module graph.
        const directory = info?.watchedPath
        const fromDirectory = event === 'rename' && name.length > 0 && !isAbsolute(name)
          && typeof directory === 'string' && isAbsolute(directory)
        const fromFSEvents = (event === 'moved' || event === 'created') && isAbsolute(name)
        if (!fromDirectory && !fromFSEvents) return
        const resolved = canonicalize(normalizePath(fromDirectory ? resolve(directory, name) : resolve(name)))
        const file = tracked(resolved) ? resolved : logicalImported(resolved)
        if (!file) return
        const previous = pending.get(file)
        if (previous) clearTimeout(previous)
        else if (pending.size >= MAX_TRACKED) return
        // A later rename may replace the inode again; let its normal event settle too.
        const timer = setTimeout(() => {
          pending.delete(file)
          if (!tracked(file)) return
          const identity = fileIdentity(file)
          if (identity === undefined || observed.get(file) === identity) return
          // Re-enter Vite's usual watchChange/module-invalidation/HMR path. A browser-only
          // reload would still be served the stale transformed CSS from the module graph.
          watcher.emit('change', file)
        }, SETTLE_MS)
        timer.unref()
        pending.set(file, timer)
      }

      watcher.on('change', observe)
      watcher.on('add', observe)
      watcher.on('raw', raw)
      dispose = () => {
        watcher.off('change', observe)
        watcher.off('add', observe)
        watcher.off('raw', raw)
        for (const timer of pending.values()) clearTimeout(timer)
        pending.clear()
        observed.clear()
      }
    },
    closeBundle() {
      dispose?.()
      dispose = undefined
    },
  }
}
