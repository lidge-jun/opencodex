/**
 * Type-checks the classic dashboard through the exact overlay Vite uses at build time
 * (`gui/classic-overlay.ts`): every relative or `@/` import that resolves under `gui/src/`
 * is redirected to `gui/classic/src/` whenever a classic file exists at the same relative
 * path, and every classic file resolves missing relative imports against `gui/src/`.
 *
 * Root files are `gui/classic/src/**` plus `gui/src/vite-env.d.ts`, so TypeScript checks the
 * exact classic entry graph (including every shared `gui/src/` module reachable from classic)
 * without tripping over v2-only dead modules like `sidebar-nav.tsx` or `v2-usage/*`.
 */
import { existsSync } from "node:fs";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const GUI_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = join(GUI_DIR, "src");
const CLASSIC_SRC_DIR = join(GUI_DIR, "classic", "src");
const CLASSIC_TSCONFIG = join(GUI_DIR, "tsconfig.classic.json");

function toPosix(path: string): string {
  return path.replaceAll("\\", "/");
}

function inside(root: string, candidate: string): string | null {
  const rel = relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep) ? rel : null;
}

export interface ClassicTypecheckOptions {
  /** Optional in-memory file overrides (keyed by path relative to `gui/`, e.g. `classic/src/ui.tsx`). */
  virtualFiles?: Readonly<Record<string, string>>;
  /** Optional prior program from an earlier run to reuse unchanged SourceFile ASTs. */
  oldProgram?: ts.Program;
  /** Only for negative fixtures. Check the real importer without making it an extra root. */
  diagnosticTarget?: string;
}

export interface ClassicTypecheckResult {
  diagnostics: readonly ts.Diagnostic[];
  formatted: string;
  program?: ts.Program;
}

