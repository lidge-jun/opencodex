// Advisory local build gate only. Never invoke a wrapper, change config or delete files.
import { statfsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const GiB = 1024 ** 3;
export function diskStatus(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) throw new Error('Invalid free-space reading');
  if (bytes < 40 * GiB) return 'stop';
  if (bytes < 80 * GiB) return 'warn';
  return 'ok';
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  // Check the checkout volume, or an explicitly supplied existing build/cache directory.
  const dir = process.argv[2] ?? fileURLToPath(new URL('../', import.meta.url));
  try {
    const { bavail, bsize } = statfsSync(dir);
    const free = bavail * bsize;
    const status = diskStatus(free);
    console.log('Rust build: %s GiB available (%s; stop below 40, warn below 80)',
      Math.floor(free / GiB), status);
    if (status === 'stop') process.exitCode = 1;
  } catch {
    console.error('Cannot measure free space. Check the build volume before retrying.');
    process.exitCode = 1;
  }
}
