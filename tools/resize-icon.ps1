Add-Type -AssemblyName System.Drawing
$src = "C:\Users\denis\AppData\Local\Temp\devin-pasted-images\1796903534382326800-50972-0-pasted.png"
$dst = "C:\Users\denis\Projects\devin-ssh\assets\icon.png"
$img = [System.Drawing.Image]::FromFile($src)
$bmp = New-Object System.Drawing.Bitmap 128, 128
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.DrawImage($img, 0, 0, 128, 128)
$bmp.Save($dst, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose(); $img.Dispose()
Write-Output "done"