export function typecheckClassicDashboard(options: ClassicTypecheckOptions = {}): ClassicTypecheckResult {
  const virtualByAbs = new Map<string, string>();
  for (const [rel, content] of Object.entries(options.virtualFiles ?? {})) {
    virtualByAbs.set(normalize(resolve(GUI_DIR, rel)), content);
  }

  const configFile = ts.readConfigFile(CLASSIC_TSCONFIG, path => ts.sys.readFile(path));
  if (configFile.error) {
    return {
      diagnostics: [configFile.error],
      formatted: formatDiagnostics([configFile.error]),
    };
  }

  const parsed = ts.parseJsonConfigFileContent(
    configFile.config,
    ts.sys,
    GUI_DIR,
    undefined,
    CLASSIC_TSCONFIG,
  );
  if (parsed.errors.length > 0) {
    return {
      diagnostics: parsed.errors,
      formatted: formatDiagnostics(parsed.errors),
    };
  }

  const compilerOptions: ts.CompilerOptions = {
    ...parsed.options,
    noEmit: true,
    // Keep in-memory checks deterministic without touching incremental tsbuildinfo on disk.
    incremental: false,
    tsBuildInfoFile: undefined,
  };

  const baseHost = ts.createCompilerHost(compilerOptions);
  const fileExists = (fileName: string): boolean => {
    const abs = normalize(resolve(fileName));
    return virtualByAbs.has(abs) || baseHost.fileExists(fileName);
  };
  const readFile = (fileName: string): string | undefined => {
    const abs = normalize(resolve(fileName));
    if (virtualByAbs.has(abs)) return virtualByAbs.get(abs);
    return baseHost.readFile(fileName);
  };

  const moduleResolutionHost: ts.ModuleResolutionHost = {
    fileExists,
    readFile,
    directoryExists: baseHost.directoryExists?.bind(baseHost),
    getCurrentDirectory: () => GUI_DIR,
    getDirectories: baseHost.getDirectories?.bind(baseHost),
    realpath: baseHost.realpath?.bind(baseHost),
  };

  const cache = ts.createModuleResolutionCache(
    GUI_DIR,
    fileName => (baseHost.useCaseSensitiveFileNames() ? fileName : fileName.toLowerCase()),
    compilerOptions,
  );

  const remapToClassic = (resolved: ts.ResolvedModuleWithFailedLookupLocations): ts.ResolvedModuleWithFailedLookupLocations => {
    const mod = resolved.resolvedModule;
    if (!mod || mod.isExternalLibraryImport) return resolved;
    const resolvedAbs = normalize(resolve(mod.resolvedFileName));
    const rel = inside(SRC_DIR, resolvedAbs);
    if (!rel) return resolved;
    const classicAbs = join(CLASSIC_SRC_DIR, rel);
    if (!virtualByAbs.has(classicAbs) && !existsSync(classicAbs)) return resolved;
    return {
      ...resolved,
      resolvedModule: {
        ...mod,
        resolvedFileName: toPosix(classicAbs),
      },
    };
  };

  const resolveClassic = (specifier: string, containingFile: string): ts.ResolvedModuleWithFailedLookupLocations => {
    const containingAbs = normalize(resolve(containingFile));
    const fromClassic = inside(CLASSIC_SRC_DIR, containingAbs);

    // Classic files resolve relative imports as if they sat in `src/`, then overlay `classic/src/`
    // back on top when a classic copy exists — matching `resolveClassicOverlay` in `classic-overlay.ts`.
    if (fromClassic && (specifier.startsWith(".") || specifier.startsWith("/"))) {
      const direct = ts.resolveModuleName(specifier, containingFile, compilerOptions, moduleResolutionHost, cache);
      if (direct.resolvedModule) return remapToClassic(direct);
      const asShared = toPosix(join(SRC_DIR, fromClassic));
      const fallback = ts.resolveModuleName(specifier, asShared, compilerOptions, moduleResolutionHost, cache);
      return remapToClassic(fallback);
    }

    const standard = ts.resolveModuleName(specifier, containingFile, compilerOptions, moduleResolutionHost, cache);
    return remapToClassic(standard);
  };

  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists,
    readFile,
    getSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) {
      const abs = normalize(resolve(fileName));
      const virtual = virtualByAbs.get(abs);
      if (virtual !== undefined) {
        return ts.createSourceFile(fileName, virtual, languageVersionOrOptions);
      }
      const cached = options.oldProgram?.getSourceFile(fileName);
      if (cached) return cached;
      return baseHost.getSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
    },
    resolveModuleNameLiterals(moduleLiterals, containingFile) {
      return moduleLiterals.map(literal => resolveClassic(literal.text, containingFile));
    },
  };

  const rootNames = new Set(parsed.fileNames.map(file => normalize(resolve(file))));
  for (const abs of virtualByAbs.keys()) {
    if (inside(CLASSIC_SRC_DIR, abs)) rootNames.add(abs);
  }

  const program = ts.createProgram({
    rootNames: [...rootNames].map(toPosix),
    options: compilerOptions,
    host,
    oldProgram: options.oldProgram,
  });

  // The build and clean baseline always check the full graph. Each negative
  // fixture needs evidence at one consumer, and two more full passes exceeded
  // the 30 s CI test deadline. A disconnected consumer must fail the test.
  const target = options.diagnosticTarget;
  let source: ts.SourceFile | undefined;
  if (target !== undefined) {
    if (!virtualByAbs.size) throw new Error("A diagnostic target requires a virtual fixture");
    source = program.getSourceFile(toPosix(resolve(GUI_DIR, target)));
    if (!source) throw new Error(`Missing classic overlay diagnostic target: ${target}`);
  }
  const diagnostics = ts.getPreEmitDiagnostics(program, source);
  return {
    diagnostics,
    formatted: formatDiagnostics(diagnostics),
    program,
  };
}

function formatDiagnostics(diagnostics: readonly ts.Diagnostic[]): string {
  if (diagnostics.length === 0) return "";
  return ts.formatDiagnostics(diagnostics, {
    getCanonicalFileName: fileName => fileName,
    getCurrentDirectory: () => GUI_DIR,
    getNewLine: () => "\n",
  });
}

if (import.meta.main) {
  const result = typecheckClassicDashboard();
  if (result.diagnostics.length > 0) {
    process.stderr.write(result.formatted);
    process.stderr.write(`\nClassic dashboard typecheck failed with ${result.diagnostics.length} error(s).\n`);
    process.exit(1);
  }
  process.stdout.write("Classic dashboard typecheck passed (0 errors).\n");
}
