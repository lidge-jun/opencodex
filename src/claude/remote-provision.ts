import { spawn } from "node:child_process";
import { clientWriteRefusal } from "../features/kill-switches";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { getConfigDir } from "../config/paths";
import { claudeInterceptCaCertPath, ensureLocalInterceptCa } from "./intercept/local-ca";
import { ensureClaudeInterceptProxyToken, readClaudeInterceptProxyToken } from "./intercept/proxy-auth";
import { buildClaudeInterceptEnv, CLAUDE_INTERCEPT_LOOPBACK_NO_PROXY } from "./intercept/settings";
import { assertValidRemoteSshHost, assertValidTunnelPort } from "./remote-tunnel";

/**
 * Clean-room remote provisioning and read-only inspection for host-less Linux/macOS SSH targets.
 *
 * Security invariants:
 * - Only the public CA certificate (`ca.pem`) ever crosses SSH — never `ca.key` or any private key.
 * - SSH is invoked via argv array (`ssh -T ... -- <host> sh`) with ZERO shell interpolation of host
 *   or credentials; all payloads travel as base64 literals inside the stdin POSIX sh script.
 * - Remote `~/.claude/settings.json` writes enforce a strict foreign-proxy guard and atomic
 *   permissions (`0600`), refusing to overwrite a user's corporate proxy or corrupt JSON.
 */

export const REMOTE_OPENCODEX_DIR = ".opencodex-remote";
export const REMOTE_CA_RELATIVE_PATH = `${REMOTE_OPENCODEX_DIR}/ca.pem`;
export const REMOTE_RECEIPT_RELATIVE_PATH = `${REMOTE_OPENCODEX_DIR}/no-proxy-receipt.json`;
export const DEFAULT_REMOTE_SSH_TIMEOUT_MS = 15_000;

export interface RemoteSshExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type RemoteSshRunner = (
  argv: readonly string[],
  stdin: string,
  timeoutMs: number,
) => Promise<RemoteSshExecResult>;

/** Verify that PEM bytes contain ONLY a public X.509 certificate and zero private key material. */
export function assertPublicCaPemOnly(pem: string): string {
  const trimmed = pem.trim();
  if (/PRIVATE\s+KEY/i.test(trimmed)) {
    throw new Error("Refusing to transmit private key material to a remote host");
  }
  if (!trimmed.includes("-----BEGIN CERTIFICATE-----") || !trimmed.includes("-----END CERTIFICATE-----")) {
    throw new Error("Local intercept CA certificate is not a valid PEM certificate");
  }
  return `${trimmed}\n`;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Build the argv vector for non-interactive POSIX `sh` execution over SSH stdin. */
export function buildRemoteSshExecArgv(host: string): string[] {
  const validHost = assertValidRemoteSshHost(host);
  return [
    "ssh",
    "-T",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10",
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-o", "ForwardAgent=no",
    "-o", "ForwardX11=no",
    "-o", "PermitLocalCommand=no",
    "-o", "LogLevel=ERROR",
    "--",
    validHost,
    "sh",
  ];
}

export const defaultRemoteSshRunner: RemoteSshRunner = async (argv, stdin, timeoutMs) => {
  const [command, ...args] = argv;
  return new Promise<RemoteSshExecResult>((resolve, reject) => {
    const child = spawn(command!, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }, timeoutMs);
    child.stdout.on("data", chunk => {
      if (stdout.length < 65_536) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", chunk => {
      if (stderr.length < 16_384) stderr += chunk.toString("utf8");
    });
    child.on("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", code => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr, timedOut });
    });
    child.stdin.end(stdin, "utf8");
  });
};

