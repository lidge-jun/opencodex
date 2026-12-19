# Behavioral driver for the Windows tray liveness predicate and tray UI state.
#
# Loads the REAL Test-TrayHealthOnline / Update-TrayState functions out of
# src/tray/windows-tray.ps1 via the PowerShell AST (function definitions only - the
# top-level tray UI never runs). The Predicate scenario exercises the pure predicate with
# ConvertFrom-Json objects and never loads WinForms. The UI scenarios replace the WinForms
# controls with plain objects and drive the real Update-TrayState against the disposable
# listener whose address the caller wrote to runtime-port.json.
param(
  [Parameter(Mandatory = $true)][string]$TrayScriptPath,
  [Parameter(Mandatory = $true)][string]$CodexHome,
  [Parameter(Mandatory = $true)][string]$OpenCodexHome,
  [Parameter(Mandatory = $true)][string]$ResultPath,
  [ValidateSet("Predicate", "ClientSequence", "RestartPid", "StartupProtected", "ReconnectSafety", "StopWatchdog")][string]$Scenario = "Predicate"
)
$ErrorActionPreference = "Stop"

$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($TrayScriptPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) { throw "tray script parse failed: $($parseErrors[0].Message)" }

if ($Scenario -eq "Predicate") {
  $wanted = @("Test-TrayHealthOnline")
} elseif ($Scenario -eq "StopWatchdog") {
  $wanted = @("Get-StopWatchdogSeconds", "Set-PendingAction")
} else {
  $wanted = @(
    "Get-TrayText",
    "Maintain-UpdateBadgeProbe",
    "Invoke-StartupHealthProbe",
    "Complete-PendingAction",
    "Read-ListenTarget",
    "Read-JsonUrl",
    "Test-TrayHealthOnline",
    "Update-TrayState"
  )
}
$definitions = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)
$loaded = @()
foreach ($fn in $definitions) {
  if ($wanted -contains $fn.Name) {
    # Dot-source the full definition extent so each function keeps its declared params.
    . ([ScriptBlock]::Create($fn.Extent.Text))
    $loaded += $fn.Name
  }
}
$missing = @($wanted | Where-Object { $loaded -notcontains $_ })
if ($missing.Count -gt 0) { throw "tray script is missing functions: $($missing -join ', ')" }

