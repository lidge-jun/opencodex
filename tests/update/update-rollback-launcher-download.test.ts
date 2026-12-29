import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NPM_STUB_SOURCE } from "../helpers/npm-registry-stub";
import { PKG, useRollbackProxy, type ProxyFixture } from "../helpers/update-rollback-proxy";

describe.skipIf(process.platform === "win32")("with real proxies", () => {
  let isolated: ProxyFixture["isolated"], scopeDir: string, live: string, staged: string, node: string;
  const { writePackage, versionOf, health, launch, serve, stopsIn } = useRollbackProxy(current => {
    ({ isolated, scopeDir, live, staged, node } = current);
  });

  test("a download that does not match the published checksum leaves the same proxy serving", async () => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    const pid = await serve("1.0.0"), npm = join(isolated.root, "fake-bin", "npm");
    const original = readFileSync(npm, "utf8");
    const patched = original.replace(
      ' > "$prefix/node_modules/.package-lock.json"',
      ' | sed "s/sha512-[A-Za-z0-9+\\/=]*/sha512-corrupt/" > "$prefix/node_modules/.package-lock.json"',
    );
    expect(patched).not.toBe(original);
    writeFileSync(npm, patched);
    const run = launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain("aborted before stopping the proxy (verify): the staged package did not record the registry's verified sha512");
    expect(stopsIn(run.output)).toBe(0);
    expect(await serve("1.0.0")).toBe(pid);
    expect(readdirSync(scopeDir)).toEqual(["opencodex"]);
  }, 120_000);

  test("a tag that moves after the download is prepared again before the only stop", async () => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    await serve("1.0.0");
    const asked = join(isolated.root, "asked");
    writeFileSync(join(isolated.root, "fake-bin", "npm"), "#!" + node + "\n" + NPM_STUB_SOURCE + [
      "const p=require('node:path'),a=process.argv.slice(2),asked=" + JSON.stringify(asked) + ",registry=" + JSON.stringify(staged) + ";",
      "if(a[0]==='view'&&a.includes('dist.tarball')) stubFs.appendFileSync(asked,'x');",
      "const count=stubFs.existsSync(asked)?stubFs.readFileSync(asked,'utf8').length:0,named=(a[1]??'').split('@').pop();",
      "const v=/^\\d/.test(named)?named:count>1?'2.1.0':'2.0.0';",
      "if(stubRegistry(a,v)) process.exit(0);",
      "if(a[0]==='config') console.log(" + JSON.stringify(join(isolated.root, "cache")) + ");",
      "else if(a[0]==='view') console.log(a.includes('dist.integrity')?'sha512-YWJj':v);",
      "else if(a[0]==='install'){const d=p.join(stubPrefix(a),'node_modules'," + JSON.stringify(PKG) + "),f=p.join(d,'package.json');",
      "stubFs.cpSync(registry,d,{recursive:true,mode:stubFs.constants.COPYFILE_FICLONE});",
      "stubFs.writeFileSync(f,JSON.stringify({...JSON.parse(stubFs.readFileSync(f,'utf8')),version:stubVersion(a)}));stubCommitLock(a);}",
      "else process.exit(1);",
    ].join("\n"));
    const run = launch("update");
    expect(run.status, run.output).toBe(0);
    expect(run.output).toContain("Preparing again: the registry now names version 2.1.0");
    expect(stopsIn(run.output)).toBe(1);
    expect(run.output.indexOf("Preparing again")).toBeLessThan(run.output.indexOf("Stopping the running proxy"));
    expect(versionOf(live)).toBe("2.1.0");
    expect((await health())?.version).toBe("2.1.0");
    expect(readdirSync(scopeDir).filter(name => name.startsWith(".ocx-staging-"))).toEqual([]);
  }, 120_000);
});
