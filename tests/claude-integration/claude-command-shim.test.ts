import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { findNativePosixClaude, supportsClaudeShim } from "../../src/claude/native-executable";
import { repoPath } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

test.skipIf(!supportsClaudeShim())("ocx claude and Remote Workspace only discover Claude on PATH while the shim is inactive", async () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-claude-shim-"));
  const ocxHome = join(home, "ocx");
  const bin = join(home, "bin");
  const localBin = join(home, ".local", "bin");
  const shimModule = repoPath("src", "claude", "command-shim.ts");
  const claudeModule = repoPath("src", "cli", "claude.ts");
  const runtimeModule = repoPath("src", "remote-control", "workspace-claude-runtime.ts");
  const adapterModule = repoPath("src", "adapters", "claude-cli", "adapter.ts");
  try {
    mkdirSync(bin);
    mkdirSync(localBin, { recursive: true });
    mkdirSync(ocxHome, { mode: 0o700 });
    writeFileSync(join(ocxHome, "config.json"), JSON.stringify({ claudeCode: { enabled: false } }));
    writeFileSync(join(localBin, "claude"), "#!/bin/sh\necho outside-PATH\n", { mode: 0o700 });
    writeFileSync(join(bin, "ocx"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });

    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", `
      import assert from "node:assert/strict";
      import { chmodSync, copyFileSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
      import { manageClaudeShim } from ${JSON.stringify(shimModule)};
      import { cmdClaude } from ${JSON.stringify(claudeModule)};
      import { ClaudeRemoteWorkspaceRuntimeFactory } from ${JSON.stringify(runtimeModule)};
      import { findClaudeCliBinary } from ${JSON.stringify(adapterModule)};

      const runtime = new ClaudeRemoteWorkspaceRuntimeFactory();
      async function assertMissing() {
        const launchStatus = await cmdClaude(["--version"]);
        const { available } = await runtime.available();
        assert.deepEqual({ launchStatus, available }, { launchStatus: 1, available: false });
      }

      await assertMissing();
      process.env.PATH = ${JSON.stringify(bin)};
      assert.equal(manageClaudeShim(["install"]), 0);
      process.env.PATH = "bin";
      await assertMissing();

      writeFileSync("bin/claude", "#!/bin/sh\\necho on-PATH\\n", { mode: 0o700 });
      assert.equal(await cmdClaude(["--version"]), 0);
      assert.equal((await runtime.available()).available, true);

      const legacy = ${JSON.stringify(join(home, ".claude", "local", "claude"))};
      const shim = ${JSON.stringify(join(ocxHome, "claude-shim", "claude"))};
      mkdirSync(".claude/local", { recursive: true });
      renameSync(".local/bin/claude", legacy);
      process.env.PATH = ${JSON.stringify(join(ocxHome, "claude-shim"))};
      assert.equal(findClaudeCliBinary("claude"), legacy);
      renameSync(legacy, legacy + ".native");
      symlinkSync(shim, legacy);
      assert.equal(findClaudeCliBinary("claude"), undefined);

      if (process.getuid() !== 0) {
        mkdirSync("execute-only");
        copyFileSync("/bin/sh", "execute-only/claude");
        chmodSync("execute-only/claude", 0o100);
        process.env.PATH += ${JSON.stringify(delimiter + join(home, "execute-only"))};
        assert.equal((await runtime.available()).available, true);
        assert.equal(findClaudeCliBinary("claude"), ${JSON.stringify(join(home, "execute-only", "claude"))});
        chmodSync("execute-only/claude", 0o700);
      }

      renameSync("bin/ocx", "bin/ocx-moved");
      const failedLaunch = Bun.spawnSync([shim, "--help"], { stderr: "pipe" });
      assert.equal(failedLaunch.exitCode, 127);
      assert.match(failedLaunch.stderr.toString(), /launcher is unavailable/);
      assert.equal(manageClaudeShim(["status"]), 1);
      assert.equal(manageClaudeShim(["install"]), 1);
      const receiptPath = ${JSON.stringify(join(ocxHome, "claude-shim", "receipt.json"))};
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
      writeFileSync(receiptPath, JSON.stringify(receipt.slice(0, 2)));
      assert.equal(manageClaudeShim(["status"]), 1);
      assert.equal(manageClaudeShim(["install"]), 1);
      assert.equal(manageClaudeShim(["uninstall"]), 0);
    `], {
      cwd: home,
      env: {
        HOME: home, XDG_CONFIG_HOME: join(home, "xdg"), CLAUDE_CONFIG_DIR: join(home, "claude-config"),
        OPENCODEX_HOME: ocxHome, OCX_TEST_HOME_GUARD: "1", PATH: "bin",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [status, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect(status, stderr).toBe(0);
    expect(stdout).toContain("on-PATH");
    expect(stdout).not.toContain("outside-PATH");
  } finally {
    removeTreeWithRetry(home);
  }
}, 60_000);

test.skipIf(!supportsClaudeShim())("bare Claude uses the connected route without inherited auth, with native maintenance and reversible PATH activation", async () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-claude-shim-"));
  const bin = join(home, "bin");
  const ocxHome = join(home, "ocx");
  const shim = join(ocxHome, "claude-shim");
  const key = "ocx_data_" + "z".repeat(40);
  const messages: { authorization: string | null; body: unknown }[] = [];
  const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname === "/v1/messages") {
      messages.push({ authorization: request.headers.get("authorization"), body: await request.json() });
      return Response.json({ ok: true });
    }
    if (new URL(request.url).pathname === "/v1/models") return Response.json({ data: [] });
    return new Response(null, { status: 404 });
  } });
  try {
    mkdirSync(bin);
    mkdirSync(ocxHome, { mode: 0o700 });
    const cwd = realpathSync(home);
    const env = { HOME: home, USER: "fixture", XDG_CONFIG_HOME: join(home, "xdg"), CLAUDE_CONFIG_DIR: join(home, "claude-config"), OPENCODEX_HOME: ocxHome, PATH: `${bin}${delimiter}/usr/bin:/bin`, OCX_TEST_HOME_GUARD: "1", OPENCODEX_BUN_PATH: process.execPath, SHIM_USER_FIXTURE: "parent" };
    const cli = repoPath("src", "cli", "index.ts");
    const node = Bun.which("node");
    if (!node) throw new Error("Node is required to test the packaged launcher");
    const launcher = repoPath("bin", "ocx.mjs");
    writeFileSync(join(bin, "ocx"), `#!/bin/sh\nif [ "$1" = internal ]; then exec ${quote(node)} ${quote(launcher)} "$@"; fi\nexec ${quote(process.execPath)} --no-env-file ${quote(cli)} "$@"\n`, { mode: 0o700 });
    writeFileSync(join(home, ".env"), "SHIM_PROJECT_FIXTURE=project\n");
    const probe = join(home, "probe.ts");
    writeFileSync(probe, `
      const args = process.argv.slice(2);
      if (args[0] === '--version') { console.log('2.1.300'); process.exit(0); }
      if (args.includes('--help') && !args.includes('--')) {
        console.log(JSON.stringify({ args, project: process.env.SHIM_PROJECT_FIXTURE ?? null, user: process.env.SHIM_USER_FIXTURE }));
        process.exit(23);
      }
      if (args[0] === 'doctor') {
        if (args[1] === 'partial-tty' && (process.stdin.isTTY || process.stdout.isTTY || !process.stderr.isTTY)) process.exit(92);
        const signals = [];
        for (const signal of ['SIGINT', 'SIGHUP']) process.on(signal, () => signals.push(signal));
        console.error('ready:' + process.pid);
        for (let i = 0; i < 400 && signals.length === 0; i++) await Bun.sleep(20);
        if (!signals.length) process.exit(91);
        await Bun.sleep(150);
        console.log(signals.join(String.fromCharCode(10)));
        process.exit(23);
      }
      if (args[0] === '-p') {
        const response = await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
          method: 'POST', headers: { authorization: 'Bearer ' + process.env.ANTHROPIC_AUTH_TOKEN },
          body: JSON.stringify({ input: await Bun.stdin.text() }),
        });
        if (!response.ok) process.exit(2);
      }
      console.log(JSON.stringify({ args, cwd: process.cwd() }));
      process.exit(23);
    `);
    const native = `#!/bin/sh\nexec ${quote(process.execPath)} --no-env-file ${quote(probe)} "$@"\n`;
    writeFileSync(join(bin, "claude"), native, { mode: 0o700 });
    const baseUrl = mock.url.origin;
    writeFileSync(join(ocxHome, "config.json"), JSON.stringify({
      runtimeRole: "client", claudeCode: { enabled: true, authMode: "proxy", injectAgents: false },
      client: { serverUrl: baseUrl, managementUrl: baseUrl, managementTransport: "direct", selectedClients: ["claude"],
        apiKeyId: "fixture", connectedAt: "2026-11-19T00:00:00Z", tokenEnv: "OPENCODEX_API_AUTH_TOKEN",
        tokenFingerprint: createHash("sha256").update(key).digest("hex"), protocolVersion: 1, priorCatalog: "" },
    }));
    writeFileSync(join(ocxHome, "service-api-token"), `${key}\n`, { mode: 0o600 });
    async function run(args: string[], path = env.PATH, input = "") {
      const child = Bun.spawn(args, { cwd, env: { ...env, PATH: path }, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
      const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      if (stderr.includes(key) || stdout.includes(key)) throw new Error("Fixture token leaked to CLI output");
      return { status, stdout, stderr };
    }
    const lease = `${shim}.lock`;
    mkdirSync(lease, { mode: 0o700 });
    const locked = await run(["ocx", "claude-shim", "status"]);
    expect(locked.status).toBe(0);
    expect(locked.stdout).toContain("Claude shim: not installed");
    expect(locked.stderr).toContain("its owner cannot be verified");
    expect(locked.stderr).toContain(lease);
    expect(existsSync(lease)).toBe(true);
    const incompleteOwner = join(lease, "interrupted.json");
    writeFileSync(incompleteOwner, '{"version":1,', { mode: 0o600 });
    const interrupted = await run(["ocx", "claude-shim", "status"]);
    expect(interrupted.stderr).toContain("unreadable owner record");
    expect(interrupted.stderr).toContain("verify that no shim operation is running");
    expect((await run(["ocx", "claude-shim", "install"])).status).toBe(1);
    expect(readFileSync(incompleteOwner, "utf8")).toBe('{"version":1,');
    renameSync(lease, `${lease}.interrupted`);

    const install = await run(["ocx", "claude-shim", "install"]);
    expect(install.status, install.stderr).toBe(0);
    expect((await run(["ocx", "claude-shim", "status"])).stdout).toContain("inactive on PATH");
    const activated = await run(["/bin/sh", "-c", `. ${quote(join(shim, "activate.sh"))}; . ${quote(join(shim, "activate.sh"))}; printf '%s' "$PATH"`]);
    const active = `${shim}:${env.PATH}`;
    expect(activated.stdout).toBe(active);
    expect((await run(["ocx", "claude-shim", "install"], active)).status).toBe(0);
    expect((await run(["ocx", "claude-shim", "status"], active)).stdout).toContain("installed, active");
    const alias = join(home, "alias");
    mkdirSync(alias);
    symlinkSync(join(shim, "claude"), join(alias, "claude"));
    expect(findNativePosixClaude(`${alias}:${active}`, home)).toBe(join(bin, "claude"));
    expect(findNativePosixClaude(relative(process.cwd(), bin), home)).toBe(join(bin, "claude"));
    for (const args of [["--help"], ["-p", "--help"], ["--model", "sonnet", "--help"]]) {
      const help = await run(["claude", ...args], active);
      expect(help.status, help.stderr).toBe(23);
      expect(JSON.parse(help.stdout)).toEqual({ args, project: null, user: "parent" });
    }
    await Promise.all((["SIGINT", "SIGHUP"] as const).map(async signal => {
      const child = Bun.spawn(["claude", "doctor"], {
        cwd, env: { ...env, PATH: active }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      const reader = child.stderr.getReader();
      const stdout = new Response(child.stdout).text();
      try {
        const ready = await reader.read();
        expect(new TextDecoder().decode(ready.value).trim()).toBe(`ready:${child.pid}`);
        child.kill(signal);
        expect((await stdout).trim()).toBe(signal);
        expect(await child.exited).toBe(23);
      } finally {
        if (child.exitCode === null) child.kill();
        reader.releaseLock();
      }
    }));
    const python = Bun.which("python3");
    if (python) {
      const terminalSignals = await run([python, "-c", `
import fcntl, os, pty, select, signal, subprocess, sys, termios

for terminal_in, terminal_out, group_signal, sig in [
    (True, False, False, signal.SIGINT),
    (False, True, False, signal.SIGHUP),
    (True, True, True, signal.SIGINT),
    (True, True, True, signal.SIGHUP),
]:
    master, terminal = pty.openpty()
    leader = os.fork()
    if leader == 0:
        os.setsid()
        fcntl.ioctl(terminal, termios.TIOCSCTTY, 0)
        signal.signal(signal.SIGTTOU, signal.SIG_IGN)
        settings = termios.tcgetattr(terminal)
        settings[3] &= ~termios.ECHO
        termios.tcsetattr(terminal, termios.TCSANOW, settings)
        with subprocess.Popen([sys.argv[1], "doctor"], preexec_fn=lambda: os.setpgid(0, 0),
                              stdin=terminal if terminal_in else subprocess.DEVNULL,
                              stdout=terminal if terminal_out else subprocess.PIPE,
                              stderr=subprocess.PIPE) as child:
            os.tcsetpgrp(terminal, child.pid)
            try:
                assert select.select([child.stderr], [], [], 25)[0], "Timed out waiting for Claude"
                assert child.stderr.readline().strip() == f"ready:{child.pid}".encode()
                assert os.getpgid(child.pid) == os.tcgetpgrp(terminal)
                if group_signal and sig == signal.SIGINT:
                    os.write(master, bytes([3]))
                elif group_signal:
                    os.killpg(child.pid, sig)
                else:
                    child.send_signal(sig)
                if terminal_out:
                    assert select.select([master], [], [], 10)[0], "No terminal signal report"
                    received = b""
                    while sig.name.encode() not in received or not received.endswith(bytes([10])):
                        received += os.read(master, 4096)
                    assert child.wait(timeout=10) == 23
                    while select.select([master], [], [], 0)[0]:
                        received += os.read(master, 4096)
                    assert received.strip().splitlines() == [sig.name.encode()], received
                else:
                    stdout, _ = child.communicate(timeout=10)
                    assert stdout.strip() == sig.name.encode(), stdout
                    assert child.returncode == 23, child.returncode
            finally:
                if child.poll() is None:
                    child.terminate()
        os._exit(0)
    os.close(master)
    os.close(terminal)
    assert os.waitpid(leader, 0)[1] == 0
`, join(shim, "claude")], active);
      expect(terminalSignals.status, terminalSignals.stderr).toBe(0);
    } else {
      console.warn("Skipping the Claude shim PTY checks because python3 is unavailable.");
    }
    const routed = await run(["claude", "-p", "--", "--help", "", "two words", "å\nnext"], active, "from stdin");
    expect(routed.status, routed.stderr).toBe(23);
    expect(JSON.parse(routed.stdout)).toEqual({ args: ["-p", "--", "--help", "", "two words", "å\nnext"], cwd });
    expect(messages).toEqual([{ authorization: `Bearer ${key}`, body: { input: "from stdin" } }]);
    const wrapper = join(shim, "claude");
    const original = readFileSync(wrapper, "utf8");
    writeFileSync(wrapper, original + "# unexpected edit\n");
    expect((await run(["ocx", "claude-shim", "uninstall"], active)).status).toBe(1);
    expect(readFileSync(wrapper, "utf8")).toContain("unexpected edit");
    writeFileSync(wrapper, original);
    mkdirSync(lease, { mode: 0o700 });
    writeFileSync(join(lease, "fixture.json"), JSON.stringify({ version: 1, token: "fixture", pid: 2147483647, createdAt: Date.now() - 120_000 }), { mode: 0o600 });
    const expired = new Date(Date.now() - 120_000);
    utimesSync(join(lease, "fixture.json"), expired, expired);
    const uninstalled = await run(["ocx", "claude-shim", "uninstall"], active);
    expect(uninstalled.status, uninstalled.stderr).toBe(0);
    expect(existsSync(shim)).toBe(false);
    expect(readFileSync(join(bin, "claude"), "utf8")).toBe(native);
  } finally {
    mock.stop(true);
    removeTreeWithRetry(home);
  }
}, 90_000);
