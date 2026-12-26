# Runs inside the Windows 3D machine as the user "agent", and can be run again. It installs the browser server that the agents use.
# With -NewDriver it puts the display driver of the host in place, which the board sent to C:\viewer\driver.
param([Parameter(Mandatory)][string]$Playwright, [Parameter(Mandatory)][string]$Driver, [switch]$NewDriver)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$node = 'v26.15.1'
$here = 'C:\viewer'
$mark = "$here\driver.txt"
New-Item -ItemType Directory -Force $here | Out-Null
try {
  if ($NewDriver) {
    $store = "$env:SystemRoot\System32\HostDriverStore\FileRepository"
    New-Item -ItemType Directory -Force $store | Out-Null
    $new = Get-ChildItem "$here\driver\System32\DriverStore\FileRepository" -Directory
    foreach ($folder in $new) { if (-not (Test-Path "$store\$($folder.Name)")) { Move-Item $folder.FullName $store } }
    foreach ($place in 'System32', 'SysWOW64') {
      foreach ($file in Get-ChildItem "$here\driver\$place" -File -ErrorAction SilentlyContinue) {
        $to = "$env:SystemRoot\$place\$($file.Name)"
        # A file in use can still get another name. Some belong to Windows itself, and those stay.
        try {
          if (Test-Path $to) { Move-Item $to "$to.old-$([DateTime]::Now.Ticks)" }
          Move-Item $file.FullName $to
        } catch {}
      }
      Get-ChildItem "$env:SystemRoot\$place\*.old-*" -File | Remove-Item -Force -ErrorAction SilentlyContinue
    }
    Get-ChildItem $store -Directory | Where-Object Name -notin $new.Name | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item "$here\driver" -Recurse -Force
    Set-Content $mark $Driver -Encoding ascii
    shutdown.exe /r /t 1 | Out-Null
    'restarting'
    exit 0
  }
  if (-not (Test-Path "$here\node-$node\node.exe")) {
    $name = "node-$node-win-x64"
    $zip = "$here\node.zip"
    Invoke-WebRequest "https://nodejs.org/dist/$node/$name.zip" -OutFile $zip -UseBasicParsing
    $sums = (Invoke-WebRequest "https://nodejs.org/dist/$node/SHASUMS256.txt" -UseBasicParsing).Content
    if ($sums -isnot [string]) { $sums = [Text.Encoding]::ASCII.GetString($sums) }
    if ($sums -notmatch "(?m)^([0-9a-f]{64})  $([regex]::Escape("$name.zip"))\s*$" -or (Get-FileHash $zip -Algorithm SHA256).Hash -ne $matches[1]) { throw 'Node.js did not arrive as it was sent.' }
    Expand-Archive $zip $here -Force
    Rename-Item "$here\$name" "node-$node"
    Remove-Item $zip
  }
  'node done'
  $env:Path = "$here\node-$node;$env:Path"
  $browser = "$here\pw-$Playwright\node_modules\playwright-core\cli.js"
  if (-not (Test-Path $browser)) {
    $ErrorActionPreference = 'Continue'
    & "$here\node-$node\npm.cmd" install --silent --no-fund --no-audit --prefix "$here\pw-$Playwright" "playwright-core@$Playwright" 2>&1 | Out-Null
    $ErrorActionPreference = 'Stop'
    if (-not (Test-Path $browser)) { throw 'Playwright could not be installed.' }
  }
  Set-Content "$here\start.cmd" "@`"$here\node-$node\node.exe`" `"$browser`" run-server --host 127.0.0.1 --port 47601" -Encoding ascii
  'browser done'
  if (-not (Test-Path $mark) -or (Get-Content $mark -Raw).Trim() -ne $Driver) { 'driver wanted'; exit 0 }
  # What a VM sees of a shared card has always this name.
  $card = Get-PnpDevice -Class Display -PresentOnly -ErrorAction SilentlyContinue | Where-Object InstanceId -like 'PCI\VEN_1414&DEV_008E*' | Select-Object -First 1
  if (-not $card) { throw 'Windows in the 3D machine does not see the graphics card.' }
  if ($card.Status -ne 'OK') { throw "The graphics card does not work in the 3D machine: $($card.FriendlyName), $($card.Problem)." }
  'viewer ready'
} catch { [Console]::Error.WriteLine("$_"); exit 1 }
