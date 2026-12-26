# The only part of agent-comms with administrator rights. Windows runs the copy in Program Files, as a
# scheduled task that the board may start. It adds, changes, starts, stops and deletes agent VMs, and does nothing else.
# A request is a small file. Every value in it is checked here, because any program of the user can write one.
$ErrorActionPreference = 'Stop'
$note = 'Made by agent-comms'
$network = 'agent-comms'
$config = Get-Content (Join-Path $PSScriptRoot 'config.json') -Raw | ConvertFrom-Json
$root = $config.root
$requests = Join-Path $config.exchange 'requests'
$results = Join-Path $config.exchange 'results'
$utf8 = New-Object Text.UTF8Encoding $false

function Get-AgentVM([string]$name) {
  $vm = Get-VM -Name $name -ErrorAction SilentlyContinue
  if (-not $vm -or $vm.Notes -ne $note) { throw "$name is not a VM of agent-comms." }
  $vm
}
function Assert-FreeMemory([int64]$needed) {
  $free = (Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory * 1KB
  if ($free - $needed -lt 10GB) { throw "Only $([math]::Round($free / 1GB, 1)) GB of memory is free. This VM needs $($needed / 1GB) GB, and 10 GB must stay free for this PC." }
}

# A size from a request: a whole number between two limits.
function Get-Size($value, [int]$low, [int]$high, [string]$what) {
  if ("$value" -notmatch '\A\d{1,4}\z' -or [int]$value -lt $low -or [int]$value -gt $high) { throw "Give the VM $low to $high $what." }
  [int]$value
}
function Get-Sizes($request) {
  if ($request.dynamic -isnot [bool]) { throw 'Say whether the memory is dynamic.' }
  @{
    processors = Get-Size $request.processors 1 ([Environment]::ProcessorCount) 'processors'
    memory = [int64](Get-Size $request.memory 2 64 'GB of memory') * 1GB
    dynamic = $request.dynamic
    disk = [uint64](Get-Size $request.disk 60 500 'GB of disk space') * 1GB
  }
}
# Dynamic memory starts with 2 GB, grows up to the size that was chosen, and is given back when it is not needed.
function Get-StartMemory($sizes) { if ($sizes.dynamic) { [int64]2GB } else { $sizes.memory } }
function Set-Memory([string]$name, $sizes) {
  if ($sizes.dynamic) { Set-VMMemory -VMName $name -DynamicMemoryEnabled $true -MinimumBytes 1GB -StartupBytes 2GB -MaximumBytes $sizes.memory -Buffer 20 }
  else { Set-VMMemory -VMName $name -DynamicMemoryEnabled $false -StartupBytes $sizes.memory }
}
# Windows refuses to make a disk smaller here. Ubuntu takes the new room at its next start.
function Set-DiskSize([string]$path, [uint64]$size) {
  $now = (Get-VHD -Path $path).Size
  if ($size -lt $now) { throw "The disk has $($now / 1GB) GB, and cannot get smaller." }
  if ($size -gt $now) { Resize-VHD -Path $path -SizeBytes $size }
}

function New-Seed([string]$name, [string]$address, [string]$internetMac, [string]$boardMac, [string]$sshKey, [string]$iso) {
  $work = Join-Path $env:TEMP ([guid]::NewGuid())
  $seed = Join-Path $work 'seed'
  New-Item -ItemType Directory $seed | Out-Null
  try {
    # The VM's identity is made here and handed back, so the first contact is already checked.
    $hostKey = Join-Path $work 'host'
    $run = Start-Process "$env:SystemRoot\System32\OpenSSH\ssh-keygen.exe" -ArgumentList "-q -t ed25519 -N `"`" -C $name -f `"$hostKey`"" -Wait -PassThru -NoNewWindow
    if ($run.ExitCode) { throw 'ssh-keygen failed.' }
    $public = (Get-Content "$hostKey.pub" -Raw).Trim()
    $private = (Get-Content $hostKey | ForEach-Object { "    $_" }) -join "`n"
    $mac = { param($m) (($m -split '(..)' | Where-Object { $_ }) -join ':').ToLower() }
    $files = @{
      'user-data' = @"
#cloud-config
hostname: $name
ssh_pwauth: false
disable_root: true
users:
  - name: agent
    shell: /bin/bash
    lock_passwd: true
    sudo: ALL=(ALL) NOPASSWD:ALL
    ssh_authorized_keys:
      - $sshKey
ssh_deletekeys: true
ssh_keys:
  ed25519_private: |
$private
  ed25519_public: $public
swap:
  filename: /swapfile
  size: 4294967296
"@
      'meta-data' = "instance-id: $name-$([guid]::NewGuid())`nlocal-hostname: $name`n"
      'network-config' = @"
version: 2
ethernets:
  internet:
    match: { macaddress: "$(& $mac $internetMac)" }
    dhcp4: true
  board:
    match: { macaddress: "$(& $mac $boardMac)" }
    addresses: [$address/24]
    optional: true
"@
    }
    foreach ($file in $files.Keys) { [IO.File]::WriteAllText((Join-Path $seed $file), $files[$file].Replace("`r`n", "`n"), $utf8) }
    # Windows can write a CD image itself.
    Add-Type -TypeDefinition @'
using System.IO; using System.Runtime.InteropServices; using System.Runtime.InteropServices.ComTypes;
public static class IsoFile {
  public static void Save(object source, string path) {
    var stream = (IStream)source; var buffer = new byte[2048]; var read = Marshal.AllocHGlobal(4);
    try { using (var file = File.Create(path)) { while (true) { stream.Read(buffer, buffer.Length, read); int n = Marshal.ReadInt32(read); if (n == 0) break; file.Write(buffer, 0, n); } } }
    finally { Marshal.FreeHGlobal(read); }
  }
}
'@
    $image = New-Object -ComObject IMAPI2FS.MsftFileSystemImage
    $image.FileSystemsToCreate = 3
    $image.VolumeName = 'CIDATA'
    $image.Root.AddTree($seed, $false)
    [IsoFile]::Save($image.CreateResultImage().ImageStream, $iso)
    ($public -split ' ')[0..1] -join ' '
  } finally { Remove-Item $work -Recurse -Force }
}

# What the VM may reach. Other devices at home and this PC's own services are off limits. The internet is not.
function Set-Limits([string]$name) {
  Get-VMNetworkAdapterAcl -VMName $name -VMNetworkAdapterName 'internet' | Remove-VMNetworkAdapterAcl
  Get-VMNetworkAdapterExtendedAcl -VMName $name | Remove-VMNetworkAdapterExtendedAcl
  foreach ($range in '192.168.0.0/16', '10.0.0.0/8') {
    Add-VMNetworkAdapterAcl -VMName $name -VMNetworkAdapterName 'internet' -RemoteIPAddress $range -Direction Both -Action Deny
  }
  # Windows' own switch leads to this PC too, where file sharing listens. Names and addresses (UDP) still come from there.
  Add-VMNetworkAdapterExtendedAcl -VMName $name -VMNetworkAdapterName 'internet' -Action Deny -Direction Outbound -RemoteIPAddress '172.16.0.0/12' -Protocol TCP -Weight 5
  # On the private network this PC may open SSH to the VM. The VM may open nothing, neither to this PC nor to other VMs.
  Add-VMNetworkAdapterExtendedAcl -VMName $name -VMNetworkAdapterName 'board' -Action Deny -Direction Outbound -Weight 1
  Add-VMNetworkAdapterExtendedAcl -VMName $name -VMNetworkAdapterName 'board' -Action Deny -Direction Inbound -Weight 1
  Add-VMNetworkAdapterExtendedAcl -VMName $name -VMNetworkAdapterName 'board' -Action Allow -Direction Inbound -LocalPort 22 -Protocol TCP -Weight 10 -Stateful $true
}

function Add-AgentVM([string]$name, [int]$number, [string]$sshKey, $sizes) {
  if ($number -lt 11 -or $number -gt 250) { throw 'Wrong number.' }
  if ($sshKey -notmatch '\Assh-ed25519 [A-Za-z0-9+/=]{60,80}\z') { throw 'Wrong SSH key.' }
  if (Get-VM -Name $name -ErrorAction SilentlyContinue) { throw "A VM named $name already exists." }
  if (@(Get-VM | Where-Object Notes -eq $note).Count -ge 10) { throw 'There are already 10 agent VMs.' }
  $folder = Join-Path $root $name
  if (Test-Path $folder) { throw "The folder $folder already exists." }
  if ((Get-PSDrive $root.Substring(0, 1)).Free -lt 80GB) { throw 'Less than 80 GB is free on the disk for VMs.' }
  Assert-FreeMemory (Get-StartMemory $sizes)
  if (-not (Get-VMSwitch -Name $network -ErrorAction SilentlyContinue)) { New-VMSwitch -Name $network -SwitchType Internal -Notes $note | Out-Null }
  $card = "vEthernet ($network)"
  if (-not (Get-NetIPAddress -InterfaceAlias $card -IPAddress '10.87.0.1' -ErrorAction SilentlyContinue)) {
    New-NetIPAddress -InterfaceAlias $card -IPAddress '10.87.0.1' -PrefixLength 24 | Out-Null
  }
  $address = "10.87.0.$number"
  $internetMac = '00155D8701{0:X2}' -f $number
  $boardMac = '00155D8702{0:X2}' -f $number
  # Several boards can have VMs on this PC, and each knows only its own.
  if (Get-VM | Get-VMNetworkAdapter | Where-Object MacAddress -eq $boardMac) { throw "The number $number is taken by another VM." }
  $made = $false
  New-Item -ItemType Directory $folder | Out-Null
  try {
    $hostKey = New-Seed $name $address $internetMac $boardMac $sshKey (Join-Path $folder 'seed.iso')
    $disk = Join-Path $folder 'disk.vhdx'
    New-VHD -Path $disk -ParentPath (Join-Path $root 'images\noble-base.vhdx') -Differencing | Out-Null
    Set-DiskSize $disk $sizes.disk
    New-VM -Name $name -Generation 2 -MemoryStartupBytes 2GB -VHDPath $disk -Path $root -SwitchName 'Default Switch' | Out-Null
    $made = $true
    Set-Memory $name $sizes
    Set-VM -Name $name -AutomaticStartAction StartIfRunning -AutomaticStopAction ShutDown -AutomaticCheckpointsEnabled $false -Notes $note
    # Work on this PC goes first when both want the processor.
    Set-VMProcessor -VMName $name -Count $sizes.processors -Maximum 100 -RelativeWeight 50
    Set-VMNetworkAdapter -VMName $name -StaticMacAddress $internetMac
    Rename-VMNetworkAdapter -VMName $name -NewName 'internet'
    Add-VMNetworkAdapter -VMName $name -Name 'board' -SwitchName $network -StaticMacAddress $boardMac
    Set-Limits $name
    Set-VMFirmware -VMName $name -EnableSecureBoot On -SecureBootTemplate MicrosoftUEFICertificateAuthority
    Add-VMDvdDrive -VMName $name -Path (Join-Path $folder 'seed.iso')
    Set-VMFirmware -VMName $name -FirstBootDevice (Get-VMHardDiskDrive -VMName $name)
    Start-VM -Name $name
    @{ address = $address; hostKey = $hostKey }
  } catch {
    # Take back only what was made above, so it can be tried again.
    if ($made) { Stop-VM -Name $name -TurnOff -Force -ErrorAction SilentlyContinue; Remove-VM -Name $name -Force }
    Remove-Item $folder -Recurse -Force
    throw
  }
}

# Changes the size of a VM. A VM that runs is shut down for it, and started again, also when a change fails.
function Set-AgentVM([string]$name, $sizes) {
  $vm = Get-AgentVM $name
  $disk = (Get-VMHardDiskDrive -VMName $name | Select-Object -First 1).Path
  if ($sizes.disk -lt (Get-VHD -Path $disk).Size) { throw 'A disk cannot get smaller.' }
  $ran = $vm.State -ne 'Off'
  if ($ran) {
    $more = (Get-StartMemory $sizes) - $vm.MemoryAssigned
    if ($more -gt 0) { Assert-FreeMemory $more }
    Stop-VM -VM $vm -Force
  }
  try {
    Set-VMProcessor -VMName $name -Count $sizes.processors
    Set-Memory $name $sizes
    Set-DiskSize $disk $sizes.disk
  } finally { if ($ran) { Start-VM -Name $name } }
}

# Deletes a VM with its disk. Also what is left of one that was removed in Hyper-V Manager.
function Remove-AgentVM([string]$name) {
  if ($name -eq 'images') { throw 'Wrong name.' }
  $folder = Join-Path $root $name
  if (Get-VM -Name $name -ErrorAction SilentlyContinue) {
    $vm = Get-AgentVM $name
    if ($vm.State -ne 'Off') { Stop-VM -VM $vm -TurnOff -Force }
    Remove-VM -VM $vm -Force
  }
  if (-not (Test-Path $folder)) { return }
  # Windows lets go of the disk a moment after the VM is gone.
  for ($try = 1; $try -le 10; $try++) {
    try { Remove-Item $folder -Recurse -Force; return } catch { if ($try -eq 10) { throw }; Start-Sleep 1 }
  }
}

function Invoke-Request($request) {
  $name = [string]$request.name
  if ($name -notmatch '\A[a-z][a-z0-9-]{0,14}\z') { throw 'Wrong name.' }
  switch ([string]$request.action) {
    'add' { return Add-AgentVM $name ([int]$request.number) ([string]$request.sshKey) (Get-Sizes $request) }
    'delete' { Remove-AgentVM $name; return @{} }
    'change' { Set-AgentVM $name (Get-Sizes $request); return @{} }
    'start' {
      $vm = Get-AgentVM $name
      if ($vm.State -eq 'Off') { Assert-FreeMemory $vm.MemoryStartup; Start-VM -VM $vm }
      return @{}
    }
    'stop' { Stop-VM -VM (Get-AgentVM $name) -Force; return @{} }
    'limits' { Get-AgentVM $name | Out-Null; Set-Limits $name; return @{} }
    default { throw 'Unknown action.' }
  }
}

Get-ChildItem $results -Filter *.json | Where-Object LastWriteTime -lt (Get-Date).AddDays(-1) | Remove-Item -Force
while ($next = Get-ChildItem $requests -Filter *.json -File | Sort-Object LastWriteTime | Select-Object -First 1) {
  $id = $next.BaseName
  try {
    if ($next.Length -gt 2000 -or $next.LinkType) { throw 'Wrong request.' }
    try { $request = Get-Content $next.FullName -Raw | ConvertFrom-Json } catch { throw 'Wrong request.' }
    Remove-Item $next.FullName -Force
    $answer = @{ ok = $true; result = Invoke-Request $request }
  } catch {
    $answer = @{ ok = $false; error = "$_" }
    if (Test-Path $next.FullName) { Remove-Item $next.FullName -Force }
  }
  if ($id -match '\A[0-9a-f-]{36}\z') {
    $file = Join-Path $results "$id.json"
    [IO.File]::WriteAllText("$file.new", ($answer | ConvertTo-Json -Depth 4), $utf8)
    Move-Item "$file.new" $file -Force
  }
}
