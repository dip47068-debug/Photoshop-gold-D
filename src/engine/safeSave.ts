import type { ExportFormat } from './fileFormats';
import type { DocumentState } from './types';

export type SafeSaveErrorCode =
  | 'permission-denied'
  | 'file-locked'
  | 'disk-full'
  | 'not-found'
  | 'unsupported-format'
  | 'corrupt-output'
  | 'cancelled'
  | 'in-progress'
  | 'write-failed';

export interface SafeSaveErrorInfo {
  code: SafeSaveErrorCode;
  message: string;
}

export interface SaveOutcomeMessage {
  summary: string;
  warning?: string;
  isFlattened: boolean;
}

export const ALLOWED_SAVE_EXTENSIONS = new Set([
  '.psd',
  '.psb',
  '.psd_d',
  '.psdl',
  '.pdf',
  '.tif',
  '.tiff',
  '.btf',
  '.bigtiff',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
  '.svg',
]);

/** Returns true for raster/flattened export formats that do not preserve separate editable layers on disk. */
export function isFlattenedExportFormat(format: ExportFormat): boolean {
  return format === 'png' || format === 'jpg' || format === 'webp' || format === 'bmp' || format === 'svg';
}

/** Returns true for project/container formats capable of preserving layered editable data. */
export function isLayeredEditableFormat(format: ExportFormat): boolean {
  return (
    format === 'psd_d' ||
    format === 'psdl' ||
    format === 'psd' ||
    format === 'psb' ||
    format === 'tiff' ||
    format === 'bigtiff'
  );
}

/** Validate raw serialized bytes match expected file format magic header before overwriting any original file. */
export function validateDocumentBytesHeader(
  bytes: Uint8Array,
  format: ExportFormat
): { ok: boolean; reason?: string } {
  if (!bytes || bytes.length === 0) {
    return { ok: false, reason: 'Generated file is empty (0 bytes).' };
  }
  switch (format) {
    case 'psd':
    case 'psb': {
      if (
        bytes.length < 26 ||
        bytes[0] !== 0x38 ||
        bytes[1] !== 0x42 ||
        bytes[2] !== 0x50 ||
        bytes[3] !== 0x53
      ) {
        return { ok: false, reason: 'Invalid PSD/PSB header signature (expected 8BPS).' };
      }
      const version = (bytes[4] << 8) | bytes[5];
      if (format === 'psd' && version !== 1) return { ok: false, reason: 'PSD version header mismatch.' };
      if (format === 'psb' && version !== 2) return { ok: false, reason: 'PSB version header mismatch.' };
      return { ok: true };
    }
    case 'pdf':
    case 'pdf-unmerged': {
      if (
        bytes.length < 8 ||
        bytes[0] !== 0x25 ||
        bytes[1] !== 0x50 ||
        bytes[2] !== 0x44 ||
        bytes[3] !== 0x46 ||
        bytes[4] !== 0x2d
      ) {
        return { ok: false, reason: 'Invalid PDF header signature (expected %PDF-).' };
      }
      return { ok: true };
    }
    case 'png': {
      if (
        bytes.length < 16 ||
        bytes[0] !== 0x89 ||
        bytes[1] !== 0x50 ||
        bytes[2] !== 0x4e ||
        bytes[3] !== 0x47
      ) {
        return { ok: false, reason: 'Invalid PNG header signature.' };
      }
      return { ok: true };
    }
    case 'jpg': {
      if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
        return { ok: false, reason: 'Invalid JPEG header signature.' };
      }
      return { ok: true };
    }
    case 'webp': {
      if (
        bytes.length < 12 ||
        bytes[0] !== 0x52 ||
        bytes[1] !== 0x49 ||
        bytes[2] !== 0x46 ||
        bytes[3] !== 0x46 ||
        bytes[8] !== 0x57 ||
        bytes[9] !== 0x45 ||
        bytes[10] !== 0x42 ||
        bytes[11] !== 0x50
      ) {
        return { ok: false, reason: 'Invalid WebP header signature.' };
      }
      return { ok: true };
    }
    case 'bmp': {
      if (bytes.length < 14 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) {
        return { ok: false, reason: 'Invalid BMP header signature (expected BM).' };
      }
      return { ok: true };
    }
    case 'tiff':
    case 'bigtiff': {
      if (bytes.length < 8) return { ok: false, reason: 'TIFF output is truncated.' };
      const isII = bytes[0] === 0x49 && bytes[1] === 0x49;
      const isMM = bytes[0] === 0x4d && bytes[1] === 0x4d;
      if (!isII && !isMM) return { ok: false, reason: 'Invalid TIFF byte-order marker.' };
      const magic = isII ? bytes[2] | (bytes[3] << 8) : (bytes[2] << 8) | bytes[3];
      if (magic !== 42 && magic !== 43) return { ok: false, reason: 'Invalid TIFF magic number.' };
      return { ok: true };
    }
    case 'psd_d': {
      const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 64)).trimStart();
      if (!head.startsWith('{')) return { ok: false, reason: 'Invalid .psd_d JSON project header.' };
      return { ok: true };
    }
    case 'psdl': {
      if (bytes.length < 16) return { ok: false, reason: 'Invalid .psdl tiled project container.' };
      return { ok: true };
    }
    case 'svg': {
      const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 256)).toLowerCase();
      if (!head.includes('<svg')) return { ok: false, reason: 'Invalid SVG document header.' };
      return { ok: true };
    }
    default:
      return { ok: true };
  }
}

