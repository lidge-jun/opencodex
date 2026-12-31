/**
 * The container image as an operator runs it, without a Docker daemon: the real Dockerfile CMD and healthcheck,
 * and the command blocks of the guide with a stand-in for the docker client.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { credentialGrant } from "../../src/oauth/credential-protocol/grant";
import { credentialProviderPolicy } from "../../src/oauth/credential-protocol/provider-class";
import { retireCredentialGrant } from "../../src/oauth/credential-protocol/retired";
import { createCredentialRecord } from "../../src/oauth/credential-protocol/wal";
import { credentialGeneration } from "../../src/oauth/store";
import { stateManifestPath } from "../../src/state/manifest";
import { directLocalHttpFetch } from "../../src/server/direct-local-http";
import { createStateSnapshot } from "../../src/update/state-snapshot.mjs";
import { watchdogMs } from "../helpers/ci-watchdog";
import { CONFIG, fileHashes, imageId, recordFormats, SECRET_FILES, stageImage, writeFile } from "../helpers/container-state";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const DEADLINE = watchdogMs(30_000);
const dockerfile = readFileSync(repoPath("Dockerfile"), "utf8");
const compose = readFileSync(repoPath("compose.yaml"), "utf8");
const runtime = dockerfile.split(" AS runtime")[1]!;
/** The last CMD in exec form after an optional prefix. */
const execForm = (pattern: RegExp): string[] => JSON.parse(pattern.exec(runtime)![1]!);
const CMD = execForm(/^CMD (\[.*\])$/m);
const HEALTHCHECK = execForm(/^HEALTHCHECK [^\n]*\\\n\s+CMD (\[.*\])$/m);

