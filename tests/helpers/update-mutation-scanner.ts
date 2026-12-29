// Best-effort regression lint over known syntax patterns, not a security boundary
// or completeness proof. Runtime mutation guards enforce update authority.
import * as ts from "typescript/unstable/ast";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { repoPath } from "./repo-root";
import { updatePrimitiveAllowlist } from "./update-primitive-allowlist";
import { capabilityPolicy } from "./update-capability-policy";
import { standaloneUpdateCoreModules, standaloneUpdateCoreReview } from "./update-capability-policy";
import { updateProcessAllowlist } from "./update-process-allowlist";

const files = ["bin/ocx.mjs", "src/update/index.ts", "src/update/job.ts", "src/update/job-update-tray.ts",
  "src/update/job-supervised-restart.ts", "src/update/job-pinned-start.ts", "src/update/job-windows-restart.ts",
  "src/update/state-snapshot.mjs", "src/update/state-restore.mjs", "src/update/activation-journal.mjs", "src/update/lkg.mjs"];
const compact = (node: ts.Node) => node.getText().replace(/\s+/g, " ");

function isMutationEntryRefusal(node: ts.CallExpression): boolean {
  const statement = node.parent;
  if (!ts.isExpressionStatement(statement) || !ts.isBlock(statement.parent)) return false;
  const block = statement.parent, branch = block.parent;
  if (!ts.isIfStatement(branch) || branch.thenStatement !== block || branch.elseStatement
    || compact(branch.expression) !== "!entered.ok" || block.statements.length !== 2
    || block.statements[1] !== statement || compact(block.statements[0]) !== "releaseUpdateLease();"
    || compact(node) !== "process.exit(10)" || !ts.isBlock(branch.parent)) return false;
  const siblings = branch.parent.statements, index = siblings.indexOf(branch);
  if (index < 1) return false;
  const previous = siblings[index - 1];
  return ts.isVariableStatement(previous) && !!(previous.declarationList.flags & ts.NodeFlags.Const)
    && previous.declarationList.declarations.length === 1
    && compact(previous.declarationList.declarations[0]) === "entered = await session.enterMutation()";
}

export function updateModuleFiles(root = repoPath("src/update"), prefix = "src/update"): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? updateModuleFiles(join(root, entry.name), prefix + "/" + entry.name)
    : /\.(?:ts|mts|mjs|js)$/.test(entry.name) && !/\.d\.(?:ts|mts)$/.test(entry.name) ? [prefix + "/" + entry.name] : []).sort();
}

export function standaloneCoreReviewMatches(file: string, sourceText: string): boolean {
  const expected = standaloneUpdateCoreReview.get(file);
  return expected === undefined || createHash("sha256").update(sourceText).digest("hex") === expected;
}

// These exemptions support the known-pattern lint; they do not establish that
// all possible JavaScript capability acquisition or effect sites are covered.
const boundaryModules = new Set(["src/update/mutation-guard.mjs", "src/update/guarded-runtime-ops.ts", "src/update/guarded-tray-ops.ts"]);
const stateLeaves = new Set(["src/update/state-snapshot.mjs", "src/update/state-restore.mjs"]);
const statePrimitiveNames = new Set(["chmodSync", "closeSync", "existsSync", "fsyncSync", "lstatSync", "mkdirSync", "openSync",
  "readFileSync", "readdirSync", "renameSync", "rmSync", "rmdirSync", "statSync", "unlinkSync", "writeFileSync", "spawnSync"]);
