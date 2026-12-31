// A status handle can block ReplaceIfExists even with share-delete. Queue the rename behind existing reads.
const filesInUse = new Map<string, { readers: Set<Promise<void>>; writer?: Promise<void> }>();
export async function withWindowsJobFileAccess<T>(path: string, mode: "read" | "publish", run: () => T | Promise<T>): Promise<T> {
  const key = path.toLowerCase();
  const file = filesInUse.get(key) ?? { readers: new Set<Promise<void>>(), writer: undefined };
  const priorWriter = file.writer;
  const activeReads = mode === "publish" ? [...file.readers] : [];
  const done = Promise.withResolvers<void>();
  if (mode === "publish") file.writer = done.promise;
  else file.readers.add(done.promise);
  filesInUse.set(key, file);
  try {
    if (priorWriter) await priorWriter;
    if (activeReads.length) await Promise.all(activeReads);
    return await run();
  } finally {
    file.readers.delete(done.promise);
    if (file.writer === done.promise) delete file.writer;
    if (!file.writer && !file.readers.size) filesInUse.delete(key);
    done.resolve();
  }
}