if ($Scenario -eq "Predicate") {
  $cases = @(
    [PSCustomObject]@{ Name = "homeOk"; Json = '{"status":"ok","service":"opencodex","pid":4242,"port":10100}'; Port = 10100; TargetPid = 4242 }
    [PSCustomObject]@{ Name = "homeOkNoTargetPid"; Json = '{"status":"ok","service":"opencodex","pid":4242,"port":10100}'; Port = 10100; TargetPid = $null }
    [PSCustomObject]@{ Name = "clientOk"; Json = '{"service":"opencodex","role":"client","pid":4343,"port":10100}'; Port = 10100; TargetPid = 4343 }
    [PSCustomObject]@{ Name = "clientOkNoTargetPid"; Json = '{"service":"opencodex","role":"client","pid":4343,"port":10100}'; Port = 10100; TargetPid = $null }
    [PSCustomObject]@{ Name = "nullHealth"; Json = $null; Port = 10100; TargetPid = 4242 }
    [PSCustomObject]@{ Name = "missingStatusAndRole"; Json = '{"service":"opencodex","pid":4242,"port":10100}'; Port = 10100; TargetPid = 4242 }
    [PSCustomObject]@{ Name = "explicitNullStatus"; Json = '{"status":null,"service":"opencodex","role":"client","pid":4242,"port":10100}'; Port = 10100; TargetPid = 4242 }
    [PSCustomObject]@{ Name = "emptyStatus"; Json = '{"status":"","service":"opencodex","role":"client","pid":4242,"port":10100}'; Port = 10100; TargetPid = 4242 }
    [PSCustomObject]@{ Name = "errorStatusWithClientRole"; Json = '{"status":"error","service":"opencodex","role":"client","pid":4242,"port":10100}'; Port = 10100; TargetPid = 4242 }
    [PSCustomObject]@{ Name = "arrayStatusWithClientRole"; Json = '{"status":["ok"],"service":"opencodex","role":"client","pid":4242,"port":10100}'; Port = 10100; TargetPid = 4242 }
    [PSCustomObject]@{ Name = "arrayStatusMultipleWithClientRole"; Json = '{"status":["ok","ok"],"service":"opencodex","role":"client","pid":4242,"port":10100}'; Port = 10100; TargetPid = 4242 }
    [PSCustomObject]@{ Name = "nullRole"; Json = '{"role":null,"service":"opencodex","pid":4343,"port":10100}'; Port = 10100; TargetPid = 4343 }
    [PSCustomObject]@{ Name = "emptyRole"; Json = '{"role":"","service":"opencodex","pid":4343,"port":10100}'; Port = 10100; TargetPid = 4343 }
    [PSCustomObject]@{ Name = "wrongRole"; Json = '{"role":"hub","service":"opencodex","pid":4343,"port":10100}'; Port = 10100; TargetPid = 4343 }
    [PSCustomObject]@{ Name = "arrayRole"; Json = '{"role":["client"],"service":"opencodex","pid":4343,"port":10100}'; Port = 10100; TargetPid = 4343 }
    [PSCustomObject]@{ Name = "arrayRoleMultiple"; Json = '{"role":["client","client"],"service":"opencodex","pid":4343,"port":10100}'; Port = 10100; TargetPid = 4343 }
    [PSCustomObject]@{ Name = "wrongServiceHome"; Json = '{"status":"ok","service":"other","pid":4242,"port":10100}'; Port = 10100; TargetPid = 4242 }
    [PSCustomObject]@{ Name = "wrongServiceClient"; Json = '{"role":"client","service":"other","pid":4343,"port":10100}'; Port = 10100; TargetPid = 4343 }
    [PSCustomObject]@{ Name = "missingService"; Json = '{"status":"ok","pid":4242,"port":10100}'; Port = 10100; TargetPid = 4242 }
    [PSCustomObject]@{ Name = "wrongPortHome"; Json = '{"status":"ok","service":"opencodex","pid":4242,"port":10100}'; Port = 10101; TargetPid = 4242 }
    [PSCustomObject]@{ Name = "wrongPortClient"; Json = '{"service":"opencodex","role":"client","pid":4343,"port":10100}'; Port = 10101; TargetPid = 4343 }
    [PSCustomObject]@{ Name = "staleTargetPidHome"; Json = '{"status":"ok","service":"opencodex","pid":4242,"port":10100}'; Port = 10100; TargetPid = 9999 }
    [PSCustomObject]@{ Name = "staleTargetPidClient"; Json = '{"service":"opencodex","role":"client","pid":4343,"port":10100}'; Port = 10100; TargetPid = 9999 }
    [PSCustomObject]@{ Name = "malformedPortHome"; Json = '{"status":"ok","service":"opencodex","pid":4242,"port":"abc"}'; Port = 10100; TargetPid = 4242 }
    [PSCustomObject]@{ Name = "malformedPortClient"; Json = '{"service":"opencodex","role":"client","pid":4343,"port":"abc"}'; Port = 10100; TargetPid = 4343 }
    [PSCustomObject]@{ Name = "malformedPidHome"; Json = '{"status":"ok","service":"opencodex","pid":"abc","port":10100}'; Port = 10100; TargetPid = 4242 }
    [PSCustomObject]@{ Name = "malformedPidClient"; Json = '{"service":"opencodex","role":"client","pid":"abc","port":10100}'; Port = 10100; TargetPid = 4343 }
    [PSCustomObject]@{ Name = "malformedPidNoTargetPid"; Json = '{"status":"ok","service":"opencodex","pid":"abc","port":10100}'; Port = 10100; TargetPid = $null }
    [PSCustomObject]@{ Name = "malformedTargetPid"; Json = '{"service":"opencodex","role":"client","pid":4343,"port":10100}'; Port = 10100; TargetPid = "abc" }
    [PSCustomObject]@{ Name = "oversizedPort"; Json = '{"status":"ok","service":"opencodex","pid":4242,"port":2147483648}'; Port = 10100; TargetPid = 4242 }
    [PSCustomObject]@{ Name = "missingPidNoTargetPid"; Json = '{"status":"ok","service":"opencodex","port":10100}'; Port = 10100; TargetPid = $null }
  )
  $results = [ordered]@{}
  foreach ($case in $cases) {
    $health = $null
    if ($null -ne $case.Json) { $health = $case.Json | ConvertFrom-Json }
    $results[$case.Name] = [bool](Test-TrayHealthOnline $health ([int]$case.Port) $case.TargetPid)
  }
  $payload = [ordered]@{
    scenario = "Predicate"
    results = $results
  }
  [System.IO.File]::WriteAllText($ResultPath, ($payload | ConvertTo-Json -Depth 8 -Compress), (New-Object System.Text.UTF8Encoding($false)))
  exit 0
}