/** Produce an honest, format-aware user notification after saving/overwriting a file. */
export function describeSaveResult(
  fileName: string,
  format: ExportFormat,
  warnings: string[] = [],
  options?: { asCopy?: boolean; sourceWasFlattenedPdf?: boolean }
): SaveOutcomeMessage {
  const isFlattened = isFlattenedExportFormat(format);
  if (options?.asCopy) {
    return {
      summary: `Saved copy "${fileName}"${isFlattened ? ' (flattened image; active editable session unchanged)' : ''}`,
      warning: warnings[0],
      isFlattened,
    };
  }
  if (isFlattened) {
    return {
      summary: `Saved & replaced "${fileName}" (flattened ${format.toUpperCase()} — editable layered session stays open)`,
      warning: warnings[0],
      isFlattened: true,
    };
  }
  if (format === 'pdf' || format === 'pdf-unmerged') {
    const pdfNote = options?.sourceWasFlattenedPdf
      ? 'Original PDF was flattened; updated PDF preserves page dimensions and quality.'
      : warnings[0];
    return {
      summary: `Saved & replaced "${fileName}"`,
      warning: pdfNote,
      isFlattened: false,
    };
  }
  return {
    summary: `Saved & replaced "${fileName}"`,
    warning: warnings[0],
    isFlattened: false,
  };
}

/** Classify raw filesystem/browser save errors into actionable, plain-language messages. */
export function classifySaveError(err: unknown, fileName?: string): SafeSaveErrorInfo {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const code = (err as { code?: string } | null)?.code ?? '';
  const target = fileName ? `"${fileName}"` : 'the file';

  if (name === 'AbortError' || /cancelled|canceled/i.test(msg)) {
    return { code: 'cancelled', message: 'Save cancelled.' };
  }
  if (code === 'ENOSPC' || /no space|quota|disk full|insufficient storage/i.test(msg)) {
    return {
      code: 'disk-full',
      message: `Not enough storage space to save ${target}. The original file was not modified.`,
    };
  }
  if (code === 'EBUSY' || code === 'ETXTBSY' || /locked|being used by another process/i.test(msg)) {
    return {
      code: 'file-locked',
      message: `${target} is locked or open in another program. Close it and retry Ctrl+S — the original file is safe.`,
    };
  }
  if (
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'EROFS' ||
    name === 'NotAllowedError' ||
    /permission|read-only|access is denied/i.test(msg)
  ) {
    return {
      code: 'permission-denied',
      message: `Permission denied while saving ${target}. Check file permissions or use Save As (Ctrl+Shift+S). The original file is safe.`,
    };
  }
  if (code === 'ENOENT' || /not found|no such file/i.test(msg)) {
    return {
      code: 'not-found',
      message: `Original folder for ${target} could not be found. Use Save As (Ctrl+Shift+S) to choose a new location.`,
    };
  }
  if (/invalid .*header|signature|empty \(0 bytes\)|truncated|corrupt/i.test(msg)) {
    return {
      code: 'corrupt-output',
      message: `Save aborted before overwriting ${target}: ${msg} The original file was preserved.`,
    };
  }
  return {
    code: 'write-failed',
    message: msg
      ? `Could not save ${target}: ${msg} (Original file was preserved.)`
      : `Could not save ${target}. The original file was preserved — please retry.`,
  };
}

