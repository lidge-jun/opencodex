// Source checkouts load workers from their original entrypoints. Standalone
// compilation supplies the bundled worker table through Bun's virtual files.
export const WORKER_BUNDLES: Record<string, string> = {};
