# Photoshop D — Windows 10/11 Native 64-bit Desktop Build Guide

This repository preserves the full **Photoshop D** web application (React + TypeScript + Vite) while adding a complete, build-ready **Tauri 2 + Rust x64** native desktop backend under `src-tauri/`.

> **Note:** Native Windows `.exe` / `.msi` binaries cannot be compiled inside a Linux build container without the Windows MSVC toolchain and WebView2 SDK. Follow the steps below on any Windows 10/11 x64 machine to produce signed or unsigned installers and a portable bundle.

## 1. Prerequisites (Windows 10/11 x64)

1. **Node.js 20 LTS+** (`node --version`)
2. **Rustup (MSVC toolchain)**: Install from https://rustup.rs and ensure `x86_64-pc-windows-msvc` is active.
3. **Visual Studio Build Tools 2022** with the **Desktop development with C++** workload (includes MSVC linker and Windows 10/11 SDK).
4. **WebView2 Runtime** (pre-installed on Windows 11; the NSIS/MSI bundle embeds the WebView2 bootstrapper automatically for Windows 10).
5. **Tauri 2 CLI**:
   ```powershell
   cargo install tauri-cli --version "^2" --locked
   ```

## 2. Build Windows x64 Installers & Portable Bundle

From the repository root in PowerShell:

```powershell
.\scripts\build-windows-x64.ps1
```

This builds the Vite production frontend (`dist/`), compiles `src-tauri/` with LTO release optimization, and places the deliverables in `dist-windows/`:

- `PhotoshopD-Setup-x64.exe` — NSIS installer (Desktop & Start Menu shortcuts, per-user or per-machine install, uninstaller)
- `PhotoshopD-x64.msi` — WiX MSI installer for enterprise deployment
- `PhotoshopD-Portable-x64.zip` — Standalone 64-bit executable package

## 3. Native Desktop Architecture

- **Frontend Bridge (`src/desktop/tauriBridge.ts`)**: Zero-dependency runtime bridge using `withGlobalTauri: true` (`window.__TAURI__.core.invoke`). Standard web builds continue working with zero Tauri npm packages required.
- **System Telemetry (`src-tauri/src/system_info.rs`)**: Reads real physical RAM, available RAM budget, CPU cores/usage, process RSS, and scratch drive capacity via `sysinfo`.
- **Native Scratch Disk (`src-tauri/src/scratch_disk.rs`)**: Manages disk-backed `.tile` pages with LRU eviction, user-selectable scratch folder (`Preferences -> Performance` and `Performance Monitor`), and automatic cleanup on exit.
- **Parallel Tile Engine (`src-tauri/src/tile_engine.rs`)**: Rayon-accelerated Nearest, Bilinear, Bicubic, and Lanczos3 tile resampling.
- **Streaming File I/O (`src-tauri/src/large_image_io.rs`)**: Buffered 4 MB streaming chunk writer (`BufWriter`) for large exports and zero-decode image header inspection.
- **Fullscreen Shortcut**: `F` and `F11` toggle native fullscreen in desktop mode (and DOM fullscreen on the web).

## 4. Run Windows Benchmarks

```powershell
.\scripts\run-windows-benchmarks.ps1
```

Runs the full automated test suite and writes hardware details plus 100 MB, 500 MB, 1 GB, and 2 GB raster tier planning metrics to `dist-windows/benchmark-report.json`.