/** Outside its import, a state primitive may only be the callee of a call, which stateCallAllowed then judges: an alias would escape that review. */
function isStatePrimitiveAlias(node: ts.Node, file: string): boolean {
  return stateLeaves.has(file) && ts.isIdentifier(node) && statePrimitiveNames.has(node.text)
    && !ts.isImportSpecifier(node.parent) && !(ts.isCallExpression(node.parent) && node.parent.expression === node);
}
function stateCallAllowed(node: ts.CallExpression, file: string): boolean {
  if (!stateLeaves.has(file) || !ts.isIdentifier(node.expression)) return false;
  const name = node.expression.text, context = contextOf(node);
  const allowedContexts = {
    "src/update/state-snapshot.mjs": {
      chmodSync: new Set(["writeExclusiveDurable", "writeReplaceDurable"]),
      closeSync: new Set(["syncDirectory", "writeExclusiveDurable", "writeReplaceDurable"]),
      existsSync: new Set(["createStateSnapshot", "settleRecordedSnapshot"]),
      fsyncSync: new Set(["syncDirectory", "writeExclusiveDurable", "writeReplaceDurable"]),
      lstatSync: new Set(["ensureRegular", "safeJoin", "applyWindowsPrivateAcl", "createStateSnapshot"]),
      mkdirSync: new Set(["createStateSnapshot"]),
      openSync: new Set(["syncDirectory", "writeExclusiveDurable", "writeReplaceDurable"]),
      readFileSync: new Set(["readReaderEvidence", "readExisting", "nextSequence", "readSnapshotManifest"]),
      readdirSync: new Set(["expandPattern", "nextSequence", "pruneSnapshots"]),
      renameSync: new Set(["writeExclusiveDurable", "writeReplaceDurable"]),
      rmSync: new Set(["discardSnapshot", "createStateSnapshot"]),
      rmdirSync: new Set(["pruneSnapshots"]),
      statSync: new Set(["applyWindowsPrivateAcl"]),
      writeFileSync: new Set(["writeExclusiveDurable", "writeReplaceDurable"]),
      spawnSync: new Set(["applyWindowsPrivateAcl"]),
    },
    "src/update/state-restore.mjs": {
      chmodSync: new Set(["writeAtomic"]),
      closeSync: new Set(["syncDirectory", "writeAtomic"]),
      existsSync: new Set(["preserveLive"]),
      fsyncSync: new Set(["syncDirectory", "writeAtomic"]),
      lstatSync: new Set(["safeJoin", "applyWindowsPrivateAcl", "readRegular", "interruptedSnapshot"]),
      readdirSync: new Set(["interruptedSnapshot"]),
      mkdirSync: new Set(["writeAtomic"]),
      openSync: new Set(["syncDirectory", "writeAtomic"]),
      readFileSync: new Set(["readRegular", "sourceEntry", "readCurrentManifest"]),
      renameSync: new Set(["writeAtomic"]),
      statSync: new Set(["applyWindowsPrivateAcl"]),
      unlinkSync: new Set(["restoreState"]),
      writeFileSync: new Set(["writeAtomic"]),
      spawnSync: new Set(["applyWindowsPrivateAcl"]),
    },
  }[file];
  if (!allowedContexts?.[name]?.has(context)) return false;
  const line = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
  const allowedLines = {
    "src/update/state-snapshot.mjs": {
      chmodSync: [95, 107], closeSync: [76, 98, 108], existsSync: [384, 588], fsyncSync: [72, 96, 107],
      lstatSync: [41, 54, 58, 189, 381], mkdirSync: [385, 413], openSync: [71, 91, 106],
      readFileSync: [172, 173, 258, 267, 497, 498, 499], readdirSync: [157, 266, 305],
      renameSync: [100, 109], rmSync: [285, 287, 288, 390, 462], rmdirSync: [315], statSync: [226],
      writeFileSync: [94, 107], spawnSync: [205, 212, 219],
    },
    "src/update/state-restore.mjs": {
      chmodSync: [174], closeSync: [102, 177], existsSync: [541], fsyncSync: [100, 176],
      lstatSync: [80, 84, 122, 188, 1181], readdirSync: [1182, 1197], mkdirSync: [168], openSync: [100, 171], readFileSync: [194],
      renameSync: [178], statSync: [159], unlinkSync: [1131], writeFileSync: [175],
      spawnSync: [138, 145, 152],
    },
  }[file]?.[name] ?? [];
  if (!allowedLines.includes(line)) return false;
  const exactCalls: Set<string> | undefined = {
    "src/update/state-snapshot.mjs": {
      chmodSync: new Set(["chmodSync(temp, mode & 0o7777)"]),
      mkdirSync: new Set(["mkdirSync(attemptDir, { recursive: true, mode: 0o700 })", "mkdirSync(dirname(target), { recursive: true, mode: 0o700 })"]),
      openSync: new Set(["openSync(path, \"r\")", "openSync(temp, \"wx\", mode)"]),
      rmSync: new Set(["rmSync(join(dir, SNAPSHOT_RECEIPT_FILENAME), { force: true })", "rmSync(join(dir, name), { recursive: true, force: true })", "rmSync(dir, { recursive: true, force: true })",
        "rmSync(attemptDir, { recursive: true, force: true })",
        "rmSync(join(attemptDir, \"files\"), { recursive: true, force: true })"]),
      rmdirSync: new Set(["rmdirSync(dir)"]),
      renameSync: new Set(["renameSync(temp, path)"]),
      spawnSync: new Set([
        "spawnSync(executable(name), args, { encoding: \"utf8\", timeout: remaining, windowsHide: true, stdio: [\"ignore\", \"pipe\", \"pipe\"] })",
        "spawnSync(executable(\"icacls.exe\"), [targetPath, \"/findsid\", `*${sid}`], { encoding: \"utf8\", timeout: remaining, windowsHide: true, stdio: [\"ignore\", \"pipe\", \"pipe\"] })",
        "spawnSync(executable(\"icacls.exe\"), [targetPath, \"/remove:g\", `*${sid}`], { encoding: \"utf8\", timeout: remaining, windowsHide: true, stdio: [\"ignore\", \"pipe\", \"pipe\"] })",
      ]),
      writeFileSync: new Set(["writeFileSync(fd, bytes)"]),
    },
    "src/update/state-restore.mjs": {
      chmodSync: new Set(["chmodSync(temp, mode & 0o7777)"]),
      mkdirSync: new Set(["mkdirSync(dirname(path), { recursive: true, mode: 0o700 })"]),
      openSync: new Set(["openSync(path, \"r\")", "openSync(temp, \"wx\", mode)"]),
      renameSync: new Set(["renameSync(temp, path)"]),
      unlinkSync: new Set(["unlinkSync(targetPath)"]),
      writeFileSync: new Set(["writeFileSync(fd, bytes)"]),
      spawnSync: new Set([
        "spawnSync(executable(name), args, { encoding: \"utf8\", timeout: remaining, windowsHide: true, stdio: [\"ignore\", \"pipe\", \"pipe\"] })",
        "spawnSync(executable(\"icacls.exe\"), [targetPath, \"/findsid\", `*${sid}`], { encoding: \"utf8\", timeout: remaining, windowsHide: true, stdio: [\"ignore\", \"pipe\", \"pipe\"] })",
        "spawnSync(executable(\"icacls.exe\"), [targetPath, \"/remove:g\", `*${sid}`], { encoding: \"utf8\", timeout: remaining, windowsHide: true, stdio: [\"ignore\", \"pipe\", \"pipe\"] })",
      ]),
    },
  }[file]?.[name];
  if (exactCalls && !exactCalls.has(compact(node))) return false;
  return true;
}
// Additional familiar legacy/injected helper references for regression detection.
const rawNames = new Set(["$", "spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "kill", "killProxy", "removePid", "removeRuntimePort",
  "fork", "Worker", "terminate", "write", "writeFile", "writeFileSync", "appendFile", "appendFileSync", "copyFile", "copyFileSync", "truncate", "truncateSync", "symlink", "symlinkSync", "link", "linkSync", "rmdir", "rmdirSync",
  "probeSpawn", "probeSpawnSync", "dropWindowsTcpRowsForLocalPort", "stopWindowsTray", "startWindowsTray", "stopWindows", "stopWinswService", "killWindowsSchedulerWrappers", "renameSync", "rmSync", "unlinkSync"]);
