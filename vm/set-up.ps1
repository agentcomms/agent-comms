# Prepares this PC for the agents' VMs. It asks Windows for administrator rights only for the steps that need them.
#   -Root D:\AgentVMs   the folder for the VMs. With it, this file asks nothing.
#   -Check              only says what is there and what is missing, and changes nothing.
#   -Config FILE        only for tests of -Check: what the installed helper would have written.
# Exit codes: 0 ready, 1 failed or something is missing, 2 (only with -Check) nothing is in the way, but it is not prepared yet, 3 restart this PC, then run it again.
param([string]$Root, [switch]$Check, [string]$Config = "$env:ProgramFiles\agent-comms\config.json")
$ErrorActionPreference = 'Stop'
$here = Split-Path $PSScriptRoot
# The board as one program. Without it, Node runs the board.
$program = Join-Path $here 'bin\agent-comms.exe'
function Invoke-AsAdmin([string]$command) {
  $code = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
  try { (Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $code).ExitCode }
  catch { throw 'Windows did not get your approval, so nothing was changed.' }
}
function Get-NodeVersion { if (Get-Command node -ErrorAction SilentlyContinue) { "$(& node --version)" } }
function Test-Node([string]$version) { $version -match '^v(\d+)\.' -and [int]$Matches[1] -ge 24 }
# Windows sometimes answers "Shutting down" when it has just closed the part that knows. Asked again, it answers.
function Read-Windows([string]$class, [string]$filter) {
  for ($try = 1; ; $try++) {
    try { if ($filter) { return Get-CimInstance $class -Filter $filter } else { return Get-CimInstance $class } }
    catch { if ($try -eq 3) { throw }; Start-Sleep 1 }
  }
}
function Get-HyperV { Read-Windows Win32_OptionalFeature "Name='Microsoft-Hyper-V-All'" }
# Hyper-V can count as on before the restart that it needs. Its service runs only after it.
function Test-HyperVRuns { (Get-Service vmms -ErrorAction SilentlyContinue).Status -eq 'Running' }
function Get-Folder([string]$path) {
  $path = $path.Trim().Trim('"').Replace('/', '\').TrimEnd('\')
  if ($path -notmatch '^[A-Za-z]:\\[\w\\-]+$') { throw 'Give a folder of its own on a disk, such as D:\AgentVMs, without spaces.' }
  $path.Substring(0, 1).ToUpper() + $path.Substring(1)
}
function Assert-Room([string]$path) {
  # The helper closes this folder for everyone but administrators, so nothing else may be in it.
  if ((Test-Path $path) -and (Get-ChildItem $path -Force | Where-Object Name -ne 'images')) { throw "$path holds other files. Choose a new folder." }
  $drive = Get-PSDrive $path.Substring(0, 1) -ErrorAction SilentlyContinue
  if (-not $drive -or $drive.Free -lt 80GB) { throw 'Less than 80 GB is free on that disk.' }
}
function Show-Disks { Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Free -gt 80GB } | ForEach-Object { Write-Host "  $($_.Name): $([math]::Round($_.Free / 1GB)) GB free" } }

