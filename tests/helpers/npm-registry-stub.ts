/**
 * What a stub npm needs for the updater's preparation: one combined registry answer, and a "package file" whose
 * bytes match the published sha512. The file only names its version, so the stub's own install branch decides
 * what the package contains.
 */
import { createHash } from "node:crypto";

const PREFIX = "fixture package ";
const answer = (version: string) => JSON.stringify({
  version, "dist.integrity": "sha512-" + createHash("sha512").update(PREFIX + version).digest("base64"), "dist.tarball": "http://127.0.0.1/" + version + ".tgz",
});

/** The "view" and "pack" branches of a shell stub that runs case "$1" in. */
export const npmStubCases = (version: string) => [
  '  view) case "$*" in',
  "    *dist.tarball*) echo '" + answer(version) + "' ;;",
  "    *dist.integrity*) echo 'sha512-YWJj' ;;",
  "    *) echo '" + version + "' ;;",
  "    esac ;;",
  "  pack) printf '%s' '" + PREFIX + version + "' > \"$4/package.tgz\" ;;",
].join("\n");

/**
 * The same for a CommonJS stub. stubRegistry(args, version) answers and returns true for the preparation's two
 * registry calls. stubVersion(args) is the version in the package file that npm was told to install.
 */
export const NPM_STUB_SOURCE = "const stubFs=require('node:fs'),stubBytes=v=>" + JSON.stringify(PREFIX) + "+v;"
  + "const stubRegistry=(a,v)=>{"
  + "if(a[0]==='view'&&a.includes('dist.tarball')){console.log(JSON.stringify({version:v,'dist.integrity':'sha512-'+require('node:crypto').createHash('sha512').update(stubBytes(v)).digest('base64'),'dist.tarball':'http://127.0.0.1/'+v+'.tgz'}));return true;}"
  + "if(a[0]==='pack'){stubFs.writeFileSync(require('node:path').join(a[a.indexOf('--pack-destination')+1],'package.tgz'),stubBytes(v));return true;}"
  + "return false;};"
  + "const stubVersion=a=>stubFs.readFileSync(a.at(-1),'utf8').slice(" + PREFIX.length + ");\n";