# Complete-PendingAction names ToolTipIcon in its balloon call. The tray script loads
# WinForms at its top level, which this driver never runs, so load it here for the enum.
Add-Type -AssemblyName System.Windows.Forms

$BunPath = "unused"
$CliPath = "unused"
$BunRuntimeSource = "process"
$CodexHome = $CodexHome
$OpenCodexHome = $OpenCodexHome
$HostPid = 0
$heartbeatPath = Join-Path $OpenCodexHome "tray-heartbeat.json"
$actionLogPath = Join-Path $OpenCodexHome "tray-actions.log"
$global:actionLog = New-Object System.Collections.ArrayList
$global:trayNotifications = New-Object System.Collections.ArrayList
$script:probeStarts = 0
$script:startupProbeThrows = $false

function Write-ActionLog([string]$Message) { [void]$global:actionLog.Add($Message) }
function Maintain-UpdateBadgeProbe([long]$Now) { }
function Stop-StartupHealthProbe { }
function Complete-StartupHealthProbe { }
function Parse-StartupHealthText([string]$Text) { return $null }
# Replace the loaded launcher with a deterministic stand-in; Update-TrayState's
# Invoke-StartupHealthProbe wrapper remains the real one under test.
function Start-StartupHealthProbe {
  $script:probeStarts++
  if ($script:startupProbeThrows) { throw "simulated probe failure" }
  # Only StartupProtected models a settled probe; other scenarios stay unavailable.
  if ($Scenario -eq "StartupProtected") {
    $script:startupHealth = [PSCustomObject]@{ status = "protected"; rebootSafe = $true }
  }
}
function Start-OcxCommand([string[]]$CommandArgs, [switch]$TrackExit) {
  [void]$global:actionLog.Add("ocx:" + ($CommandArgs -join " "))
  return $false
}

function Invoke-TrayStateForTest {
  Update-TrayState
}

# WinForms stand-ins: Update-TrayState only sets plain properties on these.
$statusItem = [PSCustomObject]@{ Text = ""; Enabled = $false }
$safetyItem = [PSCustomObject]@{ Text = "" }
$notify = New-Object PSObject
$notify | Add-Member -MemberType NoteProperty -Name Text -Value ""
$notify | Add-Member -MemberType NoteProperty -Name Icon -Value $null
$notify | Add-Member -MemberType ScriptMethod -Name ShowBalloonTip -Value {
  param($timeout, $title, $text, $icon)
  [void]$global:trayNotifications.Add([ordered]@{ title = $title; text = $text })
}
$startItem = [PSCustomObject]@{ Enabled = $true }
$stopItem = [PSCustomObject]@{ Enabled = $false }
$restartItem = [PSCustomObject]@{ Enabled = $false }
$onlineIcon = "online-base"
$warningIcon = "warning-base"
$offlineIcon = "offline-base"
$onlineUpdateIcon = "online-update"
$warningUpdateIcon = "warning-update"
$offlineUpdateIcon = "offline-update"
$updateItem = [PSCustomObject]@{ Visible = $false; Enabled = $false }

# Mirror the tray's script-state initialization.
$script:isZh = $false
$script:online = $false
$script:port = 10100
$script:proxyPid = $null
$script:wasOnline = $false
$script:startupHealth = $null
$script:startupHealthCheckedAt = 0L
$script:startupRefreshMs = 20000L
$script:startupProbeProcess = $null
$script:startupProbeOutputTask = $null
$script:startupProbeErrorTask = $null
$script:startupProbeTerminating = $false
$script:startupProbeStarted = 0L
$script:startupProbeTimeoutMs = 30000L
$script:updateAvailable = $false
$script:updateBadgeObservedAt = 0L
$script:updateBadgeAttemptAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$script:updateBadgeRefreshMs = 60000L
$script:updateBadgeExpiryMs = 180000L
$script:updateBadgeTimeoutMs = 12000L
$script:updateBadgeMaxBytesPerStream = 16384
$script:updateBadgeProcess = $null
$script:updateBadgeOutputTask = $null
$script:updateBadgeErrorTask = $null
$script:updateBadgeStarted = 0L
$script:updateBadgeTerminating = $false
$script:pendingAction = $null
$script:pendingStarted = 0L
$script:pendingDeadline = 0L
$script:pendingOldProxyPid = $null
$script:pendingProcess = $null

