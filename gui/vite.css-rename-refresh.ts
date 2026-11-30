import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { normalizePath, type Plugin } from 'vite'

// Chokidar's default atomic window is 100 ms and Vite can suppress rapid duplicate changes.
// Wait past that window so ordinary CSS change/add events settle before replaying a rename.
export const SETTLE_MS = 120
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

      const dashboardCss = (file: string) => file.startsWith(src) && file.endsWith('.css')
      const tracked = (file: string) => {
        const modules = graph.getModulesByFile(file)
        if (!modules?.size) return false
        if (dashboardCss(file)) return true
        if (!file.endsWith('.css')) return false
        // Vite can resolve a symlink to its external target during CSS compilation.
        // Only replay an external file-only dependency of loaded dashboard CSS.
        for (const module of modules) {
          if (module.id !== null) continue
          for (const importer of module.importers) {
            if (importer.file && dashboardCss(canonicalize(normalizePath(importer.file)))) return true
          }
        }
        return false
      }

      const realFile = (file: string): string | undefined => {
        try {
          return normalizePath(realpathSync(file))
        } catch {
          // Let the ordinary watcher handle missing targets.
        }
      }

      function* loadedPaths(file: string): Iterable<string> {
        if (!file.endsWith('.css')) return
        const target = realFile(file)
        const resolvedTarget = target ?? file
        if (tracked(file)) yield file
        if (target && target !== file && tracked(target)) yield target
        if (dashboardCss(file)) return
        // An alias can also have its own graph entry (e.g. preserveSymlinks).
        // File-only CSS dependencies have no entry in idToModuleMap.
        for (const key of graph.fileToModulesMap.keys()) {
          const loaded = normalizePath(key)
          if (loaded !== file && loaded !== target && dashboardCss(loaded)
            && realFile(loaded) === resolvedTarget && tracked(loaded)) yield loaded
        }
      }

      const observe = (file: string) => {
        const path = normalizePath(resolve(server.config.root, file))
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
        for (const file of loadedPaths(resolved)) {
          const previous = pending.get(file)
          if (previous) clearTimeout(previous)
          else if (pending.size >= MAX_TRACKED) continue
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
