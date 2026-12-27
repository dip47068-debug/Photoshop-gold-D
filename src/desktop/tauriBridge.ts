export interface NativeSystemTelemetry {
  osName: string;
  osVersion: string;
  arch: string;
  cpuBrand: string;
  cpuCores: number;
  cpuUsagePct: number;
  totalRamBytes: number;
  availableRamBytes: number;
  usedRamBytes: number;
  processRamBytes: number;
  recommendedRamBudgetBytes: number;
  scratchDir: string;
  scratchUsedBytes: number;
  scratchTileCount: number;
  diskTotalBytes: number;
  diskAvailableBytes: number;
}

export interface NativeScratchDiskInfo {
  path: string;
  tileCount: number;
  usedBytes: number;
  diskAvailableBytes: number;
  diskTotalBytes: number;
}

export interface NativeImageInspection {
  path: string;
  width: number;
  height: number;
  fileSizeBytes: number;
  format: string;
  colorType: string;
  estimatedRgbaBytes: number;
  requiresTiledStreaming: boolean;
}

type TauriInvokeFn = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

interface GlobalTauriWindow {
  __TAURI__?: {
    core?: { invoke?: TauriInvokeFn };
    window?: { getCurrentWindow?: () => { isFullscreen?: () => Promise<boolean>; setFullscreen?: (v: boolean) => Promise<void> } };
  };
  __TAURI_INTERNALS__?: {
    invoke?: TauriInvokeFn;
  };
}

function getTauriInvoke(): TauriInvokeFn | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as GlobalTauriWindow;
  if (typeof w.__TAURI__?.core?.invoke === 'function') {
    return w.__TAURI__.core.invoke.bind(w.__TAURI__.core);
  }
  if (typeof w.__TAURI_INTERNALS__?.invoke === 'function') {
    return w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
  }
  return null;
}

/**
 * Returns true when running inside the Tauri 2 native desktop shell (Windows x64/macOS/Linux).
 * Always returns false in standard web browsers and Node/SSR environments.
 */
export function isTauriDesktop(): boolean {
  return getTauriInvoke() !== null;
}

/**
 * Returns the runtime platform label for UI diagnostics.
 */
export function getDesktopRuntimeLabel(): string {
  if (!isTauriDesktop()) return 'Web Browser';
  if (typeof navigator !== 'undefined' && /Win/i.test(navigator.userAgent)) {
    return 'Windows 64-bit Desktop (Tauri 2)';
  }
  return 'Native Desktop (Tauri 2)';
}

export async function getNativeSystemTelemetry(): Promise<NativeSystemTelemetry | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  try {
    return await invoke<NativeSystemTelemetry>('get_system_telemetry');
  } catch {
    return null;
  }
}

export async function getScratchDiskInfo(): Promise<NativeScratchDiskInfo | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  try {
    return await invoke<NativeScratchDiskInfo>('get_scratch_disk_info');
  } catch {
    return null;
  }
}

export async function pickScratchDiskFolder(): Promise<string | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  try {
    return await invoke<string | null>('pick_scratch_disk_folder');
  } catch {
    return null;
  }
}

export async function setScratchDiskFolder(path: string): Promise<NativeScratchDiskInfo | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  try {
    return await invoke<NativeScratchDiskInfo>('set_scratch_disk_folder', { path });
  } catch {
    return null;
  }
}

export async function clearNativeTileCache(): Promise<number> {
  const invoke = getTauriInvoke();
  if (!invoke) return 0;
  try {
    return await invoke<number>('clear_native_tile_cache');
  } catch {
    return 0;
  }
}

export async function nativeExportStart(
  path: string,
  width: number,
  height: number,
  dpi: number,
  format: string
): Promise<string | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  return await invoke<string>('native_export_start', { path, width, height, dpi, format });
}

export async function nativeExportWriteChunk(
  sessionId: string,
  chunkBase64: string,
  offset?: number
): Promise<number> {
  const invoke = getTauriInvoke();
  if (!invoke) throw new Error('Native desktop backend is not active.');
  return await invoke<number>('native_export_write_chunk', {
    sessionId,
    chunkBase64,
    offset: offset ?? null,
  });
}

export async function nativeExportFinish(sessionId: string): Promise<{ path: string; bytesWritten: number }> {
  const invoke = getTauriInvoke();
  if (!invoke) throw new Error('Native desktop backend is not active.');
  return await invoke<{ path: string; bytesWritten: number }>('native_export_finish', { sessionId });
}

export async function nativeInspectImage(path: string): Promise<NativeImageInspection | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  return await invoke<NativeImageInspection>('inspect_image_file', { path });
}

export async function toggleNativeFullscreen(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as GlobalTauriWindow;
  const win = w.__TAURI__?.window?.getCurrentWindow?.();
  if (win?.isFullscreen && win?.setFullscreen) {
    try {
      const current = await win.isFullscreen();
      await win.setFullscreen(!current);
      return !current;
    } catch {
      // Fall through to DOM fullscreen API
    }
  }
  const invoke = getTauriInvoke();
  if (invoke) {
    try {
      return await invoke<boolean>('toggle_window_fullscreen');
    } catch {
      // Fall through to DOM fullscreen API
    }
  }
  if (typeof document !== 'undefined') {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen?.().catch(() => {});
      return true;
    } else {
      await document.exitFullscreen?.().catch(() => {});
      return false;
    }
  }
  return false;
}
