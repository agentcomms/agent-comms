# The only part of agent-comms with administrator rights. Windows runs the copy in Program Files, as a
# scheduled task that the board may start. It adds, changes, starts, stops and deletes agent VMs and the 3D machine, and does nothing else.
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

# The VM's identity is made here and handed back, so the first contact is already checked.
function New-HostKey([string]$name) {
  $work = Join-Path $env:TEMP ([guid]::NewGuid())
  New-Item -ItemType Directory $work | Out-Null
  try {
    $file = Join-Path $work 'host'
    $run = Start-Process "$env:SystemRoot\System32\OpenSSH\ssh-keygen.exe" -ArgumentList "-q -t ed25519 -N `"`" -C $name -f `"$file`"" -Wait -PassThru -NoNewWindow
    if ($run.ExitCode) { throw 'ssh-keygen failed.' }
    @{ public = (Get-Content "$file.pub" -Raw).Trim(); private = @(Get-Content $file) }
  } finally { Remove-Item $work -Recurse -Force }
}
function New-Seed([string]$name, [string]$address, [string]$internetMac, [string]$boardMac, [string]$sshKey, [string]$iso) {
  $work = Join-Path $env:TEMP ([guid]::NewGuid())
  $seed = Join-Path $work 'seed'
  New-Item -ItemType Directory $seed | Out-Null
  try {
    $key = New-HostKey $name
    $public = $key.public
    $private = ($key.private | ForEach-Object { "    $_" }) -join "`n"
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

# Checks that there is room for a new VM, and gives what follows from its number.
function New-Place([string]$name, [int]$number, [string]$sshKey, [int64]$memory) {
  if ($number -lt 11 -or $number -gt 250) { throw 'Wrong number.' }
  if ($sshKey -notmatch '\Assh-ed25519 [A-Za-z0-9+/=]{60,80}\z') { throw 'Wrong SSH key.' }
  if (Get-VM -Name $name -ErrorAction SilentlyContinue) { throw "A VM named $name already exists." }
  if (@(Get-VM | Where-Object Notes -eq $note).Count -ge 10) { throw 'There are already 10 agent VMs.' }
  $folder = Join-Path $root $name
  if (Test-Path $folder) { throw "The folder $folder already exists." }
  if ((Get-PSDrive $root.Substring(0, 1)).Free -lt 80GB) { throw 'Less than 80 GB is free on the disk for VMs.' }
  Assert-FreeMemory $memory
  if (-not (Get-VMSwitch -Name $network -ErrorAction SilentlyContinue)) { New-VMSwitch -Name $network -SwitchType Internal -Notes $note | Out-Null }
  $card = "vEthernet ($network)"
  if (-not (Get-NetIPAddress -InterfaceAlias $card -IPAddress '10.87.0.1' -ErrorAction SilentlyContinue)) {
    New-NetIPAddress -InterfaceAlias $card -IPAddress '10.87.0.1' -PrefixLength 24 | Out-Null
  }
  $place = @{ folder = $folder; address = "10.87.0.$number"; internetMac = '00155D8701{0:X2}' -f $number; boardMac = '00155D8702{0:X2}' -f $number }
  # Several boards can have VMs on this PC, and each knows only its own.
  if (Get-VM | Get-VMNetworkAdapter | Where-Object MacAddress -eq $place.boardMac) { throw "The number $number is taken by another VM." }
  $place
}
function Add-Networks([string]$name, $place) {
  Set-VMNetworkAdapter -VMName $name -StaticMacAddress $place.internetMac
  Rename-VMNetworkAdapter -VMName $name -NewName 'internet'
  Add-VMNetworkAdapter -VMName $name -Name 'board' -SwitchName $network -StaticMacAddress $place.boardMac
  Set-Limits $name
}

function Add-AgentVM([string]$name, [int]$number, [string]$sshKey, $sizes) {
  $place = New-Place $name $number $sshKey (Get-StartMemory $sizes)
  $folder = $place.folder
  $made = $false
  New-Item -ItemType Directory $folder | Out-Null
  try {
    $hostKey = New-Seed $name $place.address $place.internetMac $place.boardMac $sshKey (Join-Path $folder 'seed.iso')
    $disk = Join-Path $folder 'disk.vhdx'
    New-VHD -Path $disk -ParentPath (Join-Path $root 'images\noble-base.vhdx') -Differencing | Out-Null
    Set-DiskSize $disk $sizes.disk
    New-VM -Name $name -Generation 2 -MemoryStartupBytes 2GB -VHDPath $disk -Path $root -SwitchName 'Default Switch' | Out-Null
    $made = $true
    Set-Memory $name $sizes
    Set-VM -Name $name -AutomaticStartAction StartIfRunning -AutomaticStopAction ShutDown -AutomaticCheckpointsEnabled $false -Notes $note
    # Work on this PC goes first when both want the processor.
    Set-VMProcessor -VMName $name -Count $sizes.processors -Maximum 100 -RelativeWeight 50
    Add-Networks $name $place
    Set-VMFirmware -VMName $name -EnableSecureBoot On -SecureBootTemplate MicrosoftUEFICertificateAuthority
    Add-VMDvdDrive -VMName $name -Path (Join-Path $folder 'seed.iso')
    Set-VMFirmware -VMName $name -FirstBootDevice (Get-VMHardDiskDrive -VMName $name)
    Start-VM -Name $name
    @{ address = $place.address; hostKey = $hostKey }
  } catch {
    # Take back only what was made above, so it can be tried again.
    if ($made) { Stop-VM -Name $name -TurnOff -Force -ErrorAction SilentlyContinue; Remove-VM -Name $name -Force }
    Remove-Item $folder -Recurse -Force
    throw
  }
}

# What the 3D machine runs once, at its first start: its address, and an SSH server that only the board's key opens.
$firstStart = @'
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$here = $PSScriptRoot
$card = Get-NetAdapter | Where-Object { ($_.MacAddress -replace '-', '') -eq '{mac}' }
Set-NetIPInterface -InterfaceIndex $card.ifIndex -Dhcp Disabled
New-NetIPAddress -InterfaceIndex $card.ifIndex -IPAddress '{address}' -PrefixLength 24 | Out-Null
# A password opens nothing here, so there is nothing to lock. The browser tries an empty one at each start, and Windows would lock the account after ten.
net accounts /lockoutthreshold:0
powercfg /change standby-timeout-ac 0
powercfg /change monitor-timeout-ac 0
New-Item -Force 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU' | Out-Null
Set-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU' NoAutoUpdate 1
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$zip = "$here\ssh.zip"
while ($true) {
  try {
    Invoke-WebRequest 'https://github.com/PowerShell/Win32-OpenSSH/releases/download/10.4.0.0p1-Preview/OpenSSH-Win64.zip' -OutFile $zip -UseBasicParsing
    if ((Get-FileHash $zip -Algorithm SHA256).Hash -eq 'B67FF8BECD203502190EC42AC7787C24C2CD3325ED7700485FE7A1C83D2A7957') { break }
  } catch {}
  Start-Sleep 10
}
Expand-Archive $zip $env:ProgramFiles -Force
Rename-Item "$env:ProgramFiles\OpenSSH-Win64" OpenSSH
$data = "$env:ProgramData\ssh"
New-Item -ItemType Directory -Force $data | Out-Null
Copy-Item "$here\hostkey" "$data\ssh_host_ed25519_key"
Copy-Item "$here\hostkey.pub" "$data\ssh_host_ed25519_key.pub"
Copy-Item "$here\board.pub" "$data\administrators_authorized_keys"
foreach ($file in 'ssh_host_ed25519_key', 'administrators_authorized_keys') { icacls "$data\$file" /inheritance:r /grant '*S-1-5-18:F' '*S-1-5-32-544:F' }
& "$env:ProgramFiles\OpenSSH\install-sshd.ps1"
Set-Content "$data\sshd_config" "PasswordAuthentication no`nPubkeyAuthentication yes`nHostKey __PROGRAMDATA__/ssh/ssh_host_ed25519_key`nSubsystem sftp sftp-server.exe`nMatch Group administrators`n  AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys" -Encoding ascii
New-NetFirewallRule -Name sshd -DisplayName 'SSH' -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow -Profile Any | Out-Null
Set-Service sshd -StartupType Automatic
Start-Service sshd
Remove-Item "$env:SystemRoot\Panther\unattend.xml" -Force
Remove-Item $here -Recurse -Force
'@
# The answers to what Windows asks at its first start. The account logs in by itself, because the browser needs somebody at the screen to draw with the graphics card.
$answers = @'
<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
<settings pass="specialize"><component name="Microsoft-Windows-Shell-Setup" {c}><ComputerName>{name}</ComputerName></component></settings>
<settings pass="oobeSystem">
<component name="Microsoft-Windows-International-Core" {c}><InputLocale>{language}</InputLocale><SystemLocale>{language}</SystemLocale><UILanguage>{language}</UILanguage><UserLocale>{language}</UserLocale></component>
<component name="Microsoft-Windows-Shell-Setup" {c}>
<OOBE><HideEULAPage>true</HideEULAPage><HideOnlineAccountScreens>true</HideOnlineAccountScreens><HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE><ProtectYourPC>3</ProtectYourPC></OOBE>
<UserAccounts><LocalAccounts><LocalAccount wcm:action="add"><Name>agent</Name><Group>Administrators</Group><Password><Value>{password}</Value><PlainText>true</PlainText></Password></LocalAccount></LocalAccounts></UserAccounts>
<AutoLogon><Enabled>true</Enabled><Username>agent</Username><LogonCount>9999</LogonCount><Password><Value>{password}</Value><PlainText>true</PlainText></Password></AutoLogon>
<FirstLogonCommands><SynchronousCommand wcm:action="add"><Order>1</Order><CommandLine>powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\Windows\Setup\agent-comms\first.ps1</CommandLine></SynchronousCommand></FirstLogonCommands>
</component></settings></unattend>
'@
# Makes a folder on the new disk. A link in the ISO could otherwise lead what is written there to a place on this PC.
function New-SafeFolder([string]$disk, [string]$path) {
  $at = $disk
  foreach ($part in $path -split '\\') {
    $at = Join-Path $at $part
    if (-not (Test-Path -LiteralPath $at)) { New-Item -ItemType Directory $at | Out-Null }
    if ((Get-Item -LiteralPath $at -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'This ISO is not a usual Windows ISO.' }
  }
  $at
}
# The card that was asked for, as Hyper-V knows it. Windows and Hyper-V write the same name in two ways.
function Get-SharedCard([string]$card) {
  if (-not (Get-Command Get-VMHostPartitionableGpu -ErrorAction SilentlyContinue)) { throw 'This Windows cannot share a graphics card with a VM. Windows 11 can.' }
  $all = @(Get-VMHostPartitionableGpu)
  $found = $all | Where-Object { (($_.Name -replace '^\\\\\?\\', '') -replace '#\{.*$', '').Replace('#', '\') -eq $card } | Select-Object -First 1
  if (-not $found) { throw "Hyper-V cannot share this graphics card.$(if (-not $all) { ' It offers none at all. A newer driver of the card can help.' })" }
  $found
}
# Puts Windows from the ISO on a new disk, ready to start by itself.
function New-WindowsDisk([string]$iso, [string]$disk, [string]$name, $place, [string]$sshKey) {
  $attached = $false
  $image = Mount-DiskImage -ImagePath $iso -PassThru
  try {
    $from = "$(($image | Get-Volume).DriveLetter):\sources"
    $wim = "$from\install.wim", "$from\install.esd" | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $wim) { throw 'This is not a Windows ISO: it has no sources\install.wim.' }
    $kinds = @(Get-WindowsImage -ImagePath $wim | ForEach-Object { Get-WindowsImage -ImagePath $wim -Index $_.ImageIndex } | Where-Object { $_.Architecture -eq 9 -and $_.InstallationType -eq 'Client' })
    if (-not $kinds) { throw 'This ISO has no Windows 10 or 11 for a 64-bit PC.' }
    $wanted = 'Enterprise', 'Education', 'Professional', 'EnterpriseS'
    $kind = $wanted | ForEach-Object { $edition = $_; $kinds | Where-Object EditionId -eq $edition } | Select-Object -First 1
    if (-not $kind) { $kind = $kinds[0] }
    $language = [string]@($kind.Languages)[0]
    if ($language -notmatch '\A[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}\z') { throw 'The language of this Windows is not clear.' }
    New-VHD -Path $disk -SizeBytes 80GB -Dynamic | Out-Null
    $drive = Mount-VHD $disk -Passthru | Get-Disk
    $attached = $true
    Initialize-Disk -Number $drive.Number -PartitionStyle GPT
    Get-Partition -DiskNumber $drive.Number -ErrorAction SilentlyContinue | Remove-Partition -Confirm:$false
    $boot = New-Partition -DiskNumber $drive.Number -Size 260MB -GptType '{c12a7328-f81f-11d2-ba4b-00a0c93ec93b}'
    $boot | Format-Volume -FileSystem FAT32 -NewFileSystemLabel System -Confirm:$false | Out-Null
    New-Partition -DiskNumber $drive.Number -Size 16MB -GptType '{e3c9e316-0b5c-4db8-817d-f92df00215ae}' | Out-Null
    $main = New-Partition -DiskNumber $drive.Number -UseMaximumSize
    $main | Format-Volume -FileSystem NTFS -NewFileSystemLabel Windows -Confirm:$false | Out-Null
    $letters = foreach ($part in $boot, $main) {
      $part | Add-PartitionAccessPath -AssignDriveLetter
      (Get-Partition -DiskNumber $drive.Number -PartitionNumber $part.PartitionNumber).DriveLetter
    }
    $to = "$($letters[1]):\"
    Expand-WindowsImage -ImagePath $wim -Index $kind.ImageIndex -ApplyPath $to | Out-Null
    & "$env:SystemRoot\System32\bcdboot.exe" "${to}Windows" /s "$($letters[0]):" /f UEFI | Out-Null
    if ($LASTEXITCODE) { throw 'Windows could not be made ready to start from its disk.' }
    $bytes = New-Object byte[] 18
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $password = 'a1-' + ([Convert]::ToBase64String($bytes) -replace '[^A-Za-z0-9]', 'x')
    $component = 'processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS"'
    $key = New-HostKey $name
    $setup = New-SafeFolder $to 'Windows\Setup\agent-comms'
    [IO.File]::WriteAllText("$setup\first.ps1", $firstStart.Replace('{mac}', $place.boardMac).Replace('{address}', $place.address), $utf8)
    [IO.File]::WriteAllText("$setup\hostkey", ($key.private -join "`n") + "`n", $utf8)
    [IO.File]::WriteAllText("$setup\hostkey.pub", "$($key.public)`n", $utf8)
    [IO.File]::WriteAllText("$setup\board.pub", "$sshKey`n", $utf8)
    [IO.File]::WriteAllText("$(New-SafeFolder $to 'Windows\Panther')\unattend.xml", $answers.Replace('{c}', $component).Replace('{name}', $name.ToUpper()).Replace('{language}', $language).Replace('{password}', $password), $utf8)
    ($key.public -split ' ')[0..1] -join ' '
  } finally {
    if ($attached) { Dismount-VHD $disk }
    Dismount-DiskImage -ImagePath $iso | Out-Null
  }
}
# Adds the 3D machine: Windows from the leader's own ISO, with a share of a graphics card. The board brings the driver and the browser later, over SSH.
function Add-ViewerVM([string]$name, [int]$number, [string]$sshKey, [string]$iso, [string]$card, [int]$share) {
  if ($iso -notmatch '\A[A-Z]:\\[^"<>|?*:]{1,240}\.iso\z' -or (New-Object IO.DriveInfo $iso.Substring(0, 1)).DriveType -eq 'Network') { throw 'Give the whole path of an ISO file on a disk of this PC, such as D:\Windows.iso.' }
  if (-not (Test-Path -LiteralPath $iso -PathType Leaf)) { throw "There is no file $iso." }
  if ($share -lt 5 -or $share -gt 75) { throw 'Share 5 to 75 percent of the graphics memory.' }
  $shared = Get-SharedCard $card
  $place = New-Place $name $number $sshKey 8GB
  $made = $false
  New-Item -ItemType Directory $place.folder | Out-Null
  try {
    $disk = Join-Path $place.folder 'disk.vhdx'
    $hostKey = New-WindowsDisk $iso $disk $name $place $sshKey
    New-VM -Name $name -Generation 2 -MemoryStartupBytes 8GB -VHDPath $disk -Path $root -SwitchName 'Default Switch' | Out-Null
    $made = $true
    # Hyper-V shares a card only with a VM whose memory has a fixed size.
    Set-VMMemory -VMName $name -DynamicMemoryEnabled $false
    Set-VM -Name $name -AutomaticStartAction StartIfRunning -AutomaticStopAction ShutDown -AutomaticCheckpointsEnabled $false -CheckpointType Disabled -Notes $note -GuestControlledCacheTypes $true -LowMemoryMappedIoSpace 1GB -HighMemoryMappedIoSpace 32GB
    Set-VMProcessor -VMName $name -Count ([math]::Min(4, [Environment]::ProcessorCount)) -RelativeWeight 50
    Add-Networks $name $place
    # Windows 10 always takes the first card.
    if ((Get-Command Add-VMGpuPartitionAdapter).Parameters.ContainsKey('InstancePath')) { Add-VMGpuPartitionAdapter -VMName $name -InstancePath $shared.Name } else { Add-VMGpuPartitionAdapter -VMName $name }
    $part = [uint64][math]::Floor($shared.TotalVRAM * $share / 100)
    Set-VMGpuPartitionAdapter -VMName $name -MinPartitionVRAM 1 -MaxPartitionVRAM $part -OptimalPartitionVRAM $part
    Set-VMFirmware -VMName $name -EnableSecureBoot On -SecureBootTemplate MicrosoftWindows -FirstBootDevice (Get-VMHardDiskDrive -VMName $name)
    Start-VM -Name $name
    @{ address = $place.address; hostKey = $hostKey }
  } catch {
    if ($made) { Stop-VM -Name $name -TurnOff -Force -ErrorAction SilentlyContinue; Remove-VM -Name $name -Force }
    Remove-Item $place.folder -Recurse -Force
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
    'add-3d' { return Add-ViewerVM $name ([int]$request.number) ([string]$request.sshKey) ([string]$request.iso) ([string]$request.card) ([int]$request.share) }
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
    try { $request = Get-Content $next.FullName -Raw -Encoding UTF8 | ConvertFrom-Json } catch { throw 'Wrong request.' }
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
