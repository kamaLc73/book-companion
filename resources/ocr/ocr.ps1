# Recognizes text in page images with the OCR engine built into Windows (Windows.Media.Ocr).
# Used by Book Companion for scanned books. No downloads, works offline.
#   ocr.ps1 -Lang en -List pages.txt -Out result.json
# pages.txt: one image path per line. result.json: [{ file, width, height, lang, lines: [{ words: [{ t, x, y, w, h }] }] }]
param([string]$Lang = "en", [string]$List, [string]$Out)
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]

$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() |
  Where-Object { $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq "IAsyncOperation``1" } |
  Select-Object -First 1
function Wait-Op($op, [Type]$type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  # Never wait forever (a stuck copy would keep running after the app is closed).
  if (-not $task.Wait(60000)) { throw "Timed out." }
  $task.Result
}

# Pick the engine for the book's language, falling back to the Windows display languages.
$engine = $null
$used = "auto"
if ($Lang -and $Lang -ne "auto") {
  foreach ($tag in @($Lang) + ([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag })) {
    try { $language = [Windows.Globalization.Language]::new($tag) } catch { continue }
    # "en" matches an installed "en-US", and so on.
    if ($language.LanguageTag -notlike "$Lang*" -and $tag -ne $Lang) { continue }
    if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($language)) {
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
      $used = $language.LanguageTag
      if ($engine) { break }
    }
  }
}
if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages(); $used = "auto" }
if (-not $engine) { throw "No OCR language is installed in Windows." }

$results = @()
foreach ($line in Get-Content -LiteralPath $List -Encoding UTF8) {
  # A plain string: lines from Get-Content carry extra PowerShell data that JSON would include.
  $path = [string]$line.Trim()
  if (-not $path) { continue }
  $file = Wait-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile])
  $stream = Wait-Op ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Wait-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Wait-Op ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $ocr = Wait-Op ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $lines = foreach ($line in $ocr.Lines) {
    @{ words = @(foreach ($w in $line.Words) {
      $r = $w.BoundingRect
      @{ t = $w.Text; x = [math]::Round($r.X, 1); y = [math]::Round($r.Y, 1); w = [math]::Round($r.Width, 1); h = [math]::Round($r.Height, 1) }
    }) }
  }
  $results += @{ file = $path; width = $bitmap.PixelWidth; height = $bitmap.PixelHeight; lang = $used; lines = @($lines) }
  $bitmap.Dispose(); $stream.Dispose()
}
[IO.File]::WriteAllText($Out, (ConvertTo-Json -InputObject @($results) -Depth 6 -Compress), [Text.UTF8Encoding]::new($false))
