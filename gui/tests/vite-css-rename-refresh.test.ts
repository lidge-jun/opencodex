import { afterEach, describe, expect, jest, test } from 'bun:test'
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer, normalizePath, type ViteDevServer } from 'vite'
import { SETTLE_MS } from '../vite.css-rename-refresh.ts'

const configFile = fileURLToPath(new URL('../vite.config.ts', import.meta.url))
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
// Outlast the plugin's replay timer, or a "no extra change" assertion passes before it fires.
const SETTLED_MS = SETTLE_MS + 60
const css = (color: string) => `.probe { --refresh-probe: ${color}; }\n`
let root: string | undefined
let vite: ViteDevServer | undefined

afterEach(async () => {
  jest.useRealTimers()
  try {
    await vite?.close()
  } finally {
    vite = undefined
    if (root) await rm(root, { recursive: true, force: true })
    root = undefined
  }
})

async function setup(watch?: ViteDevServer['config']['server']['watch']) {
  root = await mkdtemp(join(tmpdir(), 'ocx-css-refresh-'))
  const src = join(root, 'src')
  await mkdir(src)
  const imported = normalizePath(join(src, 'tokens.css'))
  await writeFile(join(src, 'styles.css'), '@import "./tokens.css";\n')
  await writeFile(imported, css('red'))
  await writeFile(join(src, 'unloaded.css'), css('red'))
  const server = vite = await createServer({
    root,
    configFile,
    cacheDir: join(root, 'vite-cache'),
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
    server: {
      middlewareMode: true,
      ws: false,
      ...(watch !== undefined ? { watch } : {}),
    },
  })
  const get = async () => (await server.transformRequest('/src/styles.css'))?.code ?? ''
  expect(await get()).toContain('--refresh-probe: red')
  return { server, get, imported, src, raw: isolateRaw(server.watcher) }
}

// The real replacement also fires native raw events, which would let a broken replay path pass.
function isolateRaw(watcher: ViteDevServer['watcher']) {
  const emit = watcher.emit
  watcher.emit = function (event, ...args) {
    return event === 'raw' ? false : emit.call(this, event, ...args)
  }
  return (...args: unknown[]) => emit.call(watcher, 'raw', ...args)
}

async function atomicReplace(file: string, color: string) {
  const temp = join(dirname(file), 'editor.tmp')
  await writeFile(temp, css(color))
  await rename(temp, file)
}

function replayDirectoryEvent(raw: ReturnType<typeof isolateRaw>, path: string) {
  raw('rename', basename(path), { watchedPath: dirname(path) })
}

async function waitForCss(get: () => Promise<string>, color: string) {
  let served = ''
  const deadline = Date.now() + 2_000
  do {
    served = await get()
    if (served.includes(`--refresh-probe: ${color}`)) return
    await delay(20)
  } while (Date.now() < deadline)
  expect(served).toContain(`--refresh-probe: ${color}`)
}

