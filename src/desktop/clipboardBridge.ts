import {
  ClipboardReadResult,
  decodeClipboardBytesToPixelBuffer,
  decodeImageUrlToPixelBuffer,
  deriveClipboardLayerName,
  isAllowedClipboardImageUrl,
  pixelBufferToPngBlob,
  sanitizeAndExtractImageSourcesFromHtml,
  sanitizeSvgMarkup,
} from '../engine/clipboard';
import type { PixelBuffer } from '../engine/types';
import { isTauriDesktop } from './tauriBridge';

export interface NativeClipboardPayload {
  empty?: boolean;
  pngBytes?: Uint8Array | number[] | ArrayBuffer;
  dibBytes?: Uint8Array | number[] | ArrayBuffer;
  bitmapBytes?: Uint8Array | number[] | ArrayBuffer;
  svg?: string;
  html?: string;
  text?: string;
  fileName?: string;
  fileBytes?: Uint8Array | number[] | ArrayBuffer;
  fileMimeType?: string;
  error?: string;
}

interface ElectronDesktopBridge {
  platform?: string;
  isDesktopApp?: boolean;
  readClipboard?: () => Promise<NativeClipboardPayload>;
  writeClipboardImage?: (pngBytes: Uint8Array | number[]) => Promise<{ ok: boolean; error?: string }>;
  writeClipboardText?: (text: string) => Promise<{ ok: boolean; error?: string }>;
}

function getElectronBridge(): ElectronDesktopBridge | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { photoshopDDesktop?: ElectronDesktopBridge };
  return w.photoshopDDesktop ?? null;
}

function toUint8Array(raw: Uint8Array | number[] | ArrayBuffer | undefined): Uint8Array | null {
  if (!raw) return null;
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (Array.isArray(raw)) return Uint8Array.from(raw);
  return null;
}

/** True when running inside the Windows/macOS/Linux Electron desktop shell with clipboard IPC. */
export function hasNativeElectronClipboard(): boolean {
  return typeof getElectronBridge()?.readClipboard === 'function';
}

/**
 * Read OS clipboard asynchronously across:
 * 1. Electron Windows 10/11 Native Clipboard Bridge (CF_DIBV5, CF_DIB, CF_BITMAP, PNG, Explorer files, HTML, SVG, text)
 * 2. Tauri Native Clipboard Bridge (when command available)
 * 3. Browser Async Clipboard API (`navigator.clipboard.read()`)
 *
 * Always reports honest error codes (empty, permission-denied, unsupported, decode-failed, too-large, cors-blocked).
 */
