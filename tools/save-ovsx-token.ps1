$t = Get-Clipboard
if ($t -match '^[A-Za-z0-9_\-\.]{20,}$') {
  $f = "$env:USERPROFILE/.devin/accounts/devin-ssh-publishing.md"
  Add-Content -Path $f -Value ("- Access Token (open-vsx, publishing only, 'devin-ssh publish'): " + $t)
  Write-Output ("saved len=" + $t.Length)
} else {
  Write-Output ("clipboard does not look like a token: " + $t.Substring(0, [Math]::Min(40, $t.Length)))
}
