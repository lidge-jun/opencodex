import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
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
  return { server, get, imported, src }
}

async function atomicReplace(file: string, color: string) {
  const temp = join(dirname(file), 'editor.tmp')
  await writeFile(temp, css(color))
  await rename(temp, file)
}

function replayDirectoryEvent(server: ViteDevServer, path: string) {
  server.watcher.emit('raw', 'rename', basename(path), { watchedPath: dirname(path) })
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
    const { server, get, imported } = await setup()
    // Deterministic loss of the high-level watcher event. Still drive the real Vite config,
    // CSS plugin, transform cache, and a real replacement on disk.
    server.watcher.unwatch(imported)
    await atomicReplace(imported, 'blue')
    expect(await get()).toContain('--refresh-probe: red')
    if (backend === 'fs.watch') replayDirectoryEvent(server, imported)
    else server.watcher.emit('raw', 'moved', imported, { event: 'moved', type: 'file' })
    await waitForCss(get, 'blue')
  })

  test('does not double-send native updates or replay paths outside the loaded dashboard CSS', async () => {
    const { server, get, imported, src } = await setup()
    const changes: string[] = []
    server.watcher.on('change', (path: string) => changes.push(path))
    server.watcher.unwatch(imported)

    await atomicReplace(imported, 'blue')
    server.watcher.emit('change', imported)
    replayDirectoryEvent(server, imported)
    await waitForCss(get, 'blue')

    replayDirectoryEvent(server, join(src, 'unloaded.css'))
    replayDirectoryEvent(server, join(dirname(src), 'outside.css'))
    server.watcher.emit('raw', 'rename', imported, { watchedPath: src })
    await delay(SETTLED_MS)
    expect(changes).toEqual([imported])

    await rm(imported)
    replayDirectoryEvent(server, imported)
    await delay(SETTLED_MS)
    expect(changes).toEqual([imported])
  })

  test('gives the latest rename its own settle window before a normal change', async () => {
    const { server, get, imported } = await setup()
    const changes: string[] = []
    server.watcher.on('change', (path: string) => changes.push(path))
    server.watcher.unwatch(imported)

    await atomicReplace(imported, 'blue')
    replayDirectoryEvent(server, imported)
    await delay(SETTLE_MS * 0.6)
    await atomicReplace(imported, 'green')
    replayDirectoryEvent(server, imported)
    await delay(SETTLE_MS * 0.6)
    server.watcher.emit('change', imported)
    await waitForCss(get, 'green')
    await delay(SETTLED_MS)
    expect(changes).toEqual([imported])
  })

  test.each([
    ['watch disabled', null],
    ['custom ignore rules', { ignored: '**/tokens.css' }],
    ['custom atomic window', { atomic: 500 }],
    ['custom write stabilization', { awaitWriteFinish: { stabilityThreshold: 500 } }],
  ] satisfies [string, ViteDevServer['config']['server']['watch']][])('does not replay with %s', async (_name, watch) => {
    const { server, imported } = await setup(watch)
    const changes: string[] = []
    server.watcher.on('change', (path: string) => changes.push(path))
    if (watch !== null) server.watcher.unwatch(imported)
    await atomicReplace(imported, 'blue')
    replayDirectoryEvent(server, imported)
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

    server.watcher.unwatch(imported)
    await atomicReplace(imported, 'blue')
    expect(await get()).toContain('--refresh-probe: red')
    replayDirectoryEvent(server, imported)
    await waitForCss(get, 'blue')
    expect(oldChanges).toEqual([])
  })

  test('refreshes a nested imported CSS file from a recursive fs.watch relative path', async () => {
    const { server, get, src } = await setup()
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
    server.watcher.emit('raw', 'rename', 'nested/theme.css', { watchedPath: src })
    await waitForCss(get, 'blue')
  })

  test('clears pending fallback and raw-event listeners when Vite closes', async () => {
    const { server, imported } = await setup()
    const changes: string[] = []
    // Instrument emission rather than a listener, since Chokidar itself detaches every listener.
    const emit = server.watcher.emit
    server.watcher.emit = function (event, ...args) {
      if (event === 'change') changes.push(args[0])
      return emit.call(this, event, ...args)
    }
    server.watcher.unwatch(imported)
    await atomicReplace(imported, 'blue')
    replayDirectoryEvent(server, imported)
    await server.close()
    vite = undefined
    await delay(SETTLED_MS)
    expect(server.watcher.listenerCount('raw')).toBe(0)
    expect(changes).toEqual([])
  })

  test('refreshes imported CSS when FSEvents reports a realpath under a symlinked root', async () => {
    root = await mkdtemp(join(tmpdir(), 'ocx-css-refresh-'))
    const realRoot = join(root, 'real')
    const linkRoot = join(root, 'link')
    const realSrc = join(realRoot, 'src')
    await mkdir(realSrc, { recursive: true })
    await symlink(realRoot, linkRoot, 'dir')
    await writeFile(join(realSrc, 'styles.css'), '@import "./tokens.css";\n')
    await writeFile(join(realSrc, 'tokens.css'), css('red'))

    const server = vite = await createServer({
      root: linkRoot,
      configFile,
      cacheDir: join(root, 'vite-cache'),
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true, include: [] },
      server: {
        middlewareMode: true,
        ws: false,
      },
    })
    const get = async () => (await server.transformRequest('/src/styles.css'))?.code ?? ''
    expect(await get()).toContain('--refresh-probe: red')

    const logicalImported = normalizePath(join(linkRoot, 'src', 'tokens.css'))
    const realImported = normalizePath(await realpath(logicalImported))
    const changes: string[] = []
    server.watcher.on('change', (path: string) => {
      if (path.endsWith('.css')) changes.push(path)
    })
    server.watcher.unwatch(logicalImported)
    server.watcher.unwatch(realImported)
    await atomicReplace(realImported, 'blue')
    expect(await get()).toContain('--refresh-probe: red')
    server.watcher.emit('raw', 'moved', realImported, { event: 'moved', type: 'file' })
    await waitForCss(get, 'blue')

    const before = changes.length
    await atomicReplace(realImported, 'green')
    server.watcher.emit('change', logicalImported)
    server.watcher.emit('raw', 'moved', realImported, { event: 'moved', type: 'file' })
    await waitForCss(get, 'green')
    await delay(SETTLED_MS)
    expect(changes.slice(before)).toEqual([logicalImported])
  })

  test('refreshes a symlinked imported CSS file when its target is atomically replaced', async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ocx-css-refresh-')))
    const src = join(root, 'src')
    const external = join(root, 'external')
    await mkdir(src)
    await mkdir(external)
    const target = join(external, 'tokens.css')
    const imported = normalizePath(join(src, 'tokens.css'))
    await writeFile(target, css('red'))
    await symlink(target, imported)
    await writeFile(join(src, 'styles.css'), '@import "./tokens.css";\n')

    const server = vite = await createServer({
      root,
      configFile,
      cacheDir: join(root, 'vite-cache'),
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true, include: [] },
      server: {
        middlewareMode: true,
        ws: false,
      },
    })
    const get = async () => (await server.transformRequest('/src/styles.css'))?.code ?? ''
    expect(await get()).toContain('--refresh-probe: red')

    server.watcher.unwatch(imported)
    server.watcher.unwatch(target)
    await atomicReplace(target, 'blue')
    expect(await get()).toContain('--refresh-probe: red')
    replayDirectoryEvent(server, imported)
    await waitForCss(get, 'blue')
  })

  test.each(['moved', 'created'])('refreshes both importers on a real-target FSEvents %s', async event => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ocx-css-refresh-')))
    const src = join(root, 'src')
    const external = join(root, 'external')
    await mkdir(src)
    await mkdir(external)
    const target = join(external, 'tokens.css')
    const imported = normalizePath(join(src, 'tokens.css'))
    const otherLink = normalizePath(join(src, 'other-tokens.css'))
    const unrelated = normalizePath(join(external, 'not-dashboard.css'))
    const unrelatedTokens = normalizePath(join(external, 'not-dashboard-tokens.css'))
    await writeFile(target, css('red'))
    await symlink(target, imported)
    await symlink(target, otherLink)
    await writeFile(join(src, 'styles.css'), '@import "./tokens.css";\n')
    await writeFile(join(src, 'other.css'), '@import "./other-tokens.css";\n')
    await writeFile(unrelated, '@import "./not-dashboard-tokens.css";\n')
    await writeFile(unrelatedTokens, css('gray'))

    const server = vite = await createServer({
      root,
      configFile,
      cacheDir: join(root, 'vite-cache'),
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true, include: [] },
      server: {
        middlewareMode: true,
        ws: false,
      },
    })
    const get = (url: string) => async () => (await server.transformRequest(url))?.code ?? ''
    const main = get('/src/styles.css')
    const other = get('/src/other.css')
    const notDashboard = get('/external/not-dashboard.css')
    const realTarget = normalizePath(await realpath(target))
    const realUnrelatedTokens = normalizePath(await realpath(unrelatedTokens))
    expect(await main()).toContain('--refresh-probe: red')
    expect(await other()).toContain('--refresh-probe: red')
    expect(await notDashboard()).toContain('--refresh-probe: gray')

    const changes: string[] = []
    server.watcher.on('change', (path: string) => {
      if (path.endsWith('.css')) changes.push(path)
    })
    server.watcher.unwatch([imported, otherLink, target, realTarget, unrelatedTokens, realUnrelatedTokens])

    // A loaded, file-only CSS dependency of an external stylesheet is not dashboard CSS.
    await atomicReplace(unrelatedTokens, 'black')
    server.watcher.emit('raw', event, realUnrelatedTokens, { event, type: 'file' })
    await atomicReplace(target, 'blue')
    expect(await main()).toContain('--refresh-probe: red')
    expect(await other()).toContain('--refresh-probe: red')
    server.watcher.emit('raw', event, realTarget, { event, type: 'file' })
    server.watcher.emit('raw', event, realTarget, { event, type: 'file' })
    await waitForCss(main, 'blue')
    await waitForCss(other, 'blue')
    expect(await notDashboard()).toContain('--refresh-probe: gray')
    expect(changes).toEqual([realTarget])

    // The native notification already invalidated both importers: do not replay it.
    await atomicReplace(target, 'green')
    server.watcher.emit('change', realTarget)
    server.watcher.emit('raw', event, realTarget, { event, type: 'file' })
    await waitForCss(main, 'green')
    await waitForCss(other, 'green')
    await delay(SETTLED_MS)
    expect(changes).toEqual([realTarget, realTarget])
  })
})
