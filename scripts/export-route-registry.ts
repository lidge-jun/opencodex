import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { MANAGEMENT_ROUTES } from "../src/server/management/route-registry";
import { distinctRoutes, scanPathConstantRoutes, scanRoutes } from "../tests/helpers/management-route-scan";
import { validateBackgroundJobsFiles } from "./lib/background-job-scan";
import { buildManagementRouteLedger } from "./lib/management-route-classifications";
import {
  routeKey,
  serializeManagementRouteLedger,
  validateManagementRouteLedger,
} from "./lib/management-route-ledger";

const REPO_ROOT = resolve(import.meta.dir, "..");
const LEDGER_REL = "contracts/management-routes.json";
const ALLOWED_MODES = new Set(["--check", "--write", "--ledger"]);

function routeCarryingFiles(repoRoot: string): string[] {
  const files = [
    "src/server/management-api.ts",
    "src/codex/auth-api/routes.ts",
    "src/codex/main-device-reauth-api.ts",
    "src/codex/native-profile-api.ts",
  ];
  for (const file of readdirSync(join(repoRoot, "src/server/management")).sort()) {
    if (file.endsWith(".ts") && file !== "route-registry.ts") {
      files.push(`src/server/management/${file}`);
    }
  }
  return files;
}

function scanAllManagementRoutePairs(repoRoot: string): Set<string> {
  const pairs = new Set<string>();
  for (const rel of routeCarryingFiles(repoRoot)) {
    const abs = join(repoRoot, rel);
    const scanned = distinctRoutes(scanRoutes(abs));
    if (scanned.unresolved.length > 0) {
      const sample = scanned.unresolved.map(item => `${rel}:${item.line} ${item.path}`).join(", ");
      throw new Error(`unresolved route methods: ${sample}`);
    }
    for (const pair of scanned.pairs) pairs.add(pair);
    for (const constantRoute of scanPathConstantRoutes(abs)) {
      pairs.add(routeKey(constantRoute.method, constantRoute.path));
    }
  }
  return pairs;
}

function checkCommittedContracts(repoRoot: string): number {
  const ledgerPath = join(repoRoot, LEDGER_REL);
  const rawText = readFileSync(ledgerPath, "utf8");
  const parsed = JSON.parse(rawText);
  const scannedPairs = scanAllManagementRoutePairs(repoRoot);
  const routeErrors = validateManagementRouteLedger(parsed, MANAGEMENT_ROUTES, { scannedPairs, repoRoot });
  const expectedText = serializeManagementRouteLedger(buildManagementRouteLedger(MANAGEMENT_ROUTES));
  if (rawText !== expectedText) {
    routeErrors.push(`${LEDGER_REL} is out of date; run: bun scripts/export-route-registry.ts --write`);
  }
  const jobResult = validateBackgroundJobsFiles(repoRoot);
  const allErrors = [...routeErrors, ...jobResult.errors];
  if (allErrors.length > 0) {
    for (const error of allErrors) console.error(`  - ${error}`);
    return 1;
  }
  return 0;
}

function parseMode(argv: readonly string[]): "raw" | "--check" | "--write" | "--ledger" {
  if (argv.length === 0) return "raw";
  if (argv.length === 1 && ALLOWED_MODES.has(argv[0]!)) {
    return argv[0] as "--check" | "--write" | "--ledger";
  }
  console.error(`unknown or conflicting arguments: ${argv.join(" ")} (expected no args, --check, --write, or --ledger)`);
  process.exit(1);
}

async function main(): Promise<void> {
  const mode = parseMode(process.argv.slice(2));
  if (mode === "--check") {
    process.exit(checkCommittedContracts(REPO_ROOT));
  }
  if (mode === "--write") {
    const ledger = buildManagementRouteLedger(MANAGEMENT_ROUTES);
    const scannedPairs = scanAllManagementRoutePairs(REPO_ROOT);
    const errors = validateManagementRouteLedger(ledger, MANAGEMENT_ROUTES, { scannedPairs, repoRoot: REPO_ROOT });
    if (errors.length > 0) {
      for (const error of errors) console.error(`  - ${error}`);
      process.exit(1);
    }
    const target = join(REPO_ROOT, LEDGER_REL);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, serializeManagementRouteLedger(ledger));
    return;
  }
  if (mode === "--ledger") {
    const ledger = buildManagementRouteLedger(MANAGEMENT_ROUTES);
    await Bun.write(Bun.stdout, serializeManagementRouteLedger(ledger));
    return;
  }
  // Keep declaration order and all exemption metadata. Redirect stdout to choose a destination.
  await Bun.write(Bun.stdout, JSON.stringify(MANAGEMENT_ROUTES, null, 2) + "\n");
}

if (import.meta.main) {
  await main();
}
