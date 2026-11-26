# Melosik Pro

A modern, lightweight **Windows desktop music player** built with **.NET 9 (WinForms + WebView2)** featuring a flat dark **Glass Studio** interface, synced lyrics, animated waveform seek bar, and multi-endpoint auto-updates.

## Features
- **Glass Studio UI**: Clean matte dark interface with zero shadows, zero glow, customizable accent colors (Fixed presets, Custom picker, or **Auto Proportional Cover Color**), and a collapsible sidebar.
- **Synced Lyrics Engine**:
  - Supports `.lrc` and `.txt` sidecar lyrics with automatic **RTL support for Arabic** lyrics.
  - 3 active lyrics styles (**Highlight Box**, **Text Sweep**, and **Karaoke Fill** with 60fps word-by-word native `clip-path` rendering).
  - Fullscreen lyrics mode with configurable visible lines (**3 / 5 / 7**) and 2-second cursor auto-hide during playback.
- **Smooth Audio & Controls**:
  - One UI–style animated layered waveform seek bar with play/pause wave animation.
  - Up to **200% volume boost**, playback speed (`0.5x – 2.0x`), Queue manager with search & drag reorder, Playlists, Favorites, History, and Windows SMTC media key integration.
- **Fast Library Performance**:
  - Deduplicated local thumbnail cache (`covers.local`) and batched infinite scroll for large libraries.
  - Search highlighting across titles, artists, and hidden metadata badges (Album / Genre).
- **Auto-Update System**:
  - Checks `192.168.1.14:1245` → `10.8.0.1:1245` → configurable Public IP (`Settings → Library → App Updates`).

## Build & Run (Windows)
### Requirements
- Windows 10 / 11 (x64)
- [.NET 9 SDK](https://dotnet.microsoft.com/download/dotnet/9.0)
- Microsoft Edge WebView2 Runtime (pre-installed on Windows 10/11)

### Run from Source
```powershell
dotnet build MelosikProApp.csproj
dotnet run --project MelosikProApp.csproj
```

### Publish Standalone Release Folder (No .NET Install Needed)
```powershell
dotnet publish MelosikProApp.csproj -c Release -r win-x64 --self-contained true -o release\MelosikPro-v2.0.0
```