export async function readSystemClipboard(): Promise<ClipboardReadResult> {
  // 1. Electron native Windows desktop bridge
  const electron = getElectronBridge();
  if (typeof electron?.readClipboard === 'function') {
    try {
      const payload = await electron.readClipboard();
      if (payload?.error) {
        return { ok: false, code: 'decode-failed', message: payload.error };
      }
      if (payload && !payload.empty) {
        const htmlParsed = payload.html ? sanitizeAndExtractImageSourcesFromHtml(payload.html) : null;
        const altText = htmlParsed?.imageUrls[0]?.alt;
        const htmlUrl = htmlParsed?.imageUrls[0]?.url;

        // Priority: raw file copied in Explorer -> PNG -> CF_DIBV5/CF_DIB -> SVG -> HTML img -> text
        const fileBytes = toUint8Array(payload.fileBytes);
        if (fileBytes && fileBytes.length > 0) {
          const decoded = await decodeClipboardBytesToPixelBuffer(fileBytes, payload.fileMimeType);
          const isSvg = decoded.mimeType === 'image/svg+xml';
          return {
            ok: true,
            kind: isSvg ? 'svg' : 'image',
            buffer: decoded.buffer,
            svg: isSvg ? sanitizeSvgMarkup(new TextDecoder('utf-8').decode(fileBytes)) : undefined,
            mimeType: decoded.mimeType,
            originalWidth: decoded.originalWidth,
            originalHeight: decoded.originalHeight,
            sourceName: deriveClipboardLayerName({
              fileName: payload.fileName,
              kind: isSvg ? 'svg' : 'image',
              origin: 'electron-native',
            }),
            origin: 'electron-native',
          };
        }

        const pngBytes = toUint8Array(payload.pngBytes);
        if (pngBytes && pngBytes.length > 0) {
          const decoded = await decodeClipboardBytesToPixelBuffer(pngBytes, 'image/png');
          return {
            ok: true,
            kind: 'image',
            buffer: decoded.buffer,
            mimeType: 'image/png',
            originalWidth: decoded.originalWidth,
            originalHeight: decoded.originalHeight,
            sourceName: deriveClipboardLayerName({
              fileName: payload.fileName,
              altText,
              url: htmlUrl,
              kind: 'image',
              origin: 'electron-native',
            }),
            origin: 'electron-native',
          };
        }

        const dibBytes = toUint8Array(payload.dibBytes) ?? toUint8Array(payload.bitmapBytes);
        if (dibBytes && dibBytes.length > 0) {
          const decoded = await decodeClipboardBytesToPixelBuffer(dibBytes, 'image/x-dib');
          return {
            ok: true,
            kind: 'image',
            buffer: decoded.buffer,
            mimeType: decoded.mimeType,
            originalWidth: decoded.originalWidth,
            originalHeight: decoded.originalHeight,
            sourceName: deriveClipboardLayerName({
              fileName: payload.fileName,
              altText,
              kind: 'image',
              origin: 'electron-native',
            }),
            origin: 'electron-native',
          };
        }

        const rawSvg = payload.svg || htmlParsed?.svgMarkup;
        if (rawSvg) {
          const cleanSvg = sanitizeSvgMarkup(rawSvg);
          const decoded = await decodeClipboardBytesToPixelBuffer(
            new TextEncoder().encode(cleanSvg),
            'image/svg+xml'
          );
          return {
            ok: true,
            kind: 'svg',
            buffer: decoded.buffer,
            svg: cleanSvg,
            mimeType: 'image/svg+xml',
            originalWidth: decoded.originalWidth,
            originalHeight: decoded.originalHeight,
            sourceName: deriveClipboardLayerName({ altText, kind: 'svg', origin: 'electron-native' }),
            origin: 'electron-native',
          };
        }

        if (htmlParsed && htmlParsed.imageUrls.length > 0) {
          try {
            const decoded = await decodeImageUrlToPixelBuffer(htmlParsed.imageUrls[0].url);
            return {
              ok: true,
              kind: decoded.mimeType === 'image/svg+xml' ? 'svg' : 'image',
              buffer: decoded.buffer,
              mimeType: decoded.mimeType,
              originalWidth: decoded.originalWidth,
              originalHeight: decoded.originalHeight,
              sourceName: deriveClipboardLayerName({
                altText: htmlParsed.imageUrls[0].alt,
                url: htmlParsed.imageUrls[0].url,
                kind: 'image',
                origin: 'electron-native',
              }),
              origin: 'electron-native',
            };
          } catch {
            return {
              ok: false,
              code: 'cors-blocked',
              message:
                'Could not fetch the copied image URL. Right-click the image and choose "Copy Image", then press Ctrl+V.',
            };
          }
        }

        if (payload.text && payload.text.trim()) {
          return {
            ok: true,
            kind: 'text',
            text: payload.text.trim(),
            mimeType: 'text/plain',
            sourceName: 'Clipboard Text',
            origin: 'electron-native',
          };
        }

        return { ok: false, code: 'empty', message: 'Clipboard is empty.' };
      }
    } catch (err) {
      return {
        ok: false,
        code: 'decode-failed',
        message: err instanceof Error ? err.message : 'Native clipboard read failed.',
      };
    }
  }

  // 2. Tauri native desktop fallback (invokes optional command if installed)
  if (isTauriDesktop() && typeof window !== 'undefined') {
    const w = window as unknown as {
      __TAURI__?: { core?: { invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> } };
    };
    const invoke = w.__TAURI__?.core?.invoke;
    if (typeof invoke === 'function') {
      try {
        const raw = await invoke<NativeClipboardPayload | null>('read_clipboard_image');
        const pngBytes = toUint8Array(raw?.pngBytes);
        const dibBytes = toUint8Array(raw?.dibBytes);
        if (pngBytes && pngBytes.length > 0) {
          const decoded = await decodeClipboardBytesToPixelBuffer(pngBytes, 'image/png');
          return {
            ok: true,
            kind: 'image',
            buffer: decoded.buffer,
            mimeType: 'image/png',
            originalWidth: decoded.originalWidth,
            originalHeight: decoded.originalHeight,
            sourceName: deriveClipboardLayerName({ fileName: raw?.fileName, kind: 'image', origin: 'tauri-native' }),
            origin: 'tauri-native',
          };
        }
        if (dibBytes && dibBytes.length > 0) {
          const decoded = await decodeClipboardBytesToPixelBuffer(dibBytes, 'image/x-dib');
          return {
            ok: true,
            kind: 'image',
            buffer: decoded.buffer,
            mimeType: 'image/x-dib',
            originalWidth: decoded.originalWidth,
            originalHeight: decoded.originalHeight,
            sourceName: deriveClipboardLayerName({ fileName: raw?.fileName, kind: 'image', origin: 'tauri-native' }),
            origin: 'tauri-native',
          };
        }
      } catch {
        // Fall through cleanly to browser Clipboard API
      }
    }
  }

  // 3. Browser Async Clipboard API (`navigator.clipboard.read()`)
  if (typeof navigator === 'undefined' || !navigator.clipboard) {
    return {
      ok: false,
      code: 'permission-denied',
      message: 'Browser clipboard access is unavailable here. Press Ctrl+V directly on the canvas or use Import Image.',
    };
  }

  if (typeof navigator.clipboard.read !== 'function') {
    if (typeof navigator.clipboard.readText === 'function') {
      try {
        const text = (await navigator.clipboard.readText()).trim();
        if (!text) return { ok: false, code: 'empty', message: 'Clipboard is empty.' };
        return {
          ok: true,
          kind: 'text',
          text,
          mimeType: 'text/plain',
          sourceName: 'Clipboard Text',
          origin: 'async-clipboard-api',
        };
      } catch {
        return {
          ok: false,
          code: 'permission-denied',
          message: 'Clipboard permission was denied. Allow clipboard access or press Ctrl+V directly on the canvas.',
        };
      }
    }
    return {
      ok: false,
      code: 'permission-denied',
      message: 'Direct clipboard reading is not supported in this browser. Press Ctrl+V directly on the canvas.',
    };
  }

  try {
    const items = await navigator.clipboard.read();
    if (!items || items.length === 0) {
      return { ok: false, code: 'empty', message: 'Clipboard is empty.' };
    }

    const imagePriority = [
      'image/png',
      'image/svg+xml',
      'image/webp',
      'image/tiff',
      'image/bmp',
      'image/gif',
      'image/jpeg',
    ];

    for (const item of items) {
      const types = item.types.map((t) => t.toLowerCase());
      let htmlAlt: string | undefined;
      let htmlUrl: string | undefined;
      let htmlParsed: ReturnType<typeof sanitizeAndExtractImageSourcesFromHtml> | null = null;

      if (types.includes('text/html')) {
        try {
          const htmlBlob = await item.getType('text/html');
          const html = await htmlBlob.text();
          htmlParsed = sanitizeAndExtractImageSourcesFromHtml(html);
          htmlAlt = htmlParsed.imageUrls[0]?.alt;
          htmlUrl = htmlParsed.imageUrls[0]?.url;
        } catch {
          // ignore html metadata read error
        }
      }

      for (const mime of imagePriority) {
        if (!types.includes(mime)) continue;
        try {
          const blob = await item.getType(mime);
          const bytes = new Uint8Array(await blob.arrayBuffer());
          const decoded = await decodeClipboardBytesToPixelBuffer(bytes, mime);
          const isSvg = decoded.mimeType === 'image/svg+xml';
          return {
            ok: true,
            kind: isSvg ? 'svg' : 'image',
            buffer: decoded.buffer,
            svg: isSvg ? sanitizeSvgMarkup(new TextDecoder('utf-8').decode(bytes)) : undefined,
            mimeType: decoded.mimeType,
            originalWidth: decoded.originalWidth,
            originalHeight: decoded.originalHeight,
            sourceName: deriveClipboardLayerName({
              altText: htmlAlt,
              url: htmlUrl,
              kind: isSvg ? 'svg' : 'image',
              origin: 'async-clipboard-api',
            }),
            origin: 'async-clipboard-api',
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Failed to decode clipboard image.';
          return {
            ok: false,
            code: /large|limit|size/i.test(msg) ? 'too-large' : 'decode-failed',
            message: msg,
          };
        }
      }

      if (htmlParsed?.svgMarkup) {
        try {
          const decoded = await decodeClipboardBytesToPixelBuffer(
            new TextEncoder().encode(htmlParsed.svgMarkup),
            'image/svg+xml'
          );
          return {
            ok: true,
            kind: 'svg',
            buffer: decoded.buffer,
            svg: htmlParsed.svgMarkup,
            mimeType: 'image/svg+xml',
            originalWidth: decoded.originalWidth,
            originalHeight: decoded.originalHeight,
            sourceName: deriveClipboardLayerName({ altText: htmlAlt, kind: 'svg', origin: 'async-clipboard-api' }),
            origin: 'async-clipboard-api',
          };
        } catch (err) {
          return {
            ok: false,
            code: 'decode-failed',
            message: err instanceof Error ? err.message : 'Failed to decode SVG from clipboard.',
          };
        }
      }

      if (htmlParsed && htmlParsed.imageUrls.length > 0) {
        try {
          const decoded = await decodeImageUrlToPixelBuffer(htmlParsed.imageUrls[0].url);
          return {
            ok: true,
            kind: decoded.mimeType === 'image/svg+xml' ? 'svg' : 'image',
            buffer: decoded.buffer,
            mimeType: decoded.mimeType,
            originalWidth: decoded.originalWidth,
            originalHeight: decoded.originalHeight,
            sourceName: deriveClipboardLayerName({
              altText: htmlParsed.imageUrls[0].alt,
              url: htmlParsed.imageUrls[0].url,
              kind: 'image',
              origin: 'async-clipboard-api',
            }),
            origin: 'async-clipboard-api',
          };
        } catch {
          return {
            ok: false,
            code: 'cors-blocked',
            message:
              'This website blocked direct image download. Right-click the image in Chrome and choose "Copy Image", then press Ctrl+V.',
          };
        }
      }

      if (types.includes('text/plain')) {
        const textBlob = await item.getType('text/plain');
        const text = (await textBlob.text()).trim();
        if (text) {
          if (/^<svg\b[\s\S]*<\/svg>$/i.test(text)) {
            try {
              const cleanSvg = sanitizeSvgMarkup(text);
              const decoded = await decodeClipboardBytesToPixelBuffer(
                new TextEncoder().encode(cleanSvg),
                'image/svg+xml'
              );
              return {
                ok: true,
                kind: 'svg',
                buffer: decoded.buffer,
                svg: cleanSvg,
                mimeType: 'image/svg+xml',
                originalWidth: decoded.originalWidth,
                originalHeight: decoded.originalHeight,
                sourceName: 'Pasted Graphic',
                origin: 'async-clipboard-api',
              };
            } catch {
              // fall through to text
            }
          }
          if (isAllowedClipboardImageUrl(text) && text.startsWith('data:image/')) {
            try {
              const decoded = await decodeImageUrlToPixelBuffer(text);
              return {
                ok: true,
                kind: 'image',
                buffer: decoded.buffer,
                mimeType: decoded.mimeType,
                originalWidth: decoded.originalWidth,
                originalHeight: decoded.originalHeight,
                sourceName: 'Pasted Image',
                origin: 'async-clipboard-api',
              };
            } catch {
              // fall through
            }
          }
          return {
            ok: true,
            kind: 'text',
            text,
            mimeType: 'text/plain',
            sourceName: 'Clipboard Text',
            origin: 'async-clipboard-api',
          };
        }
      }
    }

    return {
      ok: false,
      code: 'unsupported',
      message: 'Clipboard contains unsupported content. Copy an image or graphic first.',
    };
  } catch (err) {
    const name = err instanceof DOMException ? err.name : '';
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      return {
        ok: false,
        code: 'permission-denied',
        message: 'Clipboard permission was denied by the browser. Press Ctrl+V directly on the canvas to paste, or use File → Import.',
      };
    }
    return {
      ok: false,
      code: 'decode-failed',
      message: err instanceof Error ? err.message : 'Unable to read clipboard.',
    };
  }
}