function Show-Check {
  $script:missing = 0
  function Say([bool]$good, [string]$what, [string]$otherwise) {
    if ($good) { Write-Host "ok       $what" } else { Write-Host "MISSING  $otherwise"; $script:missing++ }
  }
  $windows = Read-Windows Win32_OperatingSystem
  $pc = Read-Windows Win32_ComputerSystem
  $hyperV = Get-HyperV
  $on = $hyperV -and $hyperV.InstallState -eq 1
  $restart = $false
  $node = Get-NodeVersion
  if (Test-Path $program) { Say $true 'The board is one program, and needs no Node' }
  else { Say (Test-Node $node) "Node $node" "Node 24 or newer$(if ($node) { ", this is $node" }): https://nodejs.org" }
  Say ([bool]$hyperV) $windows.Caption "Hyper-V: this is $($windows.Caption). It needs Windows 10 or 11 Pro, Enterprise or Education."
  if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { Say $false '' 'An x64 processor: this one is ARM.' }
  # Once Hyper-V runs, Windows no longer says whether the BIOS allows it.
  $virtual = $pc.HypervisorPresent -or @(Read-Windows Win32_Processor | Where-Object VirtualizationFirmwareEnabled).Count
  Say $virtual 'Virtualization is on' 'Virtualization: turn on VT-x or AMD-V (SVM) in the BIOS of this PC.'
  Say (Test-Path "$env:SystemRoot\System32\OpenSSH\ssh-keygen.exe") 'OpenSSH client' 'OpenSSH client: add it in Windows Settings under Optional features.'
  if ($hyperV) {
    if (-not $on) { Write-Host 'to do    Hyper-V is off. The setup turns it on, and then this PC must restart.' }
    elseif (Test-HyperVRuns) { Write-Host 'ok       Hyper-V runs' }
    else { Write-Host 'to do    Hyper-V is on, but does not run yet. Restart this PC.'; $restart = $true }
  }
  $memory = [math]::Round($pc.TotalPhysicalMemory / 1GB)
  Write-Host "$(if ($memory -ge 31) { 'ok      ' } else { 'note    ' }) Memory: $memory GB, $([math]::Round($windows.FreePhysicalMemory / 1MB)) GB free now. 32 GB is right for a team of four. 10 GB must stay free, or no VM starts."
  $ready = Test-Path $config
  if ($ready) { Write-Host "ok       The VM helper is installed. The VMs are in $((Get-Content $config -Raw | ConvertFrom-Json).root)." }
  else {
    Write-Host 'to do    The VM helper is not installed.'
    if ($Root) {
      $problem = ''
      try { $folder = Get-Folder $Root; Assert-Room $folder } catch { $problem = "$_" }
      Say (-not $problem) "$folder can be the folder for the VMs" "Folder for the VMs: $problem"
    } else {
      Write-Host 'Disks with room for the VMs, which need 80 GB:'
      Show-Disks
    }
  }
  if ($missing) { Write-Host 'Something is missing. Nothing was changed.'; return 1 }
  if ($restart) { Write-Host 'Restart this PC first. Nothing was changed.'; return 3 }
  if ($ready -and $on) { Write-Host 'This PC is ready. Nothing was changed.'; return 0 }
  Write-Host 'Nothing is in the way. This PC can be prepared now. Nothing was changed.'
  2
}

try {
  if ($Check) { exit (Show-Check) }
  if ($PSBoundParameters.ContainsKey('Root')) { $Root = Get-Folder $Root }
  if (-not (Test-Path $program) -and -not (Test-Node (Get-NodeVersion))) { throw 'Install Node 24 or newer first: https://nodejs.org' }
  $hyperV = Get-HyperV
  if (-not $hyperV) { throw 'This Windows has no Hyper-V. It needs Windows 10 or 11 Pro, Enterprise or Education.' }
  if ($hyperV.InstallState -ne 1) {
    Write-Host 'Hyper-V, the part of Windows that runs VMs, is off. Windows asks for your approval to turn it on.'
    if ((Invoke-AsAdmin 'Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart -ErrorAction Stop | Out-Null') -ne 0) { throw 'Hyper-V could not be turned on. Turn it on under "Turn Windows features on or off".' }
    Write-Host 'Hyper-V is on. Restart this PC, then open this file again.'
    exit 3
  }
  if (Test-Path $config) {
    Write-Host "This PC is ready already. The VMs are in $((Get-Content $config -Raw | ConvertFrom-Json).root)."
    exit 0
  }
  if (-not (Test-HyperVRuns)) {
    Write-Host 'Hyper-V is on, but does not run yet. Restart this PC, then open this file again.'
    exit 3
  }
  if (-not $Root) {
    $usual = "$env:SystemDrive\AgentVMs"
    Write-Host 'Each VM needs about 10 GB of disk space, and at least 80 GB must be free.'
    Show-Disks
    $Root = Read-Host "Folder for the VMs, or press Enter for $usual"
    if (-not $Root) { $Root = $usual }
    $Root = Get-Folder $Root
  }
  Assert-Room $Root
  if (Test-Path $program) { & $program make-disk (Join-Path $Root 'images') }
  else { & node (Join-Path $here 'src\base-disk.ts') (Join-Path $Root 'images') }
  if ($LASTEXITCODE) { throw 'The disk for the VMs could not be made.' }
  Write-Host 'Installing the VM helper. Windows asks for your approval.'
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $file = (Join-Path $PSScriptRoot 'install-helper.ps1').Replace("'", "''")
  Invoke-AsAdmin "& '$file' -User '$user' -Root '$Root'" | Out-Null
  $result = Join-Path $env:ProgramData 'agent-comms\results\install.txt'
  $said = if (Test-Path $result) { (Get-Content $result -Raw).Trim() } else { 'It left no result.' }
  if ($said -ne 'ok') { throw "The VM helper was not installed. $said" }
  Write-Host 'Ready. Open "Start board.cmd" now.'
} catch { Write-Host "$_" -ForegroundColor Red; exit 1 }
