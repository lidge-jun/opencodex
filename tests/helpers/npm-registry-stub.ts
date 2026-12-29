/**
 * What a stub npm needs for the updater's preparation: one combined registry answer matching the
 * repository package manifest, and lockfile helpers that mirror npm's hidden lockfile receipt.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { repoPath } from "./repo-root";

const PREFIX = "fixture package ";
const repoManifest = JSON.parse(readFileSync(repoPath("package.json"), "utf8")) as {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  engines?: Record<string, string>;
  bin?: Record<string, string> | string;
};
const manifestFields = {
  ...(repoManifest.dependencies ? { dependencies: repoManifest.dependencies } : {}),
  ...(repoManifest.optionalDependencies ? { optionalDependencies: repoManifest.optionalDependencies } : {}),
  ...(repoManifest.engines ? { engines: repoManifest.engines } : {}),
  ...(repoManifest.bin ? { bin: repoManifest.bin } : {}),
};
const bunVersion = repoManifest.dependencies?.bun ?? "1.5.0";
const answer = (version: string) => JSON.stringify({
  version,
  "dist.integrity": "sha512-" + createHash("sha512").update(PREFIX + version).digest("base64"),
  "dist.tarball": "http://127.0.0.1/" + version + ".tgz",
  ...manifestFields,
});

/** The "view" and "rebuild" branches of a shell stub that runs case "$1" in. */
export const npmStubCases = (version: string) => [
  '  view) case "$*" in',
  "    *dist.tarball*) echo '" + answer(version) + "' ;;",
  "    *dist.integrity*) echo 'sha512-YWJj' ;;",
  "    *) echo '" + version + "' ;;",
  "    esac ;;",
  "  rebuild) exit 0 ;;",
].join("\n");

/** The "install" branch of a shell stub: uses --prefix when given or $PWD otherwise, copies source into node_modules/@bitkyc08/opencodex, and records .package-lock.json. */
export const npmStubInstallCase = (sourceDir: string) => [
  '  install) prefix="$PWD"; while [ "$#" -gt 0 ]; do if [ "$1" = "--prefix" ]; then prefix="$2"; break; fi; shift; done;',
  `    mkdir -p "$prefix/node_modules/@bitkyc08" && cp -R '${sourceDir}' "$prefix/node_modules/@bitkyc08/opencodex" && sed 's/}}$/,"node_modules\\/@bitkyc08\\/opencodex\\/node_modules\\/bun":{"version":"${bunVersion}","resolved":"http:\\/\\/127.0.0.1\\/bun.tgz"}}}/' "$prefix/package-lock.json" > "$prefix/node_modules/.package-lock.json" ;;`,
].join("\n");

/**
 * The same for a CommonJS stub. stubRegistry(args, version) answers and returns true for the
 * preparation's view query and post-verify bun rebuild. stubVersion(args) reads the pinned version
 * from stage package-lock.json. stubCommitLock(args) writes node_modules/.package-lock.json.
 */
export const NPM_STUB_SOURCE = "const stubFs=require('node:fs'),stubPath=require('node:path'),stubBytes=v=>" + JSON.stringify(PREFIX) + "+v,"
  + "stubManifest=" + JSON.stringify(manifestFields) + ",stubBunVer=" + JSON.stringify(bunVersion) + ";"
  + "const stubRegistry=(a,v)=>{"
  + "if(a[0]==='view'&&a.includes('dist.tarball')){console.log(JSON.stringify({version:v,'dist.integrity':'sha512-'+require('node:crypto').createHash('sha512').update(stubBytes(v)).digest('base64'),'dist.tarball':'http://127.0.0.1/'+v+'.tgz',...stubManifest}));return true;}"
  + "if(a[0]==='rebuild') return true;"
  + "return false;};"
  + "const stubPrefix=a=>{const i=a.indexOf('--prefix');return i>=0?a[i+1]:process.cwd();};"
  + "const stubVersion=a=>JSON.parse(stubFs.readFileSync(stubPath.join(stubPrefix(a),'package-lock.json'),'utf8')).packages['node_modules/@bitkyc08/opencodex'].version;"
  + "const stubCommitLock=a=>{const l=JSON.parse(stubFs.readFileSync(stubPath.join(stubPrefix(a),'package-lock.json'),'utf8'));l.packages['node_modules/@bitkyc08/opencodex/node_modules/bun']={version:stubBunVer,resolved:'http://127.0.0.1/bun.tgz'};stubFs.writeFileSync(stubPath.join(stubPrefix(a),'node_modules','.package-lock.json'),JSON.stringify(l));};\n";
