# Prepares this PC for the agents' VMs. It asks Windows for administrator rights only for the steps that need them.
$ErrorActionPreference = 'Stop'
$here = Split-Path $PSScriptRoot
function Invoke-AsAdmin([string]$command) {
  $code = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
  try { (Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $code).ExitCode }
  catch { throw 'Windows did not get your approval, so nothing was changed.' }
}
try {
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node -or [int]((& node --version) -replace '^v(\d+)\..*', '$1') -lt 24) { throw 'Install Node 24 or newer first: https://nodejs.org' }
  $hyperV = Get-CimInstance Win32_OptionalFeature -Filter "Name='Microsoft-Hyper-V-All'"
  if (-not $hyperV) { throw 'This Windows has no Hyper-V. It needs Windows 10 or 11 Pro, Enterprise or Education.' }
  if ($hyperV.InstallState -ne 1) {
    Write-Host 'Hyper-V, the part of Windows that runs VMs, is off. Windows asks for your approval to turn it on.'
    if ((Invoke-AsAdmin 'Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart -ErrorAction Stop | Out-Null') -ne 0) { throw 'Hyper-V could not be turned on. Turn it on under "Turn Windows features on or off".' }
    Write-Host 'Hyper-V is on. Restart this PC, then open this file again.'
    return
  }
  $config = Join-Path $env:ProgramFiles 'agent-comms\config.json'
  if (Test-Path $config) {
    Write-Host "This PC is ready already. The VMs are in $((Get-Content $config -Raw | ConvertFrom-Json).root)."
    return
  }
  $usual = "$env:SystemDrive\AgentVMs"
  Write-Host 'Each VM needs about 10 GB of disk space, and at least 80 GB must be free.'
  Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Free -gt 80GB } | ForEach-Object { Write-Host "  $($_.Name): $([math]::Round($_.Free / 1GB)) GB free" }
  $root = Read-Host "Folder for the VMs, or press Enter for $usual"
  if (-not $root) { $root = $usual }
  $root = $root.Trim().TrimEnd('\')
  $root = $root.Substring(0, 1).ToUpper() + $root.Substring(1)
  if ($root -notmatch '^[A-Z]:\\[\w\\-]+$') { throw 'Give a folder of its own on a disk, such as D:\AgentVMs, without spaces.' }
  # The helper closes this folder for everyone but administrators, so nothing else may be in it.
  if ((Test-Path $root) -and (Get-ChildItem $root -Force | Where-Object Name -ne 'images')) { throw "$root holds other files. Choose a new folder." }
  $drive = Get-PSDrive $root.Substring(0, 1) -ErrorAction SilentlyContinue
  if (-not $drive -or $drive.Free -lt 80GB) { throw 'Less than 80 GB is free on that disk.' }
  & node (Join-Path $here 'src\base-disk.ts') (Join-Path $root 'images')
  if ($LASTEXITCODE) { throw 'The disk for the VMs could not be made.' }
  Write-Host 'Installing the VM helper. Windows asks for your approval.'
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $file = (Join-Path $PSScriptRoot 'install-helper.ps1').Replace("'", "''")
  Invoke-AsAdmin "& '$file' -User '$user' -Root '$root'" | Out-Null
  $result = Join-Path $env:ProgramData 'agent-comms\results\install.txt'
  $said = if (Test-Path $result) { (Get-Content $result -Raw).Trim() } else { 'It left no result.' }
  if ($said -ne 'ok') { throw "The VM helper was not installed. $said" }
  Write-Host 'Ready. Open "Start board.cmd" now.'
} catch { Write-Host "$_" -ForegroundColor Red; exit 1 }
