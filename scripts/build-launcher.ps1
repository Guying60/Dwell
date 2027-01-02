param(
  [string]$OutPath = (Join-Path (Split-Path $PSScriptRoot -Parent) 'Dwell.exe')
)

$ErrorActionPreference = 'Stop'
$rootDir = Split-Path $PSScriptRoot -Parent
$sourceFile = Join-Path $rootDir 'src\launcher\DwellLauncher.cs'
$iconFile = Join-Path $rootDir 'src\dwell.ico'
$splashDayFile = Join-Path $rootDir 'src\web\icon-192.png'
$splashNightFile = Join-Path $rootDir 'src\web\icon-192-dark.png'

if (-not (Test-Path $sourceFile)) { throw "Missing source: $sourceFile" }
if (-not (Test-Path $iconFile)) { throw "Missing icon: $iconFile" }

$cscCandidates = @(
  "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
  "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\csc.exe"
)
$csc = $cscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $csc) { throw "未找到 .NET Framework 4.x 编译器 (csc.exe)" }

$argsList = @(
  '/nologo',
  '/target:winexe',
  '/optimize+',
  '/utf8output',
  "/win32icon:$iconFile",
  "/resource:$iconFile,dwell.ico",
  "/out:$OutPath",
  '/reference:System.dll',
  '/reference:System.Drawing.dll',
  '/reference:System.Windows.Forms.dll',
  '/reference:System.Web.Extensions.dll'
)

if (Test-Path $splashDayFile) {
  $argsList += "/resource:$splashDayFile,splash-logo-day.png"
}
if (Test-Path $splashNightFile) {
  $argsList += "/resource:$splashNightFile,splash-logo-night.png"
}

$argsList += $sourceFile

& $csc @argsList
if ($LASTEXITCODE -ne 0) { throw "csc.exe failed with exit code $LASTEXITCODE" }

$item = Get-Item $OutPath
Write-Host "Built $($item.FullName) ($($item.Length) bytes)"
