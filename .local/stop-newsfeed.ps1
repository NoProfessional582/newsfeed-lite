# Stops the newsfeed-lite server start-newsfeed.ps1 launched. Your data stays in data\.
#   powershell -NoProfile -ExecutionPolicy Bypass -File .local\stop-newsfeed.ps1
$local = $PSScriptRoot
$pidFile = Join-Path $local "newsfeed.pid"

# By its recorded process id; only if it is still a node process.
if (Test-Path $pidFile) {
  $id = [int](Get-Content $pidFile)
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p -and $p.ProcessName -eq "node") { Stop-Process -Id $id -Force; Write-Host "Stopped newsfeed-lite (pid $id)" }
  Remove-Item $pidFile
}
