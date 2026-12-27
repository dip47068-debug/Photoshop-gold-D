import type { ExportFormat } from '../engine/fileFormats';

export interface NativeOpenedFile {
  path: string;
  name: string;
  size: number;
  bytes: Uint8Array;
}

export interface NativeSaveDialogResult {
  cancelled: boolean;
  path?: string;
  name?: string;
}

export interface NativeAtomicWriteResult {
  ok: boolean;
  bytesWritten?: number;
  path?: string;
  code?: string;
  error?: string;
}

interface ElectronFsBridge {
  openFilesDialog?: () => Promise<{ cancelled: boolean; files?: Array<{ path: string; name: string; size: number; bytes: Uint8Array | number[] }> }>;
  saveFileDialog?: (opts: { defaultPath?: string; suggestedName?: string; format?: string }) => Promise<NativeSaveDialogResult>;
  writeFileAtomic?: (opts: { path: string; bytes: Uint8Array; format?: string }) => Promise<NativeAtomicWriteResult>;
}

function getBridge(): ElectronFsBridge | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { photoshopDDesktop?: ElectronFsBridge };
  return w.photoshopDDesktop ?? null;
}

/** True when running in the Electron Windows/Desktop shell with atomic native filesystem IPC. */
export function hasNativeElectronFs(): boolean {
  const b = getBridge();
  return typeof b?.openFilesDialog === 'function' && typeof b?.writeFileAtomic === 'function';
}

export async function openNativeFilesDialog(): Promise<NativeOpenedFile[] | 'unsupported' | 'cancelled'> {
  const b = getBridge();
  if (typeof b?.openFilesDialog !== 'function') return 'unsupported';
  const res = await b.openFilesDialog();
  if (res.cancelled) return 'cancelled';
  return (res.files ?? []).map((f) => ({
    path: f.path,
    name: f.name,
    size: f.size,
    bytes: f.bytes instanceof Uint8Array ? f.bytes : Uint8Array.from(f.bytes),
  }));
}

export async function saveNativeFileDialog(opts: {
  defaultPath?: string;
  suggestedName?: string;
  format?: ExportFormat;
}): Promise<NativeSaveDialogResult | 'unsupported'> {
  const b = getBridge();
  if (typeof b?.saveFileDialog !== 'function') return 'unsupported';
  return await b.saveFileDialog(opts);
}

export async function writeNativeFileAtomic(
  targetPath: string,
  blob: Blob,
  format?: ExportFormat
): Promise<NativeAtomicWriteResult> {
  const b = getBridge();
  if (typeof b?.writeFileAtomic !== 'function') {
    return { ok: false, code: 'unsupported', error: 'Native desktop filesystem bridge is unavailable.' };
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return await b.writeFileAtomic({ path: targetPath, bytes, format });
}
