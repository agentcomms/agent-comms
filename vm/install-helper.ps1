#Requires -RunAsAdministrator
# Installs helper.ps1 where only administrators can change it, and lets one Windows account start it.
# With -HelperOnly it replaces an older helper.ps1 and leaves the rest as it is.
param([Parameter(Mandatory, ParameterSetName = 'All')][ValidatePattern('^S-1-(5-21|12-1)-[\d-]+$')][string]$User, [Parameter(Mandatory, ParameterSetName = 'Helper')][switch]$HelperOnly, [ValidatePattern('^[A-Z]:\\[\w\\-]+$')][string]$Root = "$env:SystemDrive\AgentVMs")
$ErrorActionPreference = 'Stop'
$program = Join-Path $env:ProgramFiles 'agent-comms'
$exchange = Join-Path $env:ProgramData 'agent-comms'
$task = 'agent-comms VMs'
function Set-Rights([string]$path, [string[]]$grants) {
  icacls $path /setowner '*S-1-5-32-544' /T /C /Q | Out-Null
  icacls $path /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' @grants /Q | Out-Null
  if ($LASTEXITCODE) { throw "Could not set the rights of $path." }
}
$log = 'nothing done yet'
try {
  if ($HelperOnly) {
    if (-not (Test-Path "$program\config.json")) { throw 'The helper was never installed.' }
    Copy-Item (Join-Path $PSScriptRoot 'helper.ps1') "$program\helper.ps1" -Force
    # Older ones had 15 minutes, too short for Windows from a slow disk. The rights stay as they are.
    $scheduler = New-Object -ComObject Schedule.Service
    $scheduler.Connect()
    $folder = $scheduler.GetFolder('\')
    $now = $folder.GetTask($task)
    if ($now.Definition.Settings.ExecutionTimeLimit -ne 'PT45M') {
      $rights = $now.GetSecurityDescriptor(4)
      $definition = $now.Definition
      $definition.Settings.ExecutionTimeLimit = 'PT45M'
      $folder.RegisterTaskDefinition($task, $definition, 4, 'S-1-5-18', $null, 5, $rights) | Out-Null
    }
    Set-Content "$exchange\results\install.txt" 'ok' -Encoding utf8
    return
  }
  New-Item -ItemType Directory -Force $program, "$exchange\requests", "$exchange\results" | Out-Null
  # src/base-disk.ts writes a plain disk. Hyper-V turns it into one that takes only the room it needs.
  $base = "$Root\images\noble-base.vhdx"
  if (-not (Test-Path $base)) {
    Convert-VHD -Path "$Root\images\noble-base.vhd" -DestinationPath "$Root\images\new.vhdx" -VHDType Dynamic
    Resize-VHD -Path "$Root\images\new.vhdx" -SizeBytes 60GB
    Rename-Item "$Root\images\new.vhdx" 'noble-base.vhdx'
    Remove-Item "$Root\images\noble-base.vhd"
  }
  $log = 'disk'
  Set-Rights $program @('*S-1-5-32-545:(OI)(CI)RX')
  Set-Rights $exchange @("*${User}:(OI)(CI)RX")
  Set-Rights "$exchange\requests" @("*${User}:(OI)(CI)M")
  Set-Rights "$exchange\results" @("*${User}:(OI)(CI)RX")
  # Only administrators change the VMs' files, so a request cannot be led to another place on the disk.
  Set-Rights $Root @("*${User}:(OI)(CI)RX", '*S-1-5-83-0:(OI)(CI)RX')
  Set-Rights "$Root\images" @("*${User}:(OI)(CI)RX", '*S-1-5-83-0:(OI)(CI)RX')
  Get-ChildItem "$Root\images" -File | ForEach-Object { icacls $_.FullName /setowner '*S-1-5-32-544' /Q | Out-Null; icacls $_.FullName /reset /Q | Out-Null }
  Set-ItemProperty $base IsReadOnly $true
  $log = 'folders'

  Copy-Item (Join-Path $PSScriptRoot 'helper.ps1') "$program\helper.ps1" -Force
  @{ root = $Root; exchange = $exchange } | ConvertTo-Json | Set-Content "$program\config.json" -Encoding utf8
  $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$program\helper.ps1`""
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances Queue -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 45)
  $as = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
  Register-ScheduledTask -TaskName $task -Action $action -Settings $settings -Principal $as -Description 'Adds, starts and stops the VMs of agent-comms' -Force | Out-Null
  $scheduler = New-Object -ComObject Schedule.Service
  $scheduler.Connect()
  $scheduler.GetFolder('\').GetTask($task).SetSecurityDescriptor("D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;GRGX;;;$User)", 0)
  $log = 'ok'
} catch { $log = "failed after ${log}: $_ $($_.ScriptStackTrace)" }
Set-Content "$exchange\results\install.txt" $log -Encoding utf8
