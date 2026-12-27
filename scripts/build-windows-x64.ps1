# Photoshop D — Windows 10/11 Native 64-bit Build Automation (Tauri 2 + Rust x64)
# Usage (from repository root in PowerShell on Windows 10/11 x64):
#   .\scripts\build-windows-x64.ps1
# Outputs in .\dist-windows\:
#   - PhotoshopD-Setup-x64.exe (NSIS installer with Desktop & Start Menu shortcuts + uninstaller)
#   - PhotoshopD-x64.msi       (WiX MSI enterprise installer)
#   - PhotoshopD-Portable-x64.zip

param(
    [switch]$SkipNpmInstall,
    [switch]$SkipWebBuild,
    [string]$Target = "x86_64-pc-windows-msvc"
)

$ErrorActionPreference = "Stop"

Write-Host "=== Photoshop D — Windows x64 Native Build ===" -ForegroundColor Cyan

foreach ($cmd in @("node", "npm", "rustc", "cargo")) {
    if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
        throw "Required tool '$cmd' is not installed or not in PATH. See WINDOWS_BUILD_GUIDE.md."
    }
}

Write-Host "Rust: $(rustc --version)"
Write-Host "Node: $(node --version)"

if (-not $SkipNpmInstall) {
    Write-Host "[1/4] Installing frontend dependencies..." -ForegroundColor Yellow
    npm ci
}

if (-not $SkipWebBuild) {
    Write-Host "[2/4] Building React/Vite production bundle..." -ForegroundColor Yellow
    npm run build
}

Write-Host "[3/4] Checking Tauri CLI..." -ForegroundColor Yellow
if (-not (Get-Command cargo-tauri -ErrorAction SilentlyContinue)) {
    Write-Host "Installing tauri-cli (^2)..." -ForegroundColor Gray
    cargo install tauri-cli --version "^2" --locked
}

Write-Host "[4/4] Compiling native Windows x64 release via Tauri 2..." -ForegroundColor Yellow
rustup target add $Target
cargo tauri build --target $Target --bundles nsis,msi

$outDir = Join-Path (Get-Location) "dist-windows"
if (Test-Path $outDir) { Remove-Item -Recurse -Force $outDir }
New-Item -ItemType Directory -Path $outDir | Out-Null

$bundleRoot = "src-tauri\target\$Target\release\bundle"
$releaseExe = "src-tauri\target\$Target\release\photoshop-d-desktop.exe"

Get-ChildItem "$bundleRoot\nsis\*.exe" -ErrorAction SilentlyContinue | ForEach-Object {
    Copy-Item $_.FullName (Join-Path $outDir "PhotoshopD-Setup-x64.exe") -Force
}
Get-ChildItem "$bundleRoot\msi\*.msi" -ErrorAction SilentlyContinue | ForEach-Object {
    Copy-Item $_.FullName (Join-Path $outDir "PhotoshopD-x64.msi") -Force
}

if (Test-Path $releaseExe) {
    $portableDir = Join-Path $outDir "portable-staging"
    New-Item -ItemType Directory -Path $portableDir | Out-Null
    Copy-Item $releaseExe (Join-Path $portableDir "PhotoshopD.exe") -Force
    Compress-Archive -Path "$portableDir\*" -DestinationPath (Join-Path $outDir "PhotoshopD-Portable-x64.zip") -Force
    Remove-Item -Recurse -Force $portableDir
}

Write-Host "=== Build Complete ===" -ForegroundColor Green
Get-ChildItem $outDir | Format-Table Name, Length, LastWriteTime
