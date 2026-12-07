# Adds Book Companion to Windows for the current user (no admin rights needed):
#   - "Open with > Book Companion" for PDF files
#   - a Desktop shortcut
# Run it again if you move BookCompanion.exe.
#   powershell -ExecutionPolicy Bypass -File scripts\register-windows.ps1 [path\to\BookCompanion.exe]
param([string]$Exe = (Join-Path $PSScriptRoot "..\dist\BookCompanion.exe"))

$Exe = (Resolve-Path $Exe).Path
# Started this way, the app runs as an invisible helper (tiny, off-screen, no taskbar button)
# that hands the file to the open window instead of starting a second copy.
$launch = "--bc-launch --port=0 --url=/launcher.html --window-hidden=true --window-maximize=false " +
  "--window-width=1 --window-height=1 --window-min-width=1 --window-min-height=1 " +
  "--window-x=-32000 --window-y=-32000 --window-skip-taskbar=true --window-borderless=true"
$command = "`"$Exe`" $launch `"%1`""

# Icon: a copy of the .ico whose file name changes with its content. Windows caches icons by path,
# so a new name makes Explorer show a changed icon at once instead of the cached old one.
$icon = "$Exe,0"
$ico = Join-Path $PSScriptRoot "..\build\icon.ico"
if (Test-Path $ico) {
  $dir = Join-Path $env:LOCALAPPDATA "Book Companion"
  New-Item -ItemType Directory -Force $dir | Out-Null
  $hash = (Get-FileHash $ico -Algorithm SHA256).Hash.Substring(0, 10).ToLower()
  $icon = Join-Path $dir "icon-$hash.ico"
  Get-ChildItem $dir -Filter "icon-*.ico" | Where-Object { $_.FullName -ne $icon } | Remove-Item -ErrorAction SilentlyContinue
  Copy-Item $ico $icon -Force
  $icon = "$icon,0"
}
$classes = "HKCU:\Software\Classes"

function Set-Default($key, $value) {
  New-Item -Path $key -Force | Out-Null
  Set-ItemProperty -Path $key -Name "(default)" -Value $value
}

# File type used by "Open with" (and by "Always use this app" if you choose it).
Set-Default "$classes\BookCompanion.pdf" "PDF book"
Set-Default "$classes\BookCompanion.pdf\DefaultIcon" $icon
Set-Default "$classes\BookCompanion.pdf\shell\open\command" $command
Set-ItemProperty -Path "$classes\BookCompanion.pdf\shell\open" -Name "FriendlyAppName" -Value "Book Companion"

New-Item -Path "$classes\.pdf\OpenWithProgids" -Force | Out-Null
Set-ItemProperty -Path "$classes\.pdf\OpenWithProgids" -Name "BookCompanion.pdf" -Value ""

# EPUB books too (the app lays them out as pages the first time they are opened).
Set-Default "$classes\BookCompanion.epub" "EPUB book"
Set-Default "$classes\BookCompanion.epub\DefaultIcon" $icon
Set-Default "$classes\BookCompanion.epub\shell\open\command" $command
Set-ItemProperty -Path "$classes\BookCompanion.epub\shell\open" -Name "FriendlyAppName" -Value "Book Companion"
New-Item -Path "$classes\.epub\OpenWithProgids" -Force | Out-Null
Set-ItemProperty -Path "$classes\.epub\OpenWithProgids" -Name "BookCompanion.epub" -Value ""

# Application entry, so the app shows its own name and icon in "Open with".
$app = "$classes\Applications\BookCompanion.exe"
New-Item -Path $app -Force | Out-Null
Set-ItemProperty -Path $app -Name "FriendlyAppName" -Value "Book Companion"
Set-Default "$app\DefaultIcon" $icon
Set-Default "$app\shell\open\command" $command
New-Item -Path "$app\SupportedTypes" -Force | Out-Null
Set-ItemProperty -Path "$app\SupportedTypes" -Name ".pdf" -Value ""
Set-ItemProperty -Path "$app\SupportedTypes" -Name ".epub" -Value ""

# Tell Explorer that file associations changed.
Add-Type -Namespace BookCompanion -Name Shell -MemberDefinition '[DllImport("shell32.dll")] public static extern void SHChangeNotify(int e, int f, IntPtr a, IntPtr b);'
[BookCompanion.Shell]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)
& "$env:SystemRoot\System32\ie4uinit.exe" -show

# Desktop shortcut (goes through the same hand-off, so it never opens a second copy).
$desktop = [Environment]::GetFolderPath("Desktop")
$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut((Join-Path $desktop "Book Companion.lnk"))
$lnk.TargetPath = $Exe
$lnk.Arguments = $launch
$lnk.WorkingDirectory = Split-Path $Exe
$lnk.IconLocation = $icon
$lnk.Description = "Book Companion - PDF reader"
$lnk.Save()

Write-Host "Book Companion is now in 'Open with' for PDF and EPUB files, and the Desktop shortcut points to:"
Write-Host "  $Exe"