function parseRemoteResultLine(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (line.startsWith("OCX_REMOTE_RESULT=")) {
      try {
        const parsed = JSON.parse(line.slice("OCX_REMOTE_RESULT=".length)) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Generates a self-contained POSIX sh script that runs Node (preferred) or Python 3 to perform
 * the requested action atomically on the remote host without shell-interpolating user data.
 */
function buildRemotePosixShScript(action: "provision" | "deprovision" | "inspect", payload: Record<string, unknown>): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");

  const nodeProgram = `
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const net = require("node:net");

const p = JSON.parse(Buffer.from(process.env.OCX_PAYLOAD_B64, "base64").toString("utf8"));
const home = process.env.HOME;
if (!home) { console.log("OCX_REMOTE_RESULT=" + JSON.stringify({ ok: false, reason: "no_home" })); process.exit(0); }
const remoteDir = path.join(home, ".opencodex-remote");
const caPath = path.join(remoteDir, "ca.pem");
const receiptPath = path.join(remoteDir, "no-proxy-receipt.json");
const claudeDir = path.join(home, ".claude");
const settingsPath = path.join(claudeDir, "settings.json");
const loopbackEntries = p.loopbackEntries || ["127.0.0.1", "localhost", "::1", "0.0.0.0"];

function parseNoProxyTokens(value) {
  if (typeof value !== "string") return [];
  return value.split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
}
function coversLoopback(value) {
  const tokens = parseNoProxyTokens(value);
  if (tokens.includes("*")) return true;
  return loopbackEntries.every(e => tokens.includes(e.toLowerCase()));
}
function mergeNoProxy(value) {
  if (value !== undefined && value !== null && typeof value !== "string") return { ok: false };
  if (coversLoopback(value)) return { ok: true, value: null };
  const existing = typeof value === "string" ? value.split(",").map(s => s.trim()).filter(Boolean) : [];
  const lower = new Set(existing.map(s => s.toLowerCase()));
  const merged = [...existing];
  for (const item of loopbackEntries) {
    if (!lower.has(item.toLowerCase())) { merged.push(item); lower.add(item.toLowerCase()); }
  }
  return { ok: true, value: merged.join(",") };
}
function isOcxProxy(val) {
  return typeof val === "string" && /^http:\\/\\/(?:opencodex:[^@/]+@)?127\\.0\\.0\\.1:\\d{1,5}\\/?$/.test(val.trim());
}
function readJsonFile(file) {
  if (!fs.existsSync(file)) return { kind: "missing" };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "unreadable" };
    return { kind: "ok", doc: parsed };
  } catch { return { kind: "unreadable" }; }
}
function atomicWrite(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + ".ocx." + process.pid + ".tmp";
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}
function sha256(str) { return crypto.createHash("sha256").update(str, "utf8").digest("hex"); }

async function main() {
  if (p.action === "provision") {
    const read = readJsonFile(settingsPath);
    if (read.kind === "unreadable") {
      console.log("OCX_REMOTE_RESULT=" + JSON.stringify({ ok: false, reason: "unreadable" }));
      return;
    }
    const doc = read.kind === "ok" ? read.doc : {};
    const env = doc.env && typeof doc.env === "object" && !Array.isArray(doc.env) ? { ...doc.env } : {};
    const curProxy = env.HTTPS_PROXY;
    const curCa = env.NODE_EXTRA_CA_CERTS;
    const owned = curCa === undefined && curProxy === undefined
      ? true
      : (typeof curCa === "string" && curCa.trim() === caPath && (curProxy === undefined || isOcxProxy(curProxy)));
    if (!owned) {
      console.log("OCX_REMOTE_RESULT=" + JSON.stringify({ ok: false, reason: "foreign_env" }));
      return;
    }
    const merged = mergeNoProxy(env.NO_PROXY);
    if (!merged.ok) {
      console.log("OCX_REMOTE_RESULT=" + JSON.stringify({ ok: false, reason: "foreign_env" }));
      return;
    }
    fs.mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(remoteDir, 0o700);
    atomicWrite(caPath, p.caPem, 0o600);
    if (merged.value !== null) {
      const receipt = { version: 1, hadKey: Object.prototype.hasOwnProperty.call(env, "NO_PROXY"), previous: typeof env.NO_PROXY === "string" ? env.NO_PROXY : null, written: merged.value };
      atomicWrite(receiptPath, JSON.stringify(receipt, null, 2) + "\\n", 0o600);
      env.NO_PROXY = merged.value;
    }
    env.HTTPS_PROXY = p.proxyUrl;
    env.NODE_EXTRA_CA_CERTS = caPath;
    doc.env = env;
    atomicWrite(settingsPath, JSON.stringify(doc, null, 2) + "\\n", 0o600);
    console.log("OCX_REMOTE_RESULT=" + JSON.stringify({ ok: true, caPath, settingsPath }));
    return;
  }

  if (p.action === "deprovision") {
    let settingsChanged = false;
    const read = readJsonFile(settingsPath);
    if (read.kind === "unreadable") {
      console.log("OCX_REMOTE_RESULT=" + JSON.stringify({ ok: false, reason: "unreadable" }));
      return;
    }
    if (read.kind === "ok") {
      const doc = read.doc;
      const env = doc.env && typeof doc.env === "object" && !Array.isArray(doc.env) ? { ...doc.env } : {};
      if (typeof env.NODE_EXTRA_CA_CERTS === "string" && env.NODE_EXTRA_CA_CERTS.trim() === caPath) {
        delete env.NODE_EXTRA_CA_CERTS;
        if (isOcxProxy(env.HTTPS_PROXY)) delete env.HTTPS_PROXY;
        const rcpt = readJsonFile(receiptPath);
        if (rcpt.kind === "ok" && env.NO_PROXY === rcpt.doc.written) {
          if (rcpt.doc.hadKey && typeof rcpt.doc.previous === "string") env.NO_PROXY = rcpt.doc.previous;
          else delete env.NO_PROXY;
        }
        if (Object.keys(env).length === 0) delete doc.env;
        else doc.env = env;
        atomicWrite(settingsPath, JSON.stringify(doc, null, 2) + "\\n", 0o600);
        settingsChanged = true;
      }
    }
    // Best-effort cleanup after settings are restored: a missing file, or a directory the user
    // added files to, must not turn a completed deprovision into a failure.
    try { fs.unlinkSync(caPath); } catch { /* already absent or not removable; settings are restored */ }
    try { fs.unlinkSync(receiptPath); } catch { /* already absent or not removable; settings are restored */ }
    try { fs.rmdirSync(remoteDir); } catch { /* absent or not empty; leave user files in place */ }
    console.log("OCX_REMOTE_RESULT=" + JSON.stringify({ ok: true, settingsChanged }));
    return;
  }

  if (p.action === "inspect") {
    let caStatus = "missing";
    if (fs.existsSync(caPath)) {
      try {
        const pem = fs.readFileSync(caPath, "utf8").trim() + "\\n";
        caStatus = sha256(pem) === p.expectedCaSha256 ? "match" : "drift";
      } catch { caStatus = "drift"; }
    }
    let settingsKind = "absent";
    let tokenMatch = false;
    let portMatch = false;
    let noProxyOk = false;
    const read = readJsonFile(settingsPath);
    if (read.kind === "unreadable") {
      settingsKind = "unreadable";
    } else if (read.kind === "ok") {
      const env = read.doc.env && typeof read.doc.env === "object" && !Array.isArray(read.doc.env) ? read.doc.env : {};
      const curProxy = env.HTTPS_PROXY;
      const curCa = env.NODE_EXTRA_CA_CERTS;
      noProxyOk = coversLoopback(env.NO_PROXY);
      if (curProxy === undefined && curCa === undefined) {
        settingsKind = "absent";
      } else {
        const caOurs = typeof curCa === "string" && curCa.trim() === caPath;
        const proxyOurs = curProxy === undefined || isOcxProxy(curProxy);
        if (typeof curProxy === "string" && isOcxProxy(curProxy)) {
          try {
            const u = new URL(curProxy.trim());
            portMatch = Number(u.port || 80) === p.remotePort;
            tokenMatch = p.expectedProxyUrlSha256 !== "" && sha256(curProxy.trim()) === p.expectedProxyUrlSha256;
          } catch { /* malformed proxy URL: portMatch/tokenMatch stay false, so settings report "stale" */ }
        }
        if (caOurs && proxyOurs) {
          settingsKind = (tokenMatch && portMatch && noProxyOk) ? "applied" : "stale";
        } else {
          settingsKind = "foreign";
        }
      }
    }
    const portForwardReachable = await new Promise(resolve => {
      const sock = net.createConnection({ host: "127.0.0.1", port: p.remotePort });
      const done = ok => { try { sock.destroy(); } catch { /* socket already closed */ } resolve(ok); };
      sock.setTimeout(1500, () => done(false));
      sock.once("connect", () => done(true));
      sock.once("error", () => done(false));
    });
    console.log("OCX_REMOTE_RESULT=" + JSON.stringify({
      ok: true, caStatus, settingsKind, tokenMatch, portMatch, noProxyCoversLoopback: noProxyOk, portForwardReachable,
    }));
  }
}
main().catch(() => { console.log("OCX_REMOTE_RESULT=" + JSON.stringify({ ok: false, reason: "remote_error" })); });
`;

  const pythonProgram = `
import base64, hashlib, json, os, re, socket, tempfile
from urllib.parse import urlparse

p = json.loads(base64.b64decode(os.environ["OCX_PAYLOAD_B64"]).decode("utf-8"))
home = os.environ.get("HOME", "")
if not home:
    print("OCX_REMOTE_RESULT=" + json.dumps({"ok": False, "reason": "no_home"}))
    raise SystemExit(0)
remote_dir = os.path.join(home, ".opencodex-remote")
ca_path = os.path.join(remote_dir, "ca.pem")
receipt_path = os.path.join(remote_dir, "no-proxy-receipt.json")
claude_dir = os.path.join(home, ".claude")
settings_path = os.path.join(claude_dir, "settings.json")
loopback = p.get("loopbackEntries", ["127.0.0.1", "localhost", "::1", "0.0.0.0"])
proxy_re = re.compile(r"^http://(?:opencodex:[^@/]+@)?127\\.0\\.0\\.1:\\d{1,5}/?$")

def covers_loopback(val):
    if not isinstance(val, str): return False
    toks = [t.strip().lower() for t in val.split(",") if t.strip()]
    if "*" in toks: return True
    return all(e.lower() in toks for e in loopback)

def merge_no_proxy(val):
    if val is not None and not isinstance(val, str): return (False, None)
    if covers_loopback(val): return (True, None)
    existing = [t.strip() for t in val.split(",") if t.strip()] if isinstance(val, str) else []
    lower = {t.lower() for t in existing}
    for e in loopback:
        if e.lower() not in lower:
            existing.append(e)
            lower.add(e.lower())
    return (True, ",".join(existing))

def read_json(path):
    if not os.path.exists(path): return ("missing", None)
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict): return ("unreadable", None)
        return ("ok", data)
    except Exception:
        return ("unreadable", None)

def atomic_write(path, content, mode):
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    tmp = f"{path}.ocx.{os.getpid()}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(content)
    os.chmod(tmp, mode)
    os.replace(tmp, path)

def sha256(s): return hashlib.sha256(s.encode("utf-8")).hexdigest()

action = p["action"]
if action == "provision":
    kind, doc = read_json(settings_path)
    if kind == "unreadable":
        print("OCX_REMOTE_RESULT=" + json.dumps({"ok": False, "reason": "unreadable"}))
        raise SystemExit(0)
    doc = doc if kind == "ok" else {}
    env = dict(doc.get("env")) if isinstance(doc.get("env"), dict) else {}
    cur_proxy = env.get("HTTPS_PROXY")
    cur_ca = env.get("NODE_EXTRA_CA_CERTS")
    owned = (cur_ca is None and cur_proxy is None) or (
        isinstance(cur_ca, str) and cur_ca.strip() == ca_path and (cur_proxy is None or (isinstance(cur_proxy, str) and bool(proxy_re.match(cur_proxy.strip()))))
    )
    if not owned:
        print("OCX_REMOTE_RESULT=" + json.dumps({"ok": False, "reason": "foreign_env"}))
        raise SystemExit(0)
    ok_np, merged_np = merge_no_proxy(env.get("NO_PROXY"))
    if not ok_np:
        print("OCX_REMOTE_RESULT=" + json.dumps({"ok": False, "reason": "foreign_env"}))
        raise SystemExit(0)
    os.makedirs(remote_dir, mode=0o700, exist_ok=True)
    os.chmod(remote_dir, 0o700)
    atomic_write(ca_path, p["caPem"], 0o600)
    if merged_np is not None:
        receipt = {"version": 1, "hadKey": "NO_PROXY" in env, "previous": env.get("NO_PROXY") if isinstance(env.get("NO_PROXY"), str) else None, "written": merged_np}
        atomic_write(receipt_path, json.dumps(receipt, indent=2) + "\\n", 0o600)
        env["NO_PROXY"] = merged_np
    env["HTTPS_PROXY"] = p["proxyUrl"]
    env["NODE_EXTRA_CA_CERTS"] = ca_path
    doc["env"] = env
    atomic_write(settings_path, json.dumps(doc, indent=2) + "\\n", 0o600)
    print("OCX_REMOTE_RESULT=" + json.dumps({"ok": True, "caPath": ca_path, "settingsPath": settings_path}))
elif action == "deprovision":
    changed = False
    kind, doc = read_json(settings_path)
    if kind == "unreadable":
        print("OCX_REMOTE_RESULT=" + json.dumps({"ok": False, "reason": "unreadable"}))
        raise SystemExit(0)
    if kind == "ok":
        env = dict(doc.get("env")) if isinstance(doc.get("env"), dict) else {}
        if isinstance(env.get("NODE_EXTRA_CA_CERTS"), str) and env["NODE_EXTRA_CA_CERTS"].strip() == ca_path:
            env.pop("NODE_EXTRA_CA_CERTS", None)
            if isinstance(env.get("HTTPS_PROXY"), str) and proxy_re.match(env["HTTPS_PROXY"].strip()):
                env.pop("HTTPS_PROXY", None)
            rk, rd = read_json(receipt_path)
            if rk == "ok" and env.get("NO_PROXY") == rd.get("written"):
                if rd.get("hadKey") and isinstance(rd.get("previous"), str):
                    env["NO_PROXY"] = rd["previous"]
                else:
                    env.pop("NO_PROXY", None)
            if env: doc["env"] = env
            else: doc.pop("env", None)
            atomic_write(settings_path, json.dumps(doc, indent=2) + "\\n", 0o600)
            changed = True
    for fp in (ca_path, receipt_path):
        try: os.unlink(fp)
        except OSError: pass
    try: os.rmdir(remote_dir)
    except OSError: pass
    print("OCX_REMOTE_RESULT=" + json.dumps({"ok": True, "settingsChanged": changed}))
elif action == "inspect":
    ca_status = "missing"
    if os.path.exists(ca_path):
        try:
            with open(ca_path, "r", encoding="utf-8") as f:
                pem = f.read().strip() + "\\n"
            ca_status = "match" if sha256(pem) == p["expectedCaSha256"] else "drift"
        except Exception:
            ca_status = "drift"
    settings_kind = "absent"
    token_match = False
    port_match = False
    np_ok = False
    kind, doc = read_json(settings_path)
    if kind == "unreadable":
        settings_kind = "unreadable"
    elif kind == "ok":
        env = doc.get("env") if isinstance(doc.get("env"), dict) else {}
        cur_proxy = env.get("HTTPS_PROXY")
        cur_ca = env.get("NODE_EXTRA_CA_CERTS")
        np_ok = covers_loopback(env.get("NO_PROXY"))
        if cur_proxy is None and cur_ca is None:
            settings_kind = "absent"
        else:
            ca_ours = isinstance(cur_ca, str) and cur_ca.strip() == ca_path
            proxy_ours = cur_proxy is None or (isinstance(cur_proxy, str) and bool(proxy_re.match(cur_proxy.strip())))
            if isinstance(cur_proxy, str) and proxy_re.match(cur_proxy.strip()):
                try:
                    u = urlparse(cur_proxy.strip())
                    port_match = (u.port or 80) == p["remotePort"]
                    token_match = bool(p.get("expectedProxyUrlSha256")) and sha256(cur_proxy.strip()) == p["expectedProxyUrlSha256"]
                except Exception:
                    pass
            if ca_ours and proxy_ours:
                settings_kind = "applied" if (token_match and port_match and np_ok) else "stale"
            else:
                settings_kind = "foreign"
    reachable = False
    try:
        with socket.create_connection(("127.0.0.1", int(p["remotePort"])), timeout=1.5):
            reachable = True
    except OSError:
        reachable = False
    print("OCX_REMOTE_RESULT=" + json.dumps({
        "ok": True, "caStatus": ca_status, "settingsKind": settings_kind,
        "tokenMatch": token_match, "portMatch": port_match,
        "noProxyCoversLoopback": np_ok, "portForwardReachable": reachable,
    }))
`;

  const nodeB64 = Buffer.from(nodeProgram, "utf8").toString("base64");
  const pyB64 = Buffer.from(pythonProgram, "utf8").toString("base64");

  return [
    "set -eu",
    "umask 077",
    `OCX_PAYLOAD_B64='${payloadB64}'`,
    "export OCX_PAYLOAD_B64",
    "if command -v python3 >/dev/null 2>&1; then",
    `  python3 -c "import base64; exec(base64.b64decode('${pyB64}').decode('utf-8'))"`,
    "elif command -v node >/dev/null 2>&1; then",
    `  node -e "eval(Buffer.from('${nodeB64}','base64').toString('utf8'))"`,
    "else",
    `  printf 'OCX_REMOTE_RESULT={"ok":false,"reason":"runtime_missing"}\\n'`,
    "fi",
    "",
  ].join("\n");
}

export type RemoteProvisionFailureReason =
  | "invalid_host"
  | "ca_unavailable"
  | "foreign_env"
  | "client_writers_disabled"
  | "unreadable"
  | "runtime_missing"
  | "ssh_timeout"
  | "ssh_failed";

export type RemoteProvisionResult =
  | { ok: true; host: string; remotePort: number; caPath: string; settingsPath: string }
  | { ok: false; host: string; reason: RemoteProvisionFailureReason; message: string };

export interface ProvisionRemoteHostOptions {
  host: string;
  remotePort: number;
  configDir?: string;
  runner?: RemoteSshRunner;
  timeoutMs?: number;
}

/**
 * Provision public CA (`~/.opencodex-remote/ca.pem`) and `~/.claude/settings.json` on a remote host.
 * Refuses to overwrite foreign proxies or invalid JSON, and never transmits any private key.
 */
export async function provisionRemoteHost(options: ProvisionRemoteHostOptions): Promise<RemoteProvisionResult> {
  const off = clientWriteRefusal();
  if (off) return { ok: false, host: options.host, reason: "client_writers_disabled", message: off };
  let host: string;
  let remotePort: number;
  try {
    host = assertValidRemoteSshHost(options.host);
    remotePort = assertValidTunnelPort(options.remotePort, "remotePort");
  } catch (error) {
    return { ok: false, host: options.host, reason: "invalid_host", message: error instanceof Error ? error.message : String(error) };
  }

  const configDir = options.configDir ?? getConfigDir();
  let caPem: string;
  let proxyUrl: string;
  try {
    const ca = ensureLocalInterceptCa(configDir);
    caPem = assertPublicCaPemOnly(ca.certPem);
    const token = ensureClaudeInterceptProxyToken(configDir);
    proxyUrl = buildClaudeInterceptEnv(remotePort, REMOTE_CA_RELATIVE_PATH, token).HTTPS_PROXY;
  } catch (error) {
    return {
      ok: false,
      host,
      reason: "ca_unavailable",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const script = buildRemotePosixShScript("provision", {
    action: "provision",
    caPem,
    proxyUrl,
    loopbackEntries: [...CLAUDE_INTERCEPT_LOOPBACK_NO_PROXY],
  });
  const runner = options.runner ?? defaultRemoteSshRunner;
  // Preparing the certificate and token takes a while. After this line the remote host changes.
  const late = clientWriteRefusal();
  if (late) return { ok: false, host, reason: "client_writers_disabled", message: late };
  const argv = buildRemoteSshExecArgv(host);
  let execResult: RemoteSshExecResult;
  try {
    execResult = await runner(argv, script, options.timeoutMs ?? DEFAULT_REMOTE_SSH_TIMEOUT_MS);
  } catch (error) {
    return { ok: false, host, reason: "ssh_failed", message: error instanceof Error ? error.message : String(error) };
  }
  if (execResult.timedOut) {
    return { ok: false, host, reason: "ssh_timeout", message: `SSH connection to ${host} timed out` };
  }
  const parsed = parseRemoteResultLine(execResult.stdout);
  if (!parsed) {
    return {
      ok: false,
      host,
      reason: "ssh_failed",
      message: execResult.stderr.trim() || `SSH exited with code ${execResult.exitCode}`,
    };
  }
  if (parsed.ok !== true) {
    const reason = (typeof parsed.reason === "string" ? parsed.reason : "ssh_failed") as RemoteProvisionFailureReason;
    const message = reason === "foreign_env"
      ? `Remote ~/.claude/settings.json on ${host} has a non-opencodex HTTPS_PROXY or NODE_EXTRA_CA_CERTS; refused to overwrite.`
      : reason === "unreadable"
        ? `Remote ~/.claude/settings.json on ${host} is not valid JSON; refused to overwrite.`
        : reason === "runtime_missing"
          ? `Remote host ${host} has neither node nor python3 on PATH.`
          : `Remote provisioning on ${host} failed (${reason}).`;
    return { ok: false, host, reason, message };
  }
  return {
    ok: true,
    host,
    remotePort,
    caPath: typeof parsed.caPath === "string" ? parsed.caPath : `~/${REMOTE_CA_RELATIVE_PATH}`,
    settingsPath: typeof parsed.settingsPath === "string" ? parsed.settingsPath : "~/.claude/settings.json",
  };
}

export type RemoteDeprovisionResult =
  | { ok: true; host: string; settingsChanged: boolean }
  | { ok: false; host: string; reason: RemoteProvisionFailureReason; message: string };

export interface DeprovisionRemoteHostOptions {
  host: string;
  configDir?: string;
  runner?: RemoteSshRunner;
  timeoutMs?: number;
}

/** Remove OpenCodex-owned proxy env, restore NO_PROXY receipt, and delete remote `~/.opencodex-remote/ca.pem`. */
export async function deprovisionRemoteHost(options: DeprovisionRemoteHostOptions): Promise<RemoteDeprovisionResult> {
  let host: string;
  try {
    host = assertValidRemoteSshHost(options.host);
  } catch (error) {
    return { ok: false, host: options.host, reason: "invalid_host", message: error instanceof Error ? error.message : String(error) };
  }
  const script = buildRemotePosixShScript("deprovision", { action: "deprovision" });
  const runner = options.runner ?? defaultRemoteSshRunner;
  let execResult: RemoteSshExecResult;
  try {
    execResult = await runner(buildRemoteSshExecArgv(host), script, options.timeoutMs ?? DEFAULT_REMOTE_SSH_TIMEOUT_MS);
  } catch (error) {
    return { ok: false, host, reason: "ssh_failed", message: error instanceof Error ? error.message : String(error) };
  }
  if (execResult.timedOut) {
    return { ok: false, host, reason: "ssh_timeout", message: `SSH connection to ${host} timed out` };
  }
  const parsed = parseRemoteResultLine(execResult.stdout);
  if (!parsed) {
    return { ok: false, host, reason: "ssh_failed", message: execResult.stderr.trim() || `SSH exited with code ${execResult.exitCode}` };
  }
  if (parsed.ok !== true) {
    const reason = (typeof parsed.reason === "string" ? parsed.reason : "ssh_failed") as RemoteProvisionFailureReason;
    return { ok: false, host, reason, message: `Remote cleanup on ${host} failed (${reason}).` };
  }
  return { ok: true, host, settingsChanged: parsed.settingsChanged === true };
}

export type RemoteInspectionResult =
  | {
    ok: true;
    host: string;
    remotePort: number;
    caStatus: "match" | "drift" | "missing";
    settingsKind: "applied" | "stale" | "absent" | "foreign" | "unreadable";
    tokenMatch: boolean;
    portMatch: boolean;
    noProxyCoversLoopback: boolean;
    portForwardReachable: boolean;
  }
  | { ok: false; host: string; reason: RemoteProvisionFailureReason; message: string };

export interface InspectRemoteHostOptions {
  host: string;
  remotePort: number;
  configDir?: string;
  runner?: RemoteSshRunner;
  timeoutMs?: number;
}

/** Read-only remote probe: checks CA fingerprint, settings ownership/drift, and remote port forward reachability. */
export async function inspectRemoteHost(options: InspectRemoteHostOptions): Promise<RemoteInspectionResult> {
  let host: string;
  let remotePort: number;
  try {
    host = assertValidRemoteSshHost(options.host);
    remotePort = assertValidTunnelPort(options.remotePort, "remotePort");
  } catch (error) {
    return { ok: false, host: options.host, reason: "invalid_host", message: error instanceof Error ? error.message : String(error) };
  }

  const configDir = options.configDir ?? getConfigDir();
  let expectedCaSha256 = "";
  try {
    const localPem = assertPublicCaPemOnly(readFileSync(claudeInterceptCaCertPath(configDir), "utf8"));
    expectedCaSha256 = sha256Hex(localPem);
  } catch {
    expectedCaSha256 = "";
  }
  const token = readClaudeInterceptProxyToken(configDir);
  const expectedProxyUrlSha256 = token
    ? sha256Hex(buildClaudeInterceptEnv(remotePort, REMOTE_CA_RELATIVE_PATH, token).HTTPS_PROXY)
    : "";

  const script = buildRemotePosixShScript("inspect", {
    action: "inspect",
    remotePort,
    expectedCaSha256,
    expectedProxyUrlSha256,
    loopbackEntries: [...CLAUDE_INTERCEPT_LOOPBACK_NO_PROXY],
  });
  const runner = options.runner ?? defaultRemoteSshRunner;
  let execResult: RemoteSshExecResult;
  try {
    execResult = await runner(buildRemoteSshExecArgv(host), script, options.timeoutMs ?? DEFAULT_REMOTE_SSH_TIMEOUT_MS);
  } catch (error) {
    return { ok: false, host, reason: "ssh_failed", message: error instanceof Error ? error.message : String(error) };
  }
  if (execResult.timedOut) {
    return { ok: false, host, reason: "ssh_timeout", message: `SSH probe to ${host} timed out` };
  }
  const parsed = parseRemoteResultLine(execResult.stdout);
  if (!parsed || parsed.ok !== true) {
    const reason = (typeof parsed?.reason === "string" ? parsed.reason : "ssh_failed") as RemoteProvisionFailureReason;
    return { ok: false, host, reason, message: execResult.stderr.trim() || `SSH probe to ${host} failed` };
  }
  return {
    ok: true,
    host,
    remotePort,
    caStatus: parsed.caStatus === "match" || parsed.caStatus === "drift" ? parsed.caStatus : "missing",
    settingsKind: (parsed.settingsKind === "applied" || parsed.settingsKind === "stale" || parsed.settingsKind === "foreign" || parsed.settingsKind === "unreadable")
      ? parsed.settingsKind
      : "absent",
    tokenMatch: parsed.tokenMatch === true,
    portMatch: parsed.portMatch === true,
    noProxyCoversLoopback: parsed.noProxyCoversLoopback === true,
    portForwardReachable: parsed.portForwardReachable === true,
  };
}
