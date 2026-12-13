import { existsSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const GUI = fileURLToPath(new URL('.', import.meta.url))
const SRC = join(GUI, 'src')
const CLASSIC_SRC = join(GUI, 'classic', 'src')

const inside = (root: string, path: string) => {
  const rel = relative(root, path)
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep) ? rel : null
}

type Resolved = { id: string; external?: unknown }

export async function resolveClassicOverlay<T extends Resolved>(
  source: string,
  importer: string | undefined,
  resolve: (source: string, importer: string) => Promise<T | null>,
): Promise<T | null> {
  if (!importer || source.startsWith('\0') || !(source.startsWith('.') || source.startsWith('/'))) return null
  const importerPath = importer.split('?')[0]!
  // A classic file resolves its relative imports as if it still sat in src/.
  const fromClassic = inside(CLASSIC_SRC, importerPath)
  const asImporter = fromClassic ? join(SRC, fromClassic) : importerPath
  const resolved = await resolve(source, asImporter)
  if (!resolved || resolved.external) return resolved
  const [file, query = ''] = resolved.id.split('?')
  const rel = inside(SRC, file!)
  if (!rel) return resolved
  const classic = join(CLASSIC_SRC, rel)
  return existsSync(classic) ? { ...resolved, id: query ? `${classic}?${query}` : classic } : resolved
}
