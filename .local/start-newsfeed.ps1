# Starts newsfeed-lite's server on 127.0.0.1:4600 (config.json "port") in the background.
# Safe to run when already running.
#   powershell -NoProfile -ExecutionPolicy Bypass -File .local\start-newsfeed.ps1
#   ... -InstallStartup   also start it at Windows login (a shortcut in your Startup folder)
#   ... -RemoveStartup    stop starting it at login
#
# If this script is run from inside a Windows job (as Claude's shell tools do), the server would
# die when that app closes or updates. So it relaunches itself through WMI, which starts a process
# outside any job, and waits for the server to answer.
param([switch]$Detached, [switch]$InstallStartup, [switch]$RemoveStartup)
$ErrorActionPreference = "Stop"
$local = $PSScriptRoot
$root = Split-Path -Parent $local

# PowerShell is hosted by "conhost --headless" so no console window ever appears
# (-WindowStyle Hidden still flashes one for a moment).
$conhost = Join-Path $env:SystemRoot "System32\conhost.exe"
$powershell = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$headless = "`"$conhost`" --headless `"$powershell`" -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""

$startupLnk = Join-Path ([Environment]::GetFolderPath("Startup")) "Newsfeed Lite.lnk"
if ($RemoveStartup) {
  Remove-Item $startupLnk -ErrorAction SilentlyContinue
  Write-Host "Removed from startup."
  return
}
if ($InstallStartup) {
  $lnk = (New-Object -ComObject WScript.Shell).CreateShortcut($startupLnk)
  $lnk.TargetPath = $conhost
  $lnk.Arguments = "--headless `"$powershell`" -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
  $lnk.WorkingDirectory = $root
  $lnk.WindowStyle = 7
  $lnk.Description = "Newsfeed Lite server (http://127.0.0.1:4600)"
  $lnk.Save()
  Write-Host "Added to startup: $startupLnk"
  # carry on and start it now too
}
$port = (Get-Content (Join-Path $root "config.json") -Raw | ConvertFrom-Json).port
if (-not $port) { $port = 4600 }

function Test-Newsfeed {
  try { return (Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 "http://127.0.0.1:$port/api/status").StatusCode -eq 200 } catch { return $false }
}

function Test-InJob {
  Add-Type -Namespace NewsfeedLite -Name Kernel32 -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);'
  $inJob = $false
  [void][NewsfeedLite.Kernel32]::IsProcessInJob((Get-Process -Id $PID).Handle, [IntPtr]::Zero, [ref]$inJob)
  return $inJob
}

if (-not (Test-Newsfeed)) {
  if (-not $Detached -and (Test-InJob)) {
    $cmd = "$headless -Detached"
    $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = $root }
    if ($r.ReturnValue -ne 0) { throw "Couldn't relaunch outside the job (WMI error $($r.ReturnValue))" }
  } else {
    # Resolve node.exe explicitly: a login or WMI launch may carry a PATH from before Node was installed.
    $node = (Get-Command node -ErrorAction SilentlyContinue).Source
    if (-not $node) { $node = Join-Path $env:ProgramFiles "nodejs\node.exe" }
    $proc = Start-Process -FilePath $node -ArgumentList "src/server.ts" -WorkingDirectory $root -WindowStyle Hidden -PassThru `
      -RedirectStandardOutput (Join-Path $local "newsfeed.log") -RedirectStandardError (Join-Path $local "newsfeed.err.log")
    Set-Content -Path (Join-Path $local "newsfeed.pid") -Value $proc.Id   # for stop-newsfeed.ps1
  }
  for ($i = 0; $i -lt 60 -and -not (Test-Newsfeed); $i++) { Start-Sleep -Seconds 1 }
  if (-not (Test-Newsfeed)) { throw "newsfeed-lite didn't answer; see $local\newsfeed.err.log" }
}
Write-Host "newsfeed-lite: http://127.0.0.1:$port"