/**
 * Write a PixelBuffer to the OS system clipboard as lossless PNG (preserving RGBA transparency).
 * Works across Electron Windows desktop bridge, Tauri desktop bridge, and Browser ClipboardItem API.
 */
export async function writeBufferToSystemClipboard(
  buf: PixelBuffer
): Promise<{ ok: boolean; error?: string }> {
  try {
    const blob = await pixelBufferToPngBlob(buf);

    const electron = getElectronBridge();
    if (typeof electron?.writeClipboardImage === 'function') {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const res = await electron.writeClipboardImage(bytes);
      return res;
    }

    if (isTauriDesktop() && typeof window !== 'undefined') {
      const w = window as unknown as {
        __TAURI__?: { core?: { invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> } };
      };
      const invoke = w.__TAURI__?.core?.invoke;
      if (typeof invoke === 'function') {
        try {
          const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
          await invoke('write_clipboard_image', { pngBytes: bytes });
          return { ok: true };
        } catch {
          // fall through to browser ClipboardItem API
        }
      }
    }

    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.write === 'function' &&
      typeof ClipboardItem !== 'undefined'
    ) {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return { ok: true };
    }

    return { ok: false, error: 'System clipboard image writing is not supported in this browser.' };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Could not write image to system clipboard.',
    };
  }
}
