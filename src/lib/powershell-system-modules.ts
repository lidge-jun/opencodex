import { quotePowerShell } from "./powershell-quote.mjs";

/**
 * Load the named Windows PowerShell 5.1 modules from its own folder and turn automatic loading off.
 *
 * The first cmdlet that is not loaded yet makes PowerShell look through every installed module, and it
 * keeps the result per user profile. With a new profile and many modules that alone can use up the time
 * limit of a helper: on a hosted runner a process query that relied on it was stopped at 5 s, while one
 * that names its modules answered in 0.3 s. It also lets a module that comes earlier on PSModulePath
 * replace the cmdlet. Name Utility before CimCmdlets, whose manifest needs Set-Alias.
 * desktop-supervision.mjs has its own copy because Node imports it without TypeScript.
 */
export function loadSystemPowerShellModules(...names: readonly string[]): string {
  let script = "$PSModuleAutoLoadingPreference='None';";
  for (const name of names) {
    script += " Import-Module ([IO.Path]::Combine($PSHOME,'Modules'," + quotePowerShell(name) + "," + quotePowerShell(name + ".psd1") + ")) -ErrorAction Stop;";
  }
  return script;
}