export function contextOf(node: ts.Node): string {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent)
    if (ts.isFunctionDeclaration(p) && p.name) return p.name.text;
  return "<module>";
}
// Pinned non-control operations and exact child cleanup are documented in the
// helper inventory. This table contains complete expressions and occurrence counts,
// not expression grammars or prefixes. Adding a row requires boundary review.
export const rawReferenceAllowlist = new Map([...updatePrimitiveAllowlist, ...updateProcessAllowlist.map(([key, reason]) => [key, reason] as const)]);
const occurrenceLimits = new Map([
  ...updateProcessAllowlist.map(([key, , count]) => [key, count] as const),
  ["src/update/async-check.ts:latestVersionAsync:child.kill()", 2],
  ["src/update/npm-install.mjs:runNpmInstall:child.kill()", 3],
  ["src/update/job-pinned-start.ts:spawnWorkerPinnedStart:closeSync(logFd)", 2],
  // #8906: the pnpm branch proves the installed owner, then queries the registry; npm/bun keep one call.
  ["src/update/orchestrated-entry.ts:<module>:probeSpawnSync", 3],
  // The attempt directory after a refused ACL, and the copies inside an attempt that was not completed.
  ["src/update/state-snapshot.mjs:createStateSnapshot:rmSync", 2],
]);
export function rawMutationViolations(source: ts.SourceFile | { text: string }, file: string): string[] {
  if (standaloneUpdateCoreModules.has(file)) {
    return standaloneCoreReviewMatches(file, source.text) ? [] : [`standalone core review digest mismatch for ${file}`];
  }
  if (!("forEachChild" in source)) throw new TypeError("full source AST required for non-standalone mutation scanning");
  const failures: string[] = [];
  const policy = capabilityPolicy(source, file);
  const seen = new Map<string, number>();
  const stateCallsSeen = new Map<string, number>();
  const allowed = (node: ts.Node) => {
    const key = file + ":" + contextOf(node) + ":" + compact(node);
    if (!rawReferenceAllowlist.has(key)) return false;
    const count = (seen.get(key) ?? 0) + 1; seen.set(key, count);
    if (count > (occurrenceLimits.get(key) ?? 1)) { failures.push("extra allowlisted capability occurrence: " + compact(node)); return false; }
    return true;
  };
  const visit = (node: ts.Node) => {
    if ([ts.SyntaxKind.TypeQuery, ts.SyntaxKind.TypeReference, ts.SyntaxKind.TypeLiteral, ts.SyntaxKind.InterfaceDeclaration, ts.SyntaxKind.TypeAliasDeclaration].includes(node.kind)) return;
    if (ts.isCallExpression(node) && file === "bin/ocx.mjs" && contextOf(node) === "runPackageManagerSelfUpdate"
      && compact(node.expression) === "process.exit" && node.pos > source.text.indexOf("const homePolicy")
      && (!node.arguments[0] || compact(node.arguments[0]) !== "1") && !isMutationEntryRefusal(node))
      failures.push("unguarded successful update exit: " + compact(node));
    if (ts.isCallExpression(node) && stateLeaves.has(file) && ts.isIdentifier(node.expression)
      && statePrimitiveNames.has(node.expression.text)) {
      const stateKey = file + ":" + contextOf(node) + ":" + node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + ":" + compact(node);
      const stateCount = (stateCallsSeen.get(stateKey) ?? 0) + 1;
      stateCallsSeen.set(stateKey, stateCount);
      if (!stateCallAllowed(node, file)) failures.push("unreviewed state primitive call: " + compact(node));
      else if (stateCount > 1) failures.push("extra state primitive occurrence: " + compact(node));
    }
    if (isStatePrimitiveAlias(node, file)) failures.push("state primitive used outside a call: " + compact(node.parent));
    // Dependency admission applies even to trusted primitive implementations and
    // exact legacy exemptions; an exemption cannot open a new import edge.
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const admission = policy.reason(node);
      if (admission === "unreviewed static dependency or binding") failures.push(admission + ": " + compact(node));
    }
    if (boundaryModules.has(file)) {
      if (policy.trustedRootSite(node)) return;
      if (policy.rootViolation(node)) failures.push("forbidden wrapper capability root: " + compact(node));
      node.forEachChild(visit); return;
    }
    if (allowed(node)) return;
    const capability = policy.reason(node);
    if (capability) failures.push(capability + ": " + compact(node));
    if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.isTypeOnly) {
      const module = node.moduleSpecifier.getText().slice(1,-1);
      if (/^(?:node:)?(?:child_process|process)$/.test(module) && !(stateLeaves.has(file) && compact(node).includes("spawnSync"))) failures.push("raw process import: " + compact(node));
      const bindings = node.importClause.namedBindings;
      if (module === "bun" && (node.importClause.name || bindings && ts.isNamespaceImport(bindings)))
        failures.push("raw Bun runtime import: " + compact(node));
      if (bindings && ts.isNamedImports(bindings)) for (const binding of bindings.elements) {
        if (/mutation-guard\.mjs$/.test(module) && /^probeSpawn(?:Sync)?$/.test(binding.name.text) && !binding.propertyName) continue;
        if (!binding.isTypeOnly && !stateLeaves.has(file) && (rawNames.has((binding.propertyName ?? binding.name).text) || ["rm", "unlink", "rename"].includes((binding.propertyName ?? binding.name).text)))
          failures.push("raw primitive import/alias: " + compact(node));
      }
      if (bindings && ts.isNamespaceImport(bindings) && /(?:^node:)?fs(?:\/promises)?$/.test(module))
        failures.push("raw filesystem namespace: " + compact(node));
      if (node.importClause.name && /(?:^node:)?fs(?:\/promises)?$/.test(module)) failures.push("raw filesystem default import: " + compact(node));
      return;
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly)
      if (/^["'](?:bun|(?:node:)?(?:child_process|process|fs(?:\/promises)?))["']$/.test(node.moduleSpecifier.getText())
        || !node.exportClause || ts.isNamedExports(node.exportClause) && node.exportClause.elements.some(e=>rawNames.has((e.propertyName ?? e.name).text))) failures.push("raw primitive re-export: " + compact(node));
    if (node.kind === ts.SyntaxKind.ImportEqualsDeclaration && /["'](?:bun|(?:node:)?(?:child_process|process|fs(?:\/promises)?))["']/.test(compact(node))) failures.push("raw primitive require import: " + compact(node));
    if (ts.isTaggedTemplateExpression(node)) failures.push("raw tagged-template execution: " + compact(node));
    if (ts.isCallExpression(node)) {
      const name = compact(node.expression), text = compact(node);
      if (name === "console.log" && /Updated|✅|[Pp]roxy is healthy/.test(text) || name === "updateJob" && text.includes('status: "succeeded"'))
        failures.push("unguarded success publication: " + text);
    }
    if (ts.isCallExpression(node) && ["require", "import"].includes(compact(node.expression)) && node.arguments.some(arg=>/^(?:["'])(?:bun|(?:node:)?(?:child_process|process|fs(?:\/promises)?))["']$/.test(compact(arg))))
      failures.push("raw primitive module load: " + compact(node));
    if (ts.isElementAccessExpression(node) && node.argumentExpression && ts.isStringLiteral(node.argumentExpression)
      && (rawNames.has(node.argumentExpression.text) || ["kill", "rm", "unlink", "rename"].includes(node.argumentExpression.text))) failures.push("computed raw primitive reference: " + compact(node));
    if (ts.isPropertyAccessExpression(node) && node.expression.kind !== ts.SyntaxKind.RegularExpressionLiteral
      && (["kill", "rm", "unlink", "rename", "rmSync", "unlinkSync", "renameSync"].includes(node.name.text) || rawNames.has(node.name.text)))
      failures.push("raw primitive reference: " + compact(node));
    if (ts.isIdentifier(node) && rawNames.has(node.text) && !(ts.isCallExpression(node.parent) && stateCallAllowed(node.parent, file))) {
      const parent=node.parent;
      const isName = ts.isPropertyAccessExpression(parent) && parent.name === node || ts.isPropertyAssignment(parent) && parent.name === node
        || ts.isFunctionDeclaration(parent) && parent.name === node || parent.kind === ts.SyntaxKind.Parameter && (parent as ts.ParameterDeclaration).name === node;
      if (!isName) failures.push("raw primitive reference: " + node.text);
    }
    if (ts.isIdentifier(node) && node.text === "process" && !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node)
      && !(ts.isTypeOfExpression(node.parent))) failures.push("raw process object reference: " + compact(node.parent));
    if (ts.isIdentifier(node) && node.text === "Bun" && !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node))
      failures.push("raw Bun object reference: " + compact(node.parent));
    node.forEachChild(visit);
  };
  visit(source); return failures;
}
export { files, compact };