const LOCALES = ["en", "es", "fr", "ja", "ko", "ru", "tr", "zh-cn", "zh-tw"];
const HEADING_ID = "upgrade-and-roll-back-the-container";
function guideSection(locale: string): string {
  const text = readFileSync(repoPath("docs-site/src/content/docs", locale === "en" ? "" : locale, "guides/remote-hub.md"), "utf8");
  const start = text.indexOf(locale === "en" ? "### Upgrade and roll back the container\n" : `<a id="${HEADING_ID}"></a>`);
  expect(start, locale).toBeGreaterThan(-1);
  const body = text.slice(text.indexOf("\n### ", start - 1) + 5);
  const end = body.search(/\n(?:#{2,3} |<a id=)/);
  return end < 0 ? body : body.slice(0, end);
}
const commandBlocks = (section: string): string[] => [...section.matchAll(/^```bash\n([\s\S]*?)\n```$/gm)].map(match => match[1]!);

describe("container image contract", () => {
  test("the state is prepared inside the server process, as the unprivileged user", () => {
    expect(CMD).toEqual(["bun", "--preload", "./docker/prepare-state.ts", "src/cli/index.ts", "start", "--port", "10100"]);
    expect(runtime.indexOf("USER bun")).toBeLessThan(runtime.indexOf("\nCMD "));
    expect(dockerfile).not.toContain("ENTRYPOINT");
    // Every changed input gives another id, including a change of only this file.
    const id = runtime.indexOf("RUN --mount=type=bind,source=Dockerfile,target=/tmp/Dockerfile");
    expect(id).toBeGreaterThan(runtime.lastIndexOf("\nCOPY "));
    expect(runtime.slice(id).split("\n")[0]).toContain('["cp", "/proc/sys/kernel/random/uuid", "docker/image-id"]');
    const ignored = readFileSync(repoPath(".dockerignore"), "utf8").split(/\r?\n/);
    expect(ignored).toContain("!Dockerfile");
    expect(dockerfile).not.toMatch(/^COPY .*Dockerfile/m);
  });

  test("Dockerfile and compose.yaml check the same thing", () => {
    const { healthcheck, restart } = (Bun.YAML.parse(compose) as { services: { hub: {
      healthcheck: { test: string[]; interval: string; timeout: string; start_period: string; retries: number }; restart: string;
    } } }).services.hub;
    expect(healthcheck.test).toEqual(["CMD", ...HEALTHCHECK]);
    const options = /^HEALTHCHECK (.*) \\$/m.exec(runtime)![1]!;
    expect(options).toBe(`--interval=${healthcheck.interval} --timeout=${healthcheck.timeout} --start-period=${healthcheck.start_period} --retries=${healthcheck.retries}`);
    expect(restart).toBe("unless-stopped");
  });

  test("nothing presents a restart as a rollback, in any language", () => {
    expect(compose).toContain("This is not a rollback");
    const notes = { en: "A restart is not a rollback", es: "Un reinicio no es una reversión", fr: "Un redémarrage n’est pas un retour arrière",
      ja: "再起動はロールバックではありません", ko: "재시작은 롤백이 아닙니다", ru: "Перезапуск не возвращает прежнюю версию",
      tr: "Yeniden başlatma geri alma değildir", "zh-cn": "重启不是回滚", "zh-tw": "重新啟動不是回復" } as Record<string, string>;
    for (const locale of LOCALES) {
      const section = guideSection(locale);
      expect(section, locale).toContain(`:::caution[${notes[locale]}]`);
      expect(section, locale).toContain("restart: unless-stopped");
    }
    for (const text of [dockerfile, compose, ...LOCALES.map(guideSection)]) expect(text).not.toMatch(/automatic(?:ally)? roll(?:s|ed)?[- ]?back/i);
  });

  test("every language has the same commands, and the backup comes first", () => {
    const blocks = commandBlocks(guideSection("en"));
    expect(blocks).toHaveLength(8);
    expect(blocks[0]).toContain("ocx-before-upgrade.tar");
    expect(blocks.findIndex(block => block.includes("docker compose build"))).toBe(1);
    for (const locale of LOCALES) expect(commandBlocks(guideSection(locale)), locale).toEqual(blocks);
  });
});

// The image runs on Linux, and the stand-in needs a POSIX shell.
describe.skipIf(process.platform === "win32")("container image at work", () => {
  let root = "";
  let home = "";
  let children: Bun.Subprocess[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ocx-container-run-"));
    // The volumes at the place where the image mounts them, below a stand-in for /home/bun.
    home = join(root, "bun/.opencodex");
    for (const directory of [home, join(root, "bun/.codex"), join(root, "images")]) mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFile(join(home, "config.json"), CONFIG);
    for (const [path, content] of Object.entries(SECRET_FILES)) if (path !== "child/link-key") writeFile(join(home, path), content);
    writeFile(join(home, "auth.json"), {});
    writeFile(join(home, "codex-accounts.json"), {});
    recordFormats(home, "2.99.0");
  });
  afterEach(async () => {
    for (const child of children) { child.kill("SIGKILL"); await child.exited; }
    children = [];
    removeTreeWithRetry(root);
  });

  const environment = () => ({
    HOME: join(root, "bun"), OPENCODEX_HOME: home, CODEX_HOME: join(root, "bun/.codex"), OCX_SERVICE: "1", NODE_ENV: "production",
    PATH: process.env.PATH ?? "", NO_PROXY: "127.0.0.1,localhost",
    // Otherwise Bun caches compiled files below HOME, which is read-only in the container.
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  });
  const freePort = async (): Promise<number> => {
    const reserved = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = reserved.port!;
    await reserved.stop(true);
    return port;
  };
  const withPort = (command: string[], port: number): string[] =>
    command.map((part, index) => index === 0 ? process.execPath : part.replaceAll("10100", String(port)));

  /** Run the CMD of the image until it serves or exits. */
  async function start(app: string) {
    const port = await freePort();
    const child = Bun.spawn(withPort(CMD, port), { cwd: app, env: environment(), stdout: "pipe", stderr: "pipe" });
    children.push(child);
    const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]).then(parts => parts.join(""));
    // The released port can belong to another fixture until this child binds and publishes its PID.
    const ownsListener = () => {
      try { return readFileSync(join(home, "ocx.pid"), "utf8").trim() === String(child.pid); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    };
    let served = false;
    const until = Date.now() + DEADLINE;
    while (!served && child.exitCode === null && Date.now() < until) {
      if (ownsListener()) {
        const response = await directLocalHttpFetch(`http://127.0.0.1:${port}/readyz`).catch(() => null);
        served = !!response?.ok && (await response.json()).pid === child.pid;
      }
      if (!served) await Bun.sleep(50);
    }
    return { port, served, async stop() { if (child.exitCode === null) child.kill("SIGTERM"); return { code: await child.exited, output: await output }; } };
  }
  const healthcheck = (port: number): number => Bun.spawnSync(withPort(HEALTHCHECK, port), { cwd: root, env: environment(), stderr: "ignore" }).exitCode;
  const snapshots = () => existsSync(join(home, "backups")) ? readdirSync(join(home, "backups")) : [];
  const readJson = (path: string) => JSON.parse(readFileSync(join(home, path), "utf8"));

  test("M10: it saves the state, serves, passes the healthcheck and keeps unknown fields over a restart", async () => {
    // What a newer image with compatible formats left behind.
    writeFile(join(home, "config.json"), { ...CONFIG, fieldOfTheNewImage: { kept: true } });
    const manifest = readJson("state-manifest.json");
    const unknownRow = { format: 1, minReader: 1, kind: "authoritative", rollback: "keep", note: "from the newer image" };
    writeFile(stateManifestPath(home), { ...manifest, stores: { ...manifest.stores, "future-store": unknownRow } });
    writeFile(join(home, "future-store.json"), { data: 1 });

    const app = stageImage(join(root, "images/previous"), imageId("1"));
    const first = await start(app);
    if (!first.served) throw new Error((await first.stop()).output);
    expect(healthcheck(first.port)).toBe(0);
    const saved = snapshots();
    expect(saved).toHaveLength(1);
    const record = readFileSync(join(home, "container-image.json"), "utf8");

    // A second container on the volume changes neither the record nor the snapshots.
    const second = await start(stageImage(join(root, "images/other"), imageId("2")));
    expect(second.served).toBe(false);
    const refused = await second.stop();
    expect(refused.code).toBe(1);
    expect(refused.output).toContain("already owns this OpenCodex home");
    expect(readFileSync(join(home, "container-image.json"), "utf8")).toBe(record);
    expect(snapshots()).toEqual(saved);

    const { output } = await first.stop();
    expect(output).toContain(`saved as ${saved[0]} before the first start of this image`);
    expect(healthcheck(first.port)).toBe(1);
    expect(readJson("config.json").fieldOfTheNewImage).toEqual({ kept: true });
    expect(readJson("state-manifest.json").stores["future-store"]).toEqual(unknownRow);
    expect(readJson("future-store.json")).toEqual({ data: 1 });

    // Also without the manifest. The server writes it again for the same home, or the copy could not be restored.
    const { homeId } = readJson("state-manifest.json");
    for (const lost of [false, true]) {
      if (lost) rmSync(stateManifestPath(home));
      const again = await start(app);
      expect(again.served).toBe(true);
      expect((await again.stop()).output).not.toContain("saved as");
      expect(snapshots()).toEqual(saved);
      expect(readJson("state-manifest.json").homeId).toBe(homeId);
    }
  }, 4 * DEADLINE);

  test("the healthcheck fails for an answer that is not this proxy", async () => {
    const answers = [() => new Response("ok"), () => Response.json({ status: "ok" }), () => Response.json({ status: "restart_required", service: "opencodex" }),
      () => Response.json({ status: "ok", service: "opencodex" }, { status: 503 })];
    for (const [index, fetch] of answers.entries()) {
      const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
      // A child that blocks this process could never be answered.
      const child = Bun.spawn(withPort(HEALTHCHECK, server.port!), { cwd: root, env: environment(), stderr: "ignore" });
      expect(await child.exited, String(index)).toBe(1);
      await server.stop(true);
    }
  }, DEADLINE);

  test("M12: it exits before the server starts and changes no file", async () => {
    recordFormats(home, "2.101.0", { "service-state": 3 });
    const before = fileHashes(join(root, "bun"), { locks: true });
    const { served, stop } = await start(stageImage(join(root, "images/previous"), imageId("1")));
    expect(served).toBe(false);
    const { code, output } = await stop();
    expect(code).toBe(1);
    expect(output).toContain("The hub was not started: version");
    expect(output).toContain("service-state is format 3 here");
    expect(output).toContain("Restarting this container does not go back to an earlier image or state.");
    expect(fileHashes(join(root, "bun"), { locks: true })).toEqual(before);
  }, 2 * DEADLINE);

  /**
   * Stand-in for the docker client: tags are files that name an image directory, and `compose run` executes the
   * command in that directory with /home/bun mapped to the stand-in volumes. `compose up` only records what would start.
   */
  function dockerClient(): { run(script: string): { code: number; output: string }; started(): string[] } {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "docker"), `#!/bin/bash
set -euo pipefail
images='${join(root, "images")}'
case "$1 $2" in
  # By tag, or by the id that "image inspect" prints.
  "image tag") if [ -d "$images/$3" ]; then printf '%s' "$3" > "$images/$4.tag"; else cp "$images/$3.tag" "$images/$4.tag"; fi ;;
  "image inspect")
    if [ -e "$images/fail-inspect" ]; then exit 1; fi
    cat "$images/$5.tag" ;;
  "compose stop") [ "$3" = hub ]; echo stop >> "$images/log" ;;
  "compose build")
    if [ -e "$images/fail-build" ]; then exit 1; fi
    printf next > "$images/opencodex:local.tag" ;;
  "compose up")
    [[ " $* " == *" --wait hub "* ]]
    if [ -e "$images/fail-up" ]; then exit 1; fi
    echo "start $(cat "$images/opencodex:local.tag")\${4:+ $4}" >> "$images/log" ;;
  "compose run")
    shift 2
    while [ "$1" != hub ]; do case "$1" in --rm|--no-deps|-T) shift ;; *) exit 64 ;; esac; done
    shift
    cd "$images/$(cat "$images/opencodex:local.tag")"
    exec "\${@//\\/home\\/bun/${join(root, "bun")}}" ;;
  *) exit 64 ;;
esac
`);
    chmodSync(join(bin, "docker"), 0o755);
    // The test may run under another Bun than the one on PATH.
    writeFileSync(join(bin, "bun"), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
    // macOS may only have shasum, as the guide says.
    if (!Bun.which("sha256sum")) writeFileSync(join(bin, "sha256sum"), "#!/bin/sh\nexec shasum -a 256 \"$@\"\n", { mode: 0o755 });
    return {
      run(script) {
        const result = Bun.spawnSync(["bash", "-c", script], {
          cwd: root, env: { ...environment(), PATH: bin + delimiter + (process.env.PATH ?? "") }, stdout: "pipe", stderr: "pipe",
        });
        return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
      },
      started: () => readFileSync(join(root, "images/log"), "utf8").trim().split("\n"),
    };
  }

  const tag = (name: string, image?: string): string => {
    const path = join(root, `images/opencodex:${name}.tag`);
    if (image) writeFileSync(path, image);
    return readFileSync(path, "utf8");
  };
  /** The first start of the image in images/next, which stands for one that also reads config format 3. */
  const startNext = () => Bun.spawnSync([process.execPath, "-e", `
    const { prepareState, readContainerImage, stateHomes } = await import("./docker/state.ts");
    const image = readContainerImage(${JSON.stringify(join(root, "images/next"))});
    prepareState(stateHomes(), { ...image, version: "2.101.0", reads: { ...image.reads, config: [1, 3] } }).ownership.release();
  `], { cwd: repoPath(), env: environment(), stderr: "inherit" }).exitCode;

  test("after a failed build the rollback command only starts the current image again", () => {
    const [backup, upgrade, rollback] = commandBlocks(guideSection("en"));
    const docker = dockerClient();
    stageImage(join(root, "images/previous"), imageId("1"));
    stageImage(join(root, "images/next"), imageId("2"));
    // An earlier upgrade to the current image left both tags and the copy for the image before it.
    tag("local", "next");
    tag("upgraded", "next");
    tag("before-upgrade", "previous");
    expect(startNext()).toBe(0);
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    recordFormats(home, "2.101.0", { config: 3 });
    const current = fileHashes(home);

    expect(docker.run(backup!).code).toBe(0);
    expect([tag("before-upgrade"), tag("upgraded")]).toEqual(["next", "next"]);
    writeFileSync(join(root, "images/fail-build"), "");
    expect(docker.run(upgrade!).code).toBe(1);
    expect(docker.run(rollback!)).toEqual({ code: 0, output: "" });
    expect(docker.started().at(-1)).toBe("start next --no-build");
    expect(fileHashes(home)).toEqual(current);
  }, DEADLINE);

  test("a rollback that meets another unfinished restore goes on after the command of the guide", () => {
    const [, , rollback, , resume] = commandBlocks(guideSection("en"));
    const docker = dockerClient();
    stageImage(join(root, "images/previous"), imageId("1"));
    stageImage(join(root, "images/next"), imageId("2"));
    tag("local", "next");
    tag("upgraded", "next");
    tag("before-upgrade", "previous");
    const other = createStateSnapshot({ home, roots: { "codex-home": join(root, "bun/.codex") }, attemptId: "chosen-by-name" });
    expect(startNext()).toBe(0);
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    recordFormats(home, "2.101.0", { config: 3 });
    const fence = join(other.path, "update-snapshot-fence.json");
    writeFile(fence, { ...JSON.parse(readFileSync(fence, "utf8")), state: "in-progress" });
    const refused = docker.run(rollback!);
    expect(refused.code).toBe(1);
    const name = /the restore of (\S+) did not finish/.exec(refused.output)?.[1];
    expect(name).toBe("update-chosen-by-name");
    expect(tag("local")).toBe("next");
    expect(resume).toEndWith("restore update-ID");
    expect(docker.run(resume!.replace("update-ID", name!)).code).toBe(0);
    expect(docker.run(rollback!).code).toBe(0);
    expect(docker.started().at(-1)).toBe("start previous --no-build");
    expect(readJson("config.json").openaiProviderTierVersion).toBe(2);
  }, DEADLINE);

  test("a rollback protects the logins of interrupted refreshes before the earlier image starts", () => {
    const [, , rollback] = commandBlocks(guideSection("en"));
    const docker = dockerClient(), codexHome = join(root, "bun/.codex");
    stageImage(join(root, "images/previous"), imageId("1"));
    stageImage(join(root, "images/next"), imageId("2"));
    tag("local", "next");
    tag("upgraded", "next");
    tag("before-upgrade", "previous");
    expect(startNext()).toBe(0);
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    recordFormats(home, "2.101.0", { config: 3 });
    const { issuer } = credentialProviderPolicy("kimi"), login = { access: "at-a", refresh: "rt-a", expires: 1, accountId: "user-1" };
    writeFile(join(home, "auth.json"), { kimi: { activeAccountId: "a", accounts: [{ id: "a", loginId: "l1", credential: login }] } });
    createCredentialRecord({ v: 1, state: "dispatched", attempt: "dead", engine: "ts", epoch: 0, issuer, baseGrant: credentialGrant(issuer, "rt-a"), startedAt: 1,
      targets: [{ store: "auth", provider: "kimi", account: "a", loginId: "l1", baseGen: credentialGeneration(login) }], next: null }, home);
    // Nothing can block the native login for an earlier version.
    const native = join(codexHome, "auth.json");
    writeFile(native, { tokens: { refresh_token: "rt-n", access_token: "x" } });
    retireCredentialGrant(credentialGrant(credentialProviderPolicy("chatgpt").issuer, "rt-n"), null, home);
    const refused = docker.run(rollback!);
    expect(refused.code).toBe(1);
    expect(refused.output).toContain("codex login");
    expect([docker.started(), readJson("config.json").openaiProviderTierVersion]).toEqual([["stop"], 3]);
    expect(readJson("auth.json").kimi.accounts[0].paused).toBeUndefined();

    rmSync(native);
    expect(docker.run(rollback!).code).toBe(0);
    expect(docker.started().at(-1)).toBe("start previous --no-build");
    expect(readJson("config.json").openaiProviderTierVersion).toBe(2);
    expect(readJson("auth.json").kimi.accounts[0]).toMatchObject({ paused: true, needsReauth: true, credential: { refresh: "rt-a" } });
  }, DEADLINE);

  test("a restore that is refused for another reason leaves the logins of the current image alone", () => {
    const [, , rollback] = commandBlocks(guideSection("en"));
    const docker = dockerClient();
    stageImage(join(root, "images/previous"), imageId("1"));
    stageImage(join(root, "images/next"), imageId("2"));
    tag("local", "next");
    tag("upgraded", "next");
    tag("before-upgrade", "previous");
    expect(startNext()).toBe(0);
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    const { issuer } = credentialProviderPolicy("kimi"), login = { access: "at-a", refresh: "rt-a", expires: Date.now() + 3_600_000, accountId: "user-1" };
    writeFile(join(home, "auth.json"), { kimi: { activeAccountId: "a", accounts: [{ id: "a", loginId: "l1", credential: login }] } });
    createCredentialRecord({ v: 1, state: "dispatched", attempt: "dead", engine: "ts", epoch: 0, issuer, baseGrant: credentialGrant(issuer, "rt-a"), startedAt: 1,
      targets: [{ store: "auth", provider: "kimi", account: "a", loginId: "l1", baseGen: credentialGeneration(login) }], next: null }, home);
    const refused = (script: string, reason: string) => {
      const before = fileHashes(home), result = docker.run(script);
      expect([result.code, result.output.includes(reason) || result.output]).toEqual([1, true]);
      expect(fileHashes(home)).toEqual(before);
    };
    recordFormats(home, "2.101.0", { config: 3 });
    const manifest = readFileSync(stateManifestPath(home), "utf8");
    recordFormats(home, "2.101.0", { config: 3, auth: 2 });
    refused(rollback!, "cannot read");
    writeFileSync(stateManifestPath(home), manifest);
    refused("docker compose run --rm --no-deps -T hub bun docker/state.ts restore typo", "name a snapshot");
    writeFileSync(stateManifestPath(home), "{broken");
    refused(rollback!, "state-manifest.json is damaged");
    writeFileSync(stateManifestPath(home), manifest);
    expect(docker.run(rollback!).code).toBe(0);
    expect(readJson("auth.json").kimi.accounts[0]).toMatchObject({ paused: true, needsReauth: true });
  }, DEADLINE);

  test("M11: the commands of the guide back up, roll back and restore the volumes", async () => {
    const [backup, upgrade, rollback, list, , stay, save, replace] = commandBlocks(guideSection("en"));
    const docker = dockerClient();
    const previous = stageImage(join(root, "images/previous"), imageId("1"));
    stageImage(join(root, "images/next"), imageId("2"));
    tag("local", "previous");

    // Files that others may read or that lead elsewhere, at names that are easy to guess.
    writeFileSync(join(root, "ocx-before-upgrade.part"), "older", { mode: 0o644 });
    writeFileSync(join(root, "elsewhere"), "kept");
    for (const name of ["ocx-rejected.part", "ocx-before-upgrade.sha256"]) symlinkSync(join(root, "elsewhere"), join(root, name));
    const archives = () => readdirSync(root).filter(name => name.startsWith("ocx-")).sort();
    const initial = archives();
    // A copy that cannot be read back leaves nothing behind.
    for (const command of [backup!, save!]) expect(docker.run("tar() { return 1; }\n" + command).code).toBe(1);
    expect(archives()).toEqual(initial);
    // Moved into a directory, the checksum would be missing when the backup is needed.
    const checksumPath = join(root, "ocx-before-upgrade.sha256");
    rmSync(checksumPath);
    mkdirSync(join(root, "directory"));
    symlinkSync(join(root, "directory"), checksumPath);
    expect(docker.run(backup!).code).toBe(1);
    expect(archives()).toEqual(initial);
    expect(readdirSync(join(root, "directory"))).toEqual([]);
    rmSync(checksumPath);
    symlinkSync(join(root, "elsewhere"), checksumPath);
    const saved = docker.run(backup!);
    expect(saved).toEqual({ code: 0, output: "backup complete\n" });
    expect(tag("before-upgrade")).toBe("previous");
    const volumes = () => [home, join(root, "bun/.codex")].map(volume => fileHashes(volume));
    const original = volumes();
    // A second run would overwrite the only good copy with later state.
    expect(docker.run(backup!).code).toBe(1);

    // The new image saves the state at its first start and then migrates the config.
    expect(docker.run(upgrade!).code).toBe(0);
    expect([tag("local"), tag("upgraded"), tag("before-upgrade")]).toEqual(["next", "next", "previous"]);
    // Going back before it ever started, for example because the port was taken, changes no state.
    const unused = docker.run(rollback!);
    expect(unused).toEqual({ code: 0, output: "Nothing to restore: an earlier image was the last one to use the volume.\nStart that image next.\n" });
    expect(volumes()).toEqual(original);
    expect(tag("local")).toBe("previous");
    expect(startNext()).toBe(0);
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3, providers: { mine: { ...CONFIG.providers.mine, apiKey: "provider-key-after" } } });
    writeFile(join(home, "service-api-token"), "secret-token-after\n");
    recordFormats(home, "2.101.0", { config: 3 });

    // The previous image alone does not start on it.
    const early = await start(previous);
    expect(early.served).toBe(false);
    expect((await early.stop()).output).toContain("config is format 3 here");

    expect(docker.run(list!).output).toMatch(/^update-\S+ {2}\S+ {2}for an image that kept no record {2}\(default\)\n$/);
    // If the images cannot be compared, nothing happens: not even the restore is skipped by mistake.
    const refusedAt = [docker.started(), volumes(), tag("local")];
    writeFileSync(join(root, "images/fail-inspect"), "");
    expect(docker.run(rollback!).code).toBe(1);
    rmSync(join(root, "images/fail-inspect"));
    expect([docker.started(), volumes(), tag("local")]).toEqual(refusedAt);

    // A start that fails after the image was switched is repeated with the same command.
    writeFileSync(join(root, "images/fail-up"), "");
    const failed = docker.run(rollback!);
    expect(failed.output).toContain("Logins and tokens stayed as they are.");
    expect(failed.code).toBe(1);
    expect(tag("local")).toBe("previous");
    rmSync(join(root, "images/fail-up"));
    const rolledBack = docker.run(rollback!);
    expect(rolledBack.output).toContain("Nothing to restore");
    expect(rolledBack.code).toBe(0);
    expect([tag("local"), tag("upgraded")]).toEqual(["previous", "next"]);
    expect(docker.started().at(-1)).toBe("start previous --no-build");
    expect(readJson("config.json")).toMatchObject({ openaiProviderTierVersion: 2, providers: { mine: { apiKey: "provider-key-after" } } });
    expect(readFileSync(join(home, "service-api-token"), "utf8")).toBe("secret-token-after\n");
    // The list comes from the newer image, because a release from before this feature has no such command.
    rmSync(join(previous, "docker/state.ts"));
    expect(docker.run(list!)).toMatchObject({ code: 0, output: expect.stringMatching(/^update-\S+ .*\(default\)\n$/) });
    expect([tag("local"), tag("upgraded")]).toEqual(["previous", "next"]);
    // Also when the list fails, in a shell that stops at the first error or not.
    rmSync(join(root, "images/next/docker/state.ts"));
    for (const prefix of ["", "set -e\n"]) {
      expect(docker.run(prefix + list!).code).not.toBe(0);
      expect(tag("local")).toBe("previous");
    }
    for (const app of [previous, join(root, "images/next")]) cpSync(repoPath("docker/state.ts"), join(app, "docker/state.ts"));
    const late = await start(previous);
    expect(late.served, late.served ? "" : (await late.stop()).output).toBe(true);
    expect(healthcheck(late.port)).toBe(0);
    await late.stop();

    // A newer login store has no snapshot: the chain stops before the image is switched.
    recordFormats(home, "2.101.0", { auth: 2 });
    const starts = () => docker.started().filter(line => line.startsWith("start"));
    const before = starts();
    const stuck = docker.run(rollback!);
    expect(stuck.code).toBe(1);
    expect(stuck.output).toContain("State command failed:");
    expect(tag("local")).toBe("next");
    expect(starts()).toEqual(before);
    expect(docker.run(stay!).code).toBe(0);
    expect(docker.started().at(-1)).toBe("start next --no-build");

    // The last resort: keep the current volumes, then replace them with the backup.
    const current = volumes();
    expect(docker.run(save!)).toEqual({ code: 0, output: "current state saved\n" });
    expect(docker.run(save!).code).toBe(1);
    expect(volumes()).toEqual(current);
    // A backup that still lists but has other content is noticed before anything is deleted.
    const archive = join(root, "ocx-before-upgrade.tar");
    const good = readFileSync(archive);
    const changed = Buffer.from(good);
    changed.write("X", good.indexOf("provider-key-before"));
    writeFileSync(archive, changed);
    expect(Bun.spawnSync(["tar", "-tf", archive], { stdout: "ignore" }).exitCode).toBe(0);
    const untouched = [docker.started(), tag("local")];
    expect(docker.run(replace!).code).not.toBe(0);
    expect(volumes()).toEqual(current);
    expect([docker.started(), tag("local")]).toEqual(untouched);
    writeFileSync(archive, good);
    // Two empty outputs are equal, too: no checksum was saved, and the program for it fails.
    const checksum = join(root, "ocx-before-upgrade.sha256");
    const saved256 = readFileSync(checksum);
    writeFileSync(checksum, "");
    expect(docker.run("sha256sum() { return 127; }\n" + replace!).code).not.toBe(0);
    writeFileSync(checksum, saved256);
    expect(docker.run("sha256sum() { return 127; }\n" + replace!).code).not.toBe(0);
    expect(volumes()).toEqual(current);
    expect([docker.started(), tag("local")]).toEqual(untouched);
    writeFileSync(join(root, "images/fail-up"), "");
    expect(docker.run(replace!).code).toBe(1);
    rmSync(join(root, "images/fail-up"));
    expect(docker.run(replace!)).toEqual({ code: 0, output: "" });
    expect(tag("local")).toBe("previous");
    expect(volumes()).toEqual(original);
    expect(docker.started().at(-1)).toBe("start previous --no-build");
    expect(archives()).toEqual([...initial, "ocx-before-upgrade.tar", "ocx-rejected.tar"].sort());
    expect(readFileSync(join(root, "ocx-before-upgrade.part"), "utf8")).toBe("older");
    expect(readFileSync(join(root, "elsewhere"), "utf8")).toBe("kept");
    const names = Bun.spawnSync(["tar", "-tf", join(root, "ocx-rejected.tar")]).stdout.toString();
    expect(names).toContain(".opencodex/container-image.json");
    if (process.platform === "linux") {
      for (const file of ["ocx-before-upgrade.tar", "ocx-before-upgrade.sha256", "ocx-rejected.tar"]) expect(statSync(join(root, file)).mode & 0o777).toBe(0o600);
    }
  }, 4 * DEADLINE);
});
