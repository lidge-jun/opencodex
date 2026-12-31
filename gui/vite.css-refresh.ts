import { lstatSync } from 'node:fs'
import { basename, isAbsolute, resolve } from 'node:path'
import { normalizePath, type Plugin } from 'vite'

// Let Chokidar's default 100 ms atomic-save window finish before checking for a missed change.
const SETTLE_MS = 120
const MAX_TRACKED = 128

function version(file: string) {
  try {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (stat?.isFile()) return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
  } catch {
    // An unreadable path has no version we can report to Vite.
  }
}

function eventPath(event: string, name: string, watchedPath?: string) {
  if (typeof name !== 'string' || !name.endsWith('.css')) return
  if (isAbsolute(name)) {
    if (event === 'moved' || event === 'created' || event === 'modified') return name
    return
  }
  if (event !== 'rename' && event !== 'change') return
  if (typeof watchedPath !== 'string' || !isAbsolute(watchedPath)) return
  return basename(watchedPath) === name ? watchedPath : resolve(watchedPath, name)
}

export function refreshDashboardCss(): Plugin {
  let observeCss: ((id: string) => void) | undefined
  let dispose: (() => void) | undefined
  return {
    name: 'opencodex-css-refresh',
    apply: 'serve',
    transform: {
      order: 'post',
      filter: { id: /\.css(?:\?|$)/ },
      handler(_, id) {
        if (this.environment.name === 'client') observeCss?.(id)
      },
    },
    configureServer(server) {
      dispose?.()
      const watch = server.config.server.watch
      if (watch === null || watch?.ignored !== undefined || watch?.atomic !== undefined
        || watch?.awaitWriteFinish || watch?.usePolling) return

      const { watcher } = server
      const src = normalizePath(resolve(server.config.root, 'src')) + '/'
      const graph = server.environments.client.moduleGraph
      const tracked = (file: string) =>
        file.startsWith(src) && file.endsWith('.css') && !!graph.getModulesByFile(file)?.size
      const pending = new Map<string, ReturnType<typeof setTimeout>>()
      const observed = new Map<string, string>()
      const record = (path: string) => {
        if (!path.endsWith('.css')) return
        const file = normalizePath(resolve(server.config.root, path))
        if (!tracked(file)) return
        const stamp = version(file)
        if (!stamp) return
        const timer = pending.get(file)
        if (timer) {
          clearTimeout(timer)
          pending.delete(file)
        }
        observed.delete(file)
        if (observed.size >= MAX_TRACKED) observed.delete(observed.keys().next().value!)
        observed.set(file, stamp)
      }
      observeCss = id => {
        const module = graph.getModuleById(id)
        if (!module) return
        const initial = (file: string | null) => {
          if (file && !observed.has(file) && !pending.has(file)) record(file)
        }
        initial(module.file)
        for (const dependency of module.importedModules) initial(dependency.file)
      }
      const raw = (event: string, name: string, info?: { watchedPath?: string }) => {
        const path = eventPath(event, name, info?.watchedPath)
        if (!path) return
        const file = normalizePath(path)
        if (!tracked(file)) return
        // A long transform can delay a timer until the next save is already on disk.
        const handled = observed.get(file)
        if (handled && handled === version(file)) return
        const prior = pending.get(file)
        if (prior) clearTimeout(prior)
        else if (pending.size >= MAX_TRACKED) return
        const timer = setTimeout(() => {
          pending.delete(file)
          if (!tracked(file)) return
          const stamp = version(file)
          // A reload alone can serve the old transform. Let Vite invalidate its importers first.
          if (stamp && stamp !== observed.get(file)) watcher.emit('change', file)
        }, SETTLE_MS)
        timer.unref()
        pending.set(file, timer)
      }
      watcher.on('change', record)
      watcher.on('add', record)
      watcher.on('raw', raw)
      dispose = () => {
        watcher.off('change', record)
        watcher.off('add', record)
        watcher.off('raw', raw)
        for (const timer of pending.values()) clearTimeout(timer)
        observeCss = undefined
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
