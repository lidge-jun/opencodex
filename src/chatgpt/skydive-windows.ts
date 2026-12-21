import { lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { waitForSubprocessExit } from "../lib/bounded-subprocess";
import { resolveTrustedWindowsPowerShellExe } from "../lib/windows-elevation";
import { windowsPrivateEntriesAclMatches, WINDOWS_OWNER_ACL_TIMEOUT_MS } from "../lib/windows-owner-acl";
import { workerEnv } from "./skydive-worker";

// Windows PowerShell's FileStream.GetAccessControl() queries the open handle.
// Keep the stream open and deny other writers and renames through the read.
// No destination is accepted from a second, path-based read. Emit the private
// ACL protocol for the existing owner/DACL policy and one bounded payload.
const READ_PREFERENCE = String.raw`
$ErrorActionPreference='Stop'
try {
  [Console]::OutputEncoding=[Text.Encoding]::ASCII
  $file=[IO.File]::Open($env:OCX_SKYDIVE_PREF,'Open','Read','Read')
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

export async function windowsPreference(file: string, signal?: AbortSignal): Promise<string | undefined> {
  if (process.platform !== "win32" || signal?.aborted) return;
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > 4096n || signal?.aborted) return;
  const proc = Bun.spawn([
    resolveTrustedWindowsPowerShellExe(), "-NoLogo", "-NoProfile", "-NonInteractive",
    "-EncodedCommand", Buffer.from(READ_PREFERENCE, "utf16le").toString("base64"),
  ], {
    env: { ...workerEnv(tmpdir()), OCX_SKYDIVE_PREF: file },
    stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true,
  });
  const cancel = () => { if (proc.exitCode === null) proc.kill(); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const output = new Response(proc.stdout).text().catch(() => "");
    const { exitCode, timedOut } = await waitForSubprocessExit(proc, WINDOWS_OWNER_ACL_TIMEOUT_MS, 0);
    if (exitCode !== 0 || timedOut || signal?.aborted) return;
    // Reject a concurrent switch as well as ordinary links. These observations
    // guard the name only. Authority and bytes come from the same stream above.
    const now = await lstat(file, { bigint: true });
    if (!now.isFile() || now.nlink !== 1n || now.dev !== before.dev || now.ino !== before.ino) return;
    return verifiedPreference(await output, file);
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}