/** True when closing the document should prompt to save unsaved changes. */
export function shouldWarnBeforeClosing(doc: Pick<DocumentState, 'dirty'>): boolean {
  return Boolean(doc.dirty);
}

export interface AtomicReplaceFsAdapter {
  writeTemp: (tempPath: string, bytes: Uint8Array) => Promise<void>;
  syncTemp: (tempPath: string) => Promise<void>;
  getFileSize: (filePath: string) => Promise<number>;
  renameAtomic: (tempPath: string, targetPath: string) => Promise<void>;
  removeTemp: (tempPath: string) => Promise<void>;
}

/**
 * Reusable 7-step transactional safe file replacement engine:
 * 1. Validate format header before writing anything.
 * 2. Write bytes to a unique temp file in the destination folder.
 * 3. Flush/fsync temporary file.
 * 4. Verify temporary file size matches expected byte length.
 * 5. Atomically rename temp file over target file.
 * 6. Verify final target file size.
 * 7. Remove temp file on any failure — NEVER delete or corrupt the original file.
 */
export async function executeAtomicReplace(
  targetPath: string,
  bytes: Uint8Array,
  format: ExportFormat,
  fsAdapter: AtomicReplaceFsAdapter
): Promise<{ ok: true; bytesWritten: number } | { ok: false; error: SafeSaveErrorInfo }> {
  const headerCheck = validateDocumentBytesHeader(bytes, format);
  if (!headerCheck.ok) {
    return {
      ok: false,
      error: {
        code: 'corrupt-output',
        message: headerCheck.reason || 'File integrity check failed before save.',
      },
    };
  }

  const sep = targetPath.includes('\\') && !targetPath.includes('/') ? '\\' : '/';
  const lastSep = Math.max(targetPath.lastIndexOf('/'), targetPath.lastIndexOf('\\'));
  const dir = lastSep >= 0 ? targetPath.slice(0, lastSep) : '.';
  const base = lastSep >= 0 ? targetPath.slice(lastSep + 1) : targetPath;
  const tempPath = `${dir}${sep}.${base}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;

  try {
    await fsAdapter.writeTemp(tempPath, bytes);
    await fsAdapter.syncTemp(tempPath);
    const tempSize = await fsAdapter.getFileSize(tempPath);
    if (tempSize !== bytes.byteLength) {
      throw new Error(`Temp file verification failed (wrote ${tempSize} of ${bytes.byteLength} bytes).`);
    }
    await fsAdapter.renameAtomic(tempPath, targetPath);
    const finalSize = await fsAdapter.getFileSize(targetPath);
    if (finalSize !== bytes.byteLength) {
      throw new Error(`Target file verification failed (${finalSize} vs ${bytes.byteLength} bytes).`);
    }
    return { ok: true, bytesWritten: finalSize };
  } catch (err) {
    try {
      await fsAdapter.removeTemp(tempPath);
    } catch {
      // ignore temp cleanup failure
    }
    return {
      ok: false,
      error: classifySaveError(err, base),
    };
  }
}
