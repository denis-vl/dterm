# One-time setup: junction the installed extension dir to the repo,
# so every 'Developer: Reload Window' loads the latest source — no copying.
$installed = "$env:USERPROFILE\.devin\extensions\local.devin-ssh-0.1.0"
$repo = "C:\Users\denis\Projects\devin-ssh"

if (Test-Path $installed) {
  $item = Get-Item $installed -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    Write-Output "already a junction -> $($item.Target)"
    exit 0
  }
  $bak = "$installed.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
  Rename-Item $installed $bak
  Write-Output "backed up to $bak"
}
cmd /c mklink /J "$installed" "$repo" | Out-Null
if (Test-Path "$installed\extension.js") {
  Write-Output "junction ok: $installed -> $repo"
} else {
  Write-Output "FAILED - restore from backup"
}
