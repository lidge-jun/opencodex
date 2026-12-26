import { lstatSync, type BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { waitForSubprocessExit } from "../lib/bounded-subprocess";
import { resolveTrustedWindowsPowerShellExe } from "../lib/windows-elevation";
import { windowsPrivateEntriesAclMatches, WINDOWS_OWNER_ACL_TIMEOUT_MS } from "../lib/windows-owner-acl";
import { workerEnv } from "./skydive-worker";

// Windows PowerShell's FileStream.GetAccessControl() queries the open handle.
// Deny in-place writes but allow an atomic switch while the old handle is open.
// No destination is accepted from a second, path-based read. Emit the private
// ACL protocol for the existing owner/DACL policy and one bounded payload.
const READ_PREFERENCE = String.raw`
$ErrorActionPreference='Stop'
try {
  [Console]::OutputEncoding=[Text.Encoding]::ASCII
  $file=[IO.File]::Open($env:OCX_SKYDIVE_PREF,'Open','Read','Read, Delete')
  try {
    if ($file.Length -gt 4096 -or !$file.CanSeek) { exit 3 }
    $descriptor=$file.GetAccessControl().GetSecurityDescriptorBinaryForm()
    $raw=[Security.AccessControl.RawSecurityDescriptor]::new([byte[]]$descriptor,0)
    $dacl=$raw.DiscretionaryAcl
    if ($null -eq $dacl -or $dacl.Count -gt 3) { exit 3 }
    $who=[Security.Principal.WindowsIdentity]::GetCurrent()
    $principal=[Security.Principal.WindowsPrincipal]::new($who)
    $admin=[Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
    [Console]::WriteLine(('U|{0}|{1}|{2}' -f $who.User.Value,$who.Owner.Value,$principal.IsInRole($admin)))
    [Console]::WriteLine(('E|0|{0}|{1}|{2}' -f $raw.Owner.Value,[int]$raw.ControlFlags,$dacl.Count))
    foreach ($ace in $dacl) {
      if ($ace -isnot [Security.AccessControl.CommonAce]) { exit 3 }
      [Console]::WriteLine(('A|0|{0}|{1}|{2}|{3}|{4}' -f [int]$ace.AceType,[int]$ace.AceFlags,[int]$ace.AccessMask,$ace.SecurityIdentifier.Value,$ace.IsCallback))
    }
    $data=[IO.BinaryReader]::new($file).ReadBytes(4097)
    if (!$data.Length -or $data.Length -ne $file.Length -or $data.Length -gt 4096) { exit 3 }
    [Console]::WriteLine('END')
    [Console]::WriteLine([Convert]::ToBase64String($data))
  } finally { $file.Dispose() }
  exit 0
} catch { exit 3 }
`;

export function verifiedPreference(output: string, file: string): string | undefined {
  const lines = output.replace(/\r\n/g, "\n").split("\n");
  if (lines.pop() !== "") return;
  const data = lines.pop();
  if (!data || data.length > 5464 || !windowsPrivateEntriesAclMatches(
    lines.join("\n"), [{ path: file, directory: false }],
  )) return;
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > 4096 || bytes.toString("base64") !== data) return;
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function reader(file: string) {
  return {
    cmd: [
      resolveTrustedWindowsPowerShellExe(), "-NoLogo", "-NoProfile", "-NonInteractive",
      "-EncodedCommand", Buffer.from(READ_PREFERENCE, "utf16le").toString("base64"),
    ],
    env: { ...workerEnv(tmpdir()), OCX_SKYDIVE_PREF: file },
    stdin: "ignore" as const, stdout: "pipe" as const, stderr: "ignore" as const, windowsHide: true,
  };
}

function regularFile(now: BigIntStats, before = now): boolean {
  return now.isFile() && now.nlink === 1n && now.size <= 4096n &&
    now.dev === before.dev && now.ino === before.ino;
}

// Only the standalone set command enters the synchronous atomic writer.
// An unreadable draft must never replace the current screen destination.
export function windowsDraft(file: string): string | undefined {
  const before = lstatSync(file, { bigint: true });
  if (!regularFile(before)) return;
  const result = Bun.spawnSync({ ...reader(file), timeout: WINDOWS_OWNER_ACL_TIMEOUT_MS });
  if (!result.success || result.exitedDueToTimeout || !regularFile(lstatSync(file, { bigint: true }), before)) return;
  return verifiedPreference(result.stdout.toString(), file);
}

export async function windowsPreference(file: string, signal?: AbortSignal): Promise<string | undefined> {
  if (process.platform !== "win32" || signal?.aborted) return;
  const before = await lstat(file, { bigint: true });
  if (!regularFile(before) || signal?.aborted) return;
  const proc = Bun.spawn(reader(file));
  const cancel = () => { if (proc.exitCode === null) proc.kill(); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const output = new Response(proc.stdout).text().catch(() => "");
    const { exitCode, timedOut } = await waitForSubprocessExit(proc, WINDOWS_OWNER_ACL_TIMEOUT_MS, 0);
    if (exitCode !== 0 || timedOut || signal?.aborted) return;
    // Reject a concurrent switch as well as ordinary links. These observations
    // guard the name only. Authority and bytes come from the same stream above.
    const now = await lstat(file, { bigint: true });
    if (signal?.aborted || !regularFile(now, before)) return;
    return verifiedPreference(await output, file);
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}