function Get-TickSnapshot {
  $startupStatus = $null
  if ($null -ne $script:startupHealth) { $startupStatus = $script:startupHealth.status }
  return [ordered]@{
    online = [bool]$script:online
    proxyPid = $script:proxyPid
    port = [int]$script:port
    statusText = $statusItem.Text
    notifyText = $notify.Text
    notifyIcon = $notify.Icon
    safetyText = $safetyItem.Text
    startEnabled = [bool]$startItem.Enabled
    stopEnabled = [bool]$stopItem.Enabled
    restartEnabled = [bool]$restartItem.Enabled
    updateVisible = [bool]$updateItem.Visible
    updateEnabled = [bool]$updateItem.Enabled
    pendingAction = $script:pendingAction
    startupHealthNull = [bool]($null -eq $script:startupHealth)
    startupHealthStatus = $startupStatus
    probeStarts = [int]$script:probeStarts
    notificationCount = [int]$global:trayNotifications.Count
    actionLogCount = [int]$global:actionLog.Count
  }
}

$ticks = New-Object System.Collections.ArrayList
if ($Scenario -eq "ClientSequence") {
  for ($i = 0; $i -lt 3; $i++) {
    Invoke-TrayStateForTest
    [void]$ticks.Add((Get-TickSnapshot))
  }
} elseif ($Scenario -eq "StartupProtected") {
  $script:startupHealth = [PSCustomObject]@{ status = "protected"; rebootSafe = $true }
  Update-TrayState
  [void]$ticks.Add((Get-TickSnapshot))
} elseif ($Scenario -eq "ReconnectSafety") {
  $script:startupHealth = [PSCustomObject]@{ status = "protected"; rebootSafe = $true }
  $script:startupHealthCheckedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  # Seed the state after an outage: cached diagnostic retained, previous tick offline.
  $script:wasOnline = $false
  $script:startupProbeThrows = $true
  Invoke-TrayStateForTest
  [void]$ticks.Add((Get-TickSnapshot))
} elseif ($Scenario -eq "StopWatchdog") {
  foreach ($value in @($null, "120000", "000000000000120000", "bad", "9007199254740992", "9007199254740991", "0009007199254740992")) {
    if ($null -eq $value) { [Environment]::SetEnvironmentVariable("OCX_STOP_DEADLINE_MS", $null, "Process") }
    else { [Environment]::SetEnvironmentVariable("OCX_STOP_DEADLINE_MS", $value, "Process") }
    $watchdog = [long](Get-StopWatchdogSeconds)
    $script:pendingAction = $null
    [void]$ticks.Add([ordered]@{
      value = $value
      watchdog = $watchdog
      stopAccepted = [bool](Set-PendingAction "Stop Proxy" $watchdog)
    })
  }
} elseif ($Scenario -eq "RestartPid") {
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $script:online = $true
  $script:wasOnline = $true
  $script:proxyPid = 4242
  $script:pendingAction = "Restart Proxy"
  $script:pendingStarted = $now - 4000
  $script:pendingDeadline = $now + 60000
  $script:pendingOldProxyPid = 4242
  $script:pendingProcess = $null
  for ($i = 0; $i -lt 3; $i++) {
    Update-TrayState
    [void]$ticks.Add((Get-TickSnapshot))
  }
}

$payload = [ordered]@{
  scenario = $Scenario
  ticks = [object[]]($ticks.ToArray())
  notifications = [object[]]($global:trayNotifications.ToArray())
  actionLog = [object[]]($global:actionLog.ToArray())
  probeStarts = [int]$script:probeStarts
}
[System.IO.File]::WriteAllText($ResultPath, ($payload | ConvertTo-Json -Depth 8 -Compress), (New-Object System.Text.UTF8Encoding($false)))