describe('Vite imported CSS atomic saves', () => {
  test.each(['fs.watch', 'FSEvents'])('refreshes a loaded importer after a dropped %s notification', async backend => {
    const { server, get, imported, raw } = await setup()
    // Deterministic loss of the high-level watcher event. Still drive the real Vite config,
    // CSS plugin, transform cache, and a real replacement on disk.
    server.watcher.unwatch(imported)
    await atomicReplace(imported, 'blue')
    expect(await get()).toContain('--refresh-probe: red')
    if (backend === 'fs.watch') replayDirectoryEvent(raw, imported)
    else raw('moved', imported, { event: 'moved', type: 'file' })
    await waitForCss(get, 'blue')
  })

  test('does not double-send native updates or replay paths outside the loaded dashboard CSS', async () => {
    const { server, get, imported, src, raw } = await setup()
    const changes: string[] = []
    server.watcher.on('change', (path: string) => changes.push(path))
    server.watcher.unwatch(imported)

    await atomicReplace(imported, 'blue')
    server.watcher.emit('change', imported)
    replayDirectoryEvent(raw, imported)
    await waitForCss(get, 'blue')

    replayDirectoryEvent(raw, join(src, 'unloaded.css'))
    replayDirectoryEvent(raw, join(dirname(src), 'outside.css'))
    raw('rename', imported, { watchedPath: src })
    await delay(SETTLED_MS)
    expect(changes).toEqual([imported])

    await rm(imported)
    replayDirectoryEvent(raw, imported)
    await delay(SETTLED_MS)
    expect(changes).toEqual([imported])
  })

  test('gives the latest rename its own settle window before a normal change', async () => {
    const { server, get, imported, raw } = await setup()
    const changes: string[] = []
    server.watcher.on('change', (path: string) => changes.push(path))
    server.watcher.unwatch(imported)

    await atomicReplace(imported, 'blue')
    // Filesystem work between the renames must not use up the first settle window.
    jest.useFakeTimers()
    replayDirectoryEvent(raw, imported)
    jest.advanceTimersByTime(SETTLE_MS * 0.6)
    await atomicReplace(imported, 'green')
    replayDirectoryEvent(raw, imported)
    jest.advanceTimersByTime(SETTLE_MS * 0.6)
    expect(changes).toEqual([])
    server.watcher.emit('change', imported)
    jest.advanceTimersByTime(SETTLE_MS)
    expect(changes).toEqual([imported])
    jest.useRealTimers()
    await waitForCss(get, 'green')
  })

  test.each([
    ['watch disabled', null],
    ['custom ignore rules', { ignored: '**/tokens.css' }],
    ['custom atomic window', { atomic: 500 }],
    ['custom write stabilization', { awaitWriteFinish: { stabilityThreshold: 500 } }],
  ] satisfies [string, ViteDevServer['config']['server']['watch']][])('does not replay with %s', async (_name, watch) => {
    const { server, imported, raw } = await setup(watch)
    const changes: string[] = []
    server.watcher.on('change', (path: string) => changes.push(path))
    if (watch !== null) server.watcher.unwatch(imported)
    await atomicReplace(imported, 'blue')
    replayDirectoryEvent(raw, imported)
    await delay(SETTLED_MS)
    expect(changes).toEqual([])
  })

  test('handles an identical pathname across Vite restart without leaving the old watcher active', async () => {
    const { server, get, imported } = await setup()
    const oldWatcher = server.watcher
    const oldChanges: string[] = []
    const emit = oldWatcher.emit
    oldWatcher.emit = function (event, ...args) {
      if (event === 'change') oldChanges.push(args[0])
      return emit.call(this, event, ...args)
    }
    oldWatcher.unwatch(imported)
    await server.restart()
    expect(server.watcher).not.toBe(oldWatcher)
    expect(oldWatcher.listenerCount('raw')).toBe(0)
    expect(await get()).toContain('--refresh-probe: red')

    const rawAfterRestart = isolateRaw(server.watcher)
    server.watcher.unwatch(imported)
    await atomicReplace(imported, 'blue')
    expect(await get()).toContain('--refresh-probe: red')
    replayDirectoryEvent(rawAfterRestart, imported)
    await waitForCss(get, 'blue')
    expect(oldChanges).toEqual([])
  })

  test('refreshes a nested imported CSS file from a recursive fs.watch relative path', async () => {
    const { server, get, src, raw } = await setup()
    const nestedDir = join(src, 'nested')
    await mkdir(nestedDir)
    const nested = normalizePath(join(nestedDir, 'theme.css'))
    await writeFile(join(src, 'styles.css'), '@import "./nested/theme.css";\n')
    await writeFile(nested, css('green'))
    server.watcher.emit('change', normalizePath(join(src, 'styles.css')))
    await waitForCss(get, 'green')

    server.watcher.unwatch(nested)
    await atomicReplace(nested, 'blue')
    expect(await get()).toContain('--refresh-probe: green')
    raw('rename', 'nested/theme.css', { watchedPath: src })
    await waitForCss(get, 'blue')
  })

  test('clears pending fallback and raw-event listeners when Vite closes', async () => {
    const { server, imported, raw } = await setup()
    const changes: string[] = []
    // Instrument emission rather than a listener, since Chokidar itself detaches every listener.
    const emit = server.watcher.emit
    server.watcher.emit = function (event, ...args) {
      if (event === 'change') changes.push(args[0])
      return emit.call(this, event, ...args)
    }
    server.watcher.unwatch(imported)
    await atomicReplace(imported, 'blue')
    replayDirectoryEvent(raw, imported)
    await server.close()
    vite = undefined
    await delay(SETTLED_MS)
    expect(server.watcher.listenerCount('raw')).toBe(0)
    expect(changes).toEqual([])
  })
})
