import { quotePowerShell } from "../../src/lib/powershell-quote.mjs";

function posixQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** The form every Remote Workspace server has given its codes: three groups of four, without 0, 1, I and O. */
export function isRemoteWorkspacePairingCode(code: unknown): code is string {
  return typeof code === "string" && /^[2-9A-HJ-NP-Z]{4}(?:-[2-9A-HJ-NP-Z]{4}){2}$/.test(code);
}

/** Technical shell samples; kept outside JSX/i18n because command syntax is not prose. Empty for anything but a pairing code. */
export function remoteWorkspacePairingCommands(code: string, hubOrigin: string): {
  posix: string;
  powershell: string;
} {
  if (!isRemoteWorkspacePairingCode(code)) return { posix: "", powershell: "" };
  return {
    posix: `printf '%s\\n' ${posixQuote(code)} | ocx remote-workspace pair ${posixQuote(hubOrigin)} --pairing-code-stdin --root "$PWD" && ocx remote-workspace agent`,
    powershell: `$pairingCode = ${quotePowerShell(code)}; $pairingCode | ocx remote-workspace pair ${quotePowerShell(hubOrigin)} --pairing-code-stdin --root (Get-Location).Path; if ($LASTEXITCODE -eq 0) { ocx remote-workspace agent }`,
  };
}
