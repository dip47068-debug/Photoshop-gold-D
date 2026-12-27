import { Layer, LayerTransform, PixelBuffer, SelectionMask, VectorPath } from './types';
import { clampByte } from './color';
import { clearSelectionPixels, getSelectionLogicalSize, sampleSelectionMaskAtDoc } from './selection';
import { decodeBMP, decodeTIFF } from './fileFormats';
import { computeWorkingRasterDimensions } from './units';

export type ClipboardContentKind = 'image' | 'svg' | 'text' | 'layer' | 'path' | 'mask';

export type ClipboardErrorCode =
  | 'empty'
  | 'unsupported'
  | 'permission-denied'
  | 'decode-failed'
  | 'too-large'
  | 'no-document'
  | 'cors-blocked';

export interface ClipboardPayload {
  buffer: PixelBuffer;
  offsetX: number;
  offsetY: number;
  layer?: Layer;
  path?: VectorPath;
  isMask?: boolean;
  /** Human-readable name derived from filename, HTML alt text, or content type. */
  sourceName?: string;
  /** Origin document ID for cross-document paste detection. */
  sourceDocId?: string;
  sourceDocWidth?: number;
  sourceDocHeight?: number;
  /** Original MIME type of copied content (e.g. image/png, image/svg+xml). */
  mimeType?: string;
  /** Optional sanitized SVG markup or plain text metadata. */
  svg?: string;
  text?: string;
  /** Monotonic timestamp when internal Photoshop D copy occurred. */
  copiedAt?: number;
  /** Content classification. */
  kind?: ClipboardContentKind;
}

export interface ClipboardReadSuccess {
  ok: true;
  kind: 'image' | 'svg' | 'text';
  buffer?: PixelBuffer;
  svg?: string;
  text?: string;
  mimeType: string;
  sourceName: string;
  originalWidth?: number;
  originalHeight?: number;
  origin: 'electron-native' | 'tauri-native' | 'async-clipboard-api' | 'paste-event';
  warning?: string;
}

export interface ClipboardReadFailure {
  ok: false;
  code: ClipboardErrorCode;
  message: string;
}

export type ClipboardReadResult = ClipboardReadSuccess | ClipboardReadFailure;

export interface PastePlacementOptions {
  /** Keep original offsetX/offsetY instead of centering on visible canvas. */
  inPlace?: boolean;
  offsetX?: number;
  offsetY?: number;
  /** Preserve exact 1:1 dimensions (e.g. internal cross-document copy). */
  preserveExactScale?: boolean;
  /** Fit oversized external images cleanly inside canvas via non-destructive transform scale (default true for external). */
  fitOversized?: boolean;
  /** Optional visible viewport center in document coordinates (accounts for zoom/pan). */
  viewportCenterX?: number;
  viewportCenterY?: number;
}

export interface PastePlacementResult {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  wasScaledToFit: boolean;
}

/** Max allowed single edge (px) before rejecting as excessively large. */
export const MAX_CLIPBOARD_IMAGE_DIM = 16384;
/** Max allowed decoded RGBA bytes (256 MB) to avoid freezing/crashing browser tabs. */
export const MAX_CLIPBOARD_DECODED_BYTES = 256 * 1024 * 1024;
/** Max allowed raw clipboard blob/file size (64 MB). */
export const MAX_CLIPBOARD_RAW_BYTES = 64 * 1024 * 1024;

export function hasComplexLayerTransform(t: LayerTransform): boolean {
  return (
    t.scaleX !== 1 ||
    t.scaleY !== 1 ||
    t.rotation !== 0 ||
    t.skewX !== 0 ||
    t.skewY !== 0 ||
    Boolean(t.flipH) ||
    Boolean(t.flipV)
  );
}

/**
 * Returns true if at least one pixel inside the selection (or entire buffer when selection is null)
 * has non-zero alpha (and non-zero selection weight).
 */
export function hasVisiblePixelsInSelection(
  buf: PixelBuffer,
  selection: SelectionMask | null,
  offsetX = 0,
  offsetY = 0
): boolean {
  const ox = Math.round(offsetX);
  const oy = Math.round(offsetY);
  if (!selection) {
    const data = buf.data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 0) return true;
    }
    return false;
  }
  const { logicalWidth, logicalHeight } = getSelectionLogicalSize(selection);
  const b = selection.bounds;
  const minY = b ? Math.max(0, Math.floor(b.y - oy)) : 0;
  const maxY = b ? Math.min(buf.height, Math.ceil(b.y + b.height - oy)) : buf.height;
  const minX = b ? Math.max(0, Math.floor(b.x - ox)) : 0;
  const maxX = b ? Math.min(buf.width, Math.ceil(b.x + b.width - ox)) : buf.width;

  for (let y = minY; y < maxY; y++) {
    const sy = y + oy;
    if (sy < 0 || sy >= logicalHeight) continue;
    const rowOff = y * buf.width;
    for (let x = minX; x < maxX; x++) {
      const sx = x + ox;
      if (sx < 0 || sx >= logicalWidth) continue;
      if (sampleSelectionMaskAtDoc(selection, sx, sy) > 0 && buf.data[(rowOff + x) * 4 + 3] > 0) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Extracts pixels falling inside `selection` (or the full buffer when selection is null).
 * Always returns `hasContent` so callers avoid wiping the clipboard with blank pixels.
 */
export function extractSelectionPixels(
  buf: PixelBuffer,
  selection: SelectionMask | null,
  offsetX = 0,
  offsetY = 0
): { buffer: PixelBuffer; hasContent: boolean } {
  const out = new Uint8ClampedArray(buf.data.length);
  if (!selection) {
    out.set(buf.data);
    let hasContent = false;
    for (let i = 3; i < out.length; i += 4) {
      if (out[i] > 0) {
        hasContent = true;
        break;
      }
    }
    return { buffer: { width: buf.width, height: buf.height, data: out }, hasContent };
  }

  const ox = Math.round(offsetX);
  const oy = Math.round(offsetY);
  const { logicalWidth, logicalHeight } = getSelectionLogicalSize(selection);
  let hasContent = false;

  for (let y = 0; y < buf.height; y++) {
    const sy = y + oy;
    if (sy < 0 || sy >= logicalHeight) continue;
    const rowOff = y * buf.width;
    for (let x = 0; x < buf.width; x++) {
      const sx = x + ox;
      if (sx < 0 || sx >= logicalWidth) continue;
      const w = sampleSelectionMaskAtDoc(selection, sx, sy);
      if (w <= 0) continue;
      const p = (rowOff + x) * 4;
      const a = clampByte(buf.data[p + 3] * w);
      if (a > 0) {
        hasContent = true;
        out[p] = buf.data[p];
        out[p + 1] = buf.data[p + 1];
        out[p + 2] = buf.data[p + 2];
        out[p + 3] = a;
      }
    }
  }
  return { buffer: { width: buf.width, height: buf.height, data: out }, hasContent };
}

/**
 * Extracts selected pixels for the clipboard and returns the buffer with those pixels cleared.
 */
export function applySelectionCutOnBuffer(
  buf: PixelBuffer,
  selection: SelectionMask | null,
  offsetX = 0,
  offsetY = 0
): { copied: PixelBuffer; remaining: PixelBuffer; hasContent: boolean } {
  const { buffer: copied, hasContent } = extractSelectionPixels(buf, selection, offsetX, offsetY);
  if (!hasContent) {
    return { copied, remaining: buf, hasContent: false };
  }
  const remaining = clearSelectionPixels(buf, selection, offsetX, offsetY);
  return { copied, remaining, hasContent: true };
}

/**
 * Trim a copied PixelBuffer to its tight opaque bounding box while returning the document offset.
 * Keeps memory compact and gives Photoshop-style tight transform boxes around pasted selections!
 */
export function trimTransparentBounds(
  buf: PixelBuffer,
  offsetX = 0,
  offsetY = 0
): { buffer: PixelBuffer; offsetX: number; offsetY: number; isEmpty: boolean } {
  const { width, height, data } = buf;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (data[(row + x) * 4 + 3] > 0) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) {
    return { buffer: buf, offsetX, offsetY, isEmpty: true };
  }
  if (minX === 0 && minY === 0 && maxX === width - 1 && maxY === height - 1) {
    return { buffer: buf, offsetX, offsetY, isEmpty: false };
  }
  const tw = maxX - minX + 1;
  const th = maxY - minY + 1;
  const out = new Uint8ClampedArray(tw * th * 4);
  for (let y = 0; y < th; y++) {
    const srcStart = ((minY + y) * width + minX) * 4;
    const dstStart = y * tw * 4;
    out.set(data.subarray(srcStart, srcStart + tw * 4), dstStart);
  }
  return {
    buffer: { width: tw, height: th, data: out },
    offsetX: offsetX + minX,
    offsetY: offsetY + minY,
    isEmpty: false,
  };
}

/** Detect image MIME type from raw magic bytes (PNG, JPEG, WebP, GIF, BMP, TIFF, SVG). */
export function detectClipboardImageMime(bytes: Uint8Array, declaredMime?: string): string | null {
  if (bytes.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return 'image/png';
    }
  }
  if (bytes.length >= 3) {
    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  }
  if (bytes.length >= 12) {
    // WebP: RIFF....WEBP
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
  }
  if (bytes.length >= 6) {
    // GIF87a / GIF89a
    if (
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) &&
      bytes[5] === 0x61
    ) {
      return 'image/gif';
    }
  }
  if (bytes.length >= 4) {
    // TIFF: II*\0 or MM\0*
    if (
      (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
    ) {
      return 'image/tiff';
    }
    // BigTIFF: II+\0 or MM\0+
    if (
      (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2b && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2b)
    ) {
      return 'image/tiff';
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    // BMP: 'BM'
    return 'image/bmp';
  }
  if (bytes.length >= 40) {
    // Windows DIB / CF_DIB / CF_DIBV5 header starts with header size (40, 108, or 124) LE
    const headerSize = bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24);
    if (headerSize === 40 || headerSize === 108 || headerSize === 124) {
      return 'image/x-dib';
    }
  }
  if (bytes.length >= 5) {
    const head = new TextDecoder('utf-8', { fatal: false })
      .decode(bytes.subarray(0, Math.min(512, bytes.length)))
      .trimStart()
      .toLowerCase();
    if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
      return 'image/svg+xml';
    }
  }
  if (declaredMime) {
    const m = declaredMime.toLowerCase().split(';')[0].trim();
    if (
      [
        'image/png',
        'image/jpeg',
        'image/jpg',
        'image/webp',
        'image/gif',
        'image/bmp',
        'image/tiff',
        'image/svg+xml',
        'image/x-dib',
      ].includes(m)
    ) {
      return m === 'image/jpg' ? 'image/jpeg' : m;
    }
  }
  return null;
}

/**
 * Pure TypeScript decoder for Windows clipboard CF_DIB / CF_DIBV5 / BITMAPINFOHEADER buffers.
 * Supports 24-bit BGR and 32-bit BGRA (including BI_BITFIELDS / alpha mask) in both bottom-up and top-down order.
 */
export function decodeDIBToPixelBuffer(bytes: Uint8Array): PixelBuffer {
  if (bytes.length < 40) {
    throw new Error('Invalid Windows DIB clipboard buffer (too short).');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerSize = dv.getUint32(0, true);
  if (headerSize < 40 || headerSize > bytes.length) {
    throw new Error(`Unsupported Windows DIB header size: ${headerSize}`);
  }
  const width = dv.getInt32(4, true);
  const rawHeight = dv.getInt32(8, true);
  const topDown = rawHeight < 0;
  const height = Math.abs(rawHeight);
  const bpp = dv.getUint16(14, true);
  const compression = dv.getUint32(16, true);
  const colorsUsed = dv.getUint32(32, true);

  if (width <= 0 || height <= 0) {
    throw new Error(`Invalid Windows DIB dimensions: ${width}x${height}`);
  }
  if (width > MAX_CLIPBOARD_IMAGE_DIM || height > MAX_CLIPBOARD_IMAGE_DIM || width * height * 4 > MAX_CLIPBOARD_DECODED_BYTES) {
    throw new Error(`Clipboard DIB image (${width}×${height}) exceeds the maximum supported size.`);
  }
  if (bpp !== 24 && bpp !== 32) {
    throw new Error(`Unsupported Windows DIB bit depth: ${bpp}-bit (supported: 24-bit & 32-bit).`);
  }
  if (compression !== 0 && compression !== 3) {
    throw new Error(`Unsupported Windows DIB compression mode: ${compression}`);
  }

  let rMask = 0x00ff0000;
  let gMask = 0x0000ff00;
  let bMask = 0x000000ff;
  let aMask = 0xff000000;

  let pixelOffset = headerSize + colorsUsed * 4;
  if (compression === 3 && headerSize === 40 && bytes.length >= 52) {
    rMask = dv.getUint32(40, true);
    gMask = dv.getUint32(44, true);
    bMask = dv.getUint32(48, true);
    aMask = bytes.length >= 56 && headerSize === 40 ? 0 : 0xff000000;
    pixelOffset = headerSize + 12 + colorsUsed * 4;
  } else if (headerSize >= 56) {
    const rm = dv.getUint32(40, true);
    const gm = dv.getUint32(44, true);
    const bm = dv.getUint32(48, true);
    const am = dv.getUint32(52, true);
    if (rm || gm || bm) {
      rMask = rm;
      gMask = gm;
      bMask = bm;
      aMask = am;
    }
  }

  const maskShiftScale = (mask: number): { shift: number; max: number } => {
    if (mask === 0) return { shift: 0, max: 0 };
    let shift = 0;
    let m = mask >>> 0;
    while ((m & 1) === 0 && shift < 32) {
      m >>>= 1;
      shift++;
    }
    return { shift, max: m };
  };
  const rInfo = maskShiftScale(rMask);
  const gInfo = maskShiftScale(gMask);
  const bInfo = maskShiftScale(bMask);
  const aInfo = maskShiftScale(aMask);

  const rowStride = Math.floor((bpp * width + 31) / 32) * 4;
  const requiredEnd = pixelOffset + rowStride * height;
  if (requiredEnd > bytes.length) {
    throw new Error('Windows DIB clipboard image data is truncated.');
  }

  const out = new Uint8ClampedArray(width * height * 4);
  let hasNonZeroAlpha = false;

  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : height - 1 - y;
    const srcRow = pixelOffset + srcY * rowStride;
    const dstRow = y * width * 4;
    if (bpp === 24) {
      for (let x = 0; x < width; x++) {
        const s = srcRow + x * 3;
        const d = dstRow + x * 4;
        out[d] = bytes[s + 2];
        out[d + 1] = bytes[s + 1];
        out[d + 2] = bytes[s];
        out[d + 3] = 255;
      }
      hasNonZeroAlpha = true;
    } else {
      for (let x = 0; x < width; x++) {
        const s = srcRow + x * 4;
        const d = dstRow + x * 4;
        if (compression === 3 || headerSize >= 56) {
          const val = dv.getUint32(s, true) >>> 0;
          out[d] = rInfo.max ? Math.round((((val & rMask) >>> rInfo.shift) * 255) / rInfo.max) : 0;
          out[d + 1] = gInfo.max ? Math.round((((val & gMask) >>> gInfo.shift) * 255) / gInfo.max) : 0;
          out[d + 2] = bInfo.max ? Math.round((((val & bMask) >>> bInfo.shift) * 255) / bInfo.max) : 0;
          const a = aInfo.max ? Math.round((((val & aMask) >>> aInfo.shift) * 255) / aInfo.max) : 255;
          out[d + 3] = a;
          if (a > 0) hasNonZeroAlpha = true;
        } else {
          out[d] = bytes[s + 2];
          out[d + 1] = bytes[s + 1];
          out[d + 2] = bytes[s];
          const a = bytes[s + 3];
          out[d + 3] = a;
          if (a > 0) hasNonZeroAlpha = true;
        }
      }
    }
  }

  // Some legacy Windows apps write 32-bit BI_RGB DIBs with all-zero alpha channel meaning opaque.
  if (bpp === 32 && !hasNonZeroAlpha) {
    for (let i = 3; i < out.length; i += 4) out[i] = 255;
  }

  return { width, height, data: out };
}

/**
 * Strip potentially executable elements/attributes from untrusted SVG markup before passive rasterization.
 */
export function sanitizeSvgMarkup(svg: string): string {
  let clean = svg
    // Remove <script>, <foreignObject>, <iframe/embed/object>, and <style> @import rules
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<script\b[^>]*\/\s*>/gi, '')
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/<(iframe|object|embed|applet)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(iframe|object|embed|applet)\b[^>]*\/\s*>/gi, '')
    // Remove inline event handlers (onclick, onload, onerror, etc.)
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    // Block javascript:, vbscript:, and non-image data: URIs in href/xlink:href/src
    .replace(
      /\s+(xlink:href|href|src)\s*=\s*(?:"\s*(?:javascript:|vbscript:|data:(?!image\/(?:png|jpeg|jpg|webp|gif);base64,))[^"]*"|'\s*(?:javascript:|vbscript:|data:(?!image\/(?:png|jpeg|jpg|webp|gif);base64,))[^']*')/gi,
      ''
    );

  // Ensure root <svg> has xmlns so passive Image() decoding always works cleanly
  if (/<svg\b/i.test(clean) && !/xmlns\s*=/i.test(clean.slice(0, 250))) {
    clean = clean.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return clean.trim();
}

/** Validate an image URL extracted from clipboard HTML/text (blocks javascript:, vbscript:, file:, unsafe data:). */
export function isAllowedClipboardImageUrl(rawUrl: string): boolean {
  const url = rawUrl.trim();
  if (!url) return false;
  const lower = url.toLowerCase();
  if (lower.startsWith('data:')) {
    return /^data:image\/(png|jpeg|jpg|webp|gif|bmp|tiff|svg\+xml)(;charset=[^;,]+)?(;base64)?,/i.test(url);
  }
  if (lower.startsWith('blob:')) return true;
  if (lower.startsWith('https://') || lower.startsWith('http://')) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Safely extract image URLs, alt text, inline SVG markup, and plain text from clipboard HTML
 * without executing scripts or injecting untrusted HTML into the live DOM.
 */
export function sanitizeAndExtractImageSourcesFromHtml(html: string): {
  imageUrls: Array<{ url: string; alt?: string }>;
  svgMarkup: string | null;
  plainText: string;
} {
  const imageUrls: Array<{ url: string; alt?: string }> = [];
  let svgMarkup: string | null = null;

  // Extract inline <svg> markup first (if present and substantive)
  const svgMatch = html.match(/<svg\b[\s\S]*?<\/svg>/i);
  if (svgMatch) {
    const cleaned = sanitizeSvgMarkup(svgMatch[0]);
    if (cleaned.includes('<svg') && cleaned.includes('</svg>')) {
      svgMarkup = cleaned;
    }
  }

  // Extract <img ... src="..." alt="..."> safely using attribute regex
  const imgRegex = /<img\b([^>]*)>/gi;
  let match: RegExpExecArray | null;
  while ((match = imgRegex.exec(html)) !== null) {
    const attrs = match[1];
    const srcMatch = attrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const rawSrc = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? '')
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .trim();
    if (!isAllowedClipboardImageUrl(rawSrc)) continue;
    const altMatch = attrs.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const alt = (altMatch?.[1] ?? altMatch?.[2] ?? '').trim() || undefined;
    imageUrls.push({ url: rawSrc, alt });
  }

  const plainText = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();

  return { imageUrls, svgMarkup, plainText };
}

/** Derive a clean, Photoshop-style layer name from a filename, URL, HTML alt text, or content type. */
export function deriveClipboardLayerName(opts: {
  fileName?: string;
  altText?: string;
  url?: string;
  kind?: ClipboardContentKind;
  origin?: string;
}): string {
  const cleanLabel = (raw: string): string => {
    const stripped = raw
      .replace(/\.[^.]+$/, '')
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!stripped) return '';
    return stripped.length > 48 ? `${stripped.slice(0, 48).trim()}` : stripped;
  };

  if (opts.fileName) {
    const base = opts.fileName.split(/[\\/]/).pop() ?? opts.fileName;
    const n = cleanLabel(base);
    if (n && !/^image(\s*\d*)?$/i.test(n)) return n;
  }
  if (opts.altText) {
    const n = cleanLabel(opts.altText);
    if (n && n.length >= 2) return n;
  }
  if (opts.url && !opts.url.startsWith('data:') && !opts.url.startsWith('blob:')) {
    try {
      const pathname = new URL(opts.url).pathname;
      const seg = pathname.split('/').filter(Boolean).pop();
      if (seg) {
        const decoded = decodeURIComponent(seg);
        const n = cleanLabel(decoded);
        if (n && !/^images?$/i.test(n) && n.length >= 2) return n;
      }
    } catch {
      // ignore invalid URL
    }
  }
  if (opts.kind === 'svg') return 'Pasted Graphic';
  if (opts.kind === 'text') return 'Clipboard Text';
  if (opts.origin === 'electron-native' || opts.origin === 'tauri-native') return 'Clipboard Image';
  return 'Pasted Image';
}

/**
 * Compute Photoshop-style placement coordinates and optional non-destructive fit scale.
 * - Preserves full 100% pixel buffer lossless in all cases.
 * - Internal cross-document paste preserves exact 1:1 dimensions and proportions.
 * - External images larger than the active document scale down visually via transform so they fit cleanly with handles ready.
 */
export function computePastePlacement(
  docWidth: number,
  docHeight: number,
  itemWidth: number,
  itemHeight: number,
  options: PastePlacementOptions = {}
): PastePlacementResult {
  const dw = Math.max(1, docWidth);
  const dh = Math.max(1, docHeight);
  const iw = Math.max(1, itemWidth);
  const ih = Math.max(1, itemHeight);

  if (options.inPlace) {
    return {
      x: Math.round(options.offsetX ?? 0),
      y: Math.round(options.offsetY ?? 0),
      scaleX: 1,
      scaleY: 1,
      wasScaledToFit: false,
    };
  }

  let scale = 1;
  let wasScaledToFit = false;
  if (!options.preserveExactScale && options.fitOversized !== false) {
    if (iw > dw || ih > dh) {
      scale = Math.min((dw * 0.92) / iw, (dh * 0.92) / ih);
      wasScaledToFit = scale < 0.999;
    }
  }

  const cx = options.viewportCenterX !== undefined ? options.viewportCenterX : dw / 2;
  const cy = options.viewportCenterY !== undefined ? options.viewportCenterY : dh / 2;
  // Layer transform (x, y) represents top-left of unscaled buffer; compositor pivots around buffer center!
  const x = Math.round(cx - iw / 2);
  const y = Math.round(cy - ih / 2);

  return {
    x,
    y,
    scaleX: Number(scale.toFixed(6)),
    scaleY: Number(scale.toFixed(6)),
    wasScaledToFit,
  };
}

/**
 * Create a non-destructive grayscale-in-alpha Layer Mask PixelBuffer matching an active selection
 * for Adobe Photoshop's `Paste Into` (Ctrl + Alt + Shift + V).
 */
export function createPasteIntoSelectionMask(
  selection: SelectionMask,
  docWidth: number,
  docHeight: number
): PixelBuffer {
  const dims = computeWorkingRasterDimensions(docWidth, docHeight);
  const maskBuf = new Uint8ClampedArray(dims.width * dims.height * 4);
  const scaleX = docWidth / Math.max(1, dims.width);
  const scaleY = docHeight / Math.max(1, dims.height);

  for (let y = 0; y < dims.height; y++) {
    const docY = y * scaleY;
    const row = y * dims.width;
    for (let x = 0; x < dims.width; x++) {
      const docX = x * scaleX;
      const w = sampleSelectionMaskAtDoc(selection, docX, docY);
      const v = clampByte(w * 255);
      const p = (row + x) * 4;
      maskBuf[p] = v;
      maskBuf[p + 1] = v;
      maskBuf[p + 2] = v;
      maskBuf[p + 3] = 255;
    }
  }
  return { width: dims.width, height: dims.height, data: maskBuf };
}

/**
 * Build a complete, independent, editable Photoshop D Layer from a decoded clipboard PixelBuffer.
 */
export function createPastedImageLayer(
  buf: PixelBuffer,
  docWidth: number,
  docHeight: number,
  options: {
    name?: string;
    parentId?: string | null;
    inPlace?: boolean;
    offsetX?: number;
    offsetY?: number;
    preserveExactScale?: boolean;
    viewportCenterX?: number;
    viewportCenterY?: number;
    selectionMask?: SelectionMask | null;
    id?: string;
  } = {}
): { layer: Layer; placement: PastePlacementResult } {
  const placement = computePastePlacement(docWidth, docHeight, buf.width, buf.height, {
    inPlace: options.inPlace,
    offsetX: options.offsetX,
    offsetY: options.offsetY,
    preserveExactScale: options.preserveExactScale,
    fitOversized: !options.preserveExactScale,
    viewportCenterX: options.viewportCenterX,
    viewportCenterY: options.viewportCenterY,
  });

  const mask = options.selectionMask
    ? createPasteIntoSelectionMask(options.selectionMask, docWidth, docHeight)
    : undefined;

  const layer: Layer = {
    id: options.id ?? `layer_paste_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: options.name ?? 'Pasted Image',
    type: 'pixel',
    visible: true,
    locked: false,
    lockedPixels: false,
    lockedPosition: false,
    opacity: 100,
    fillOpacity: 100,
    blendMode: 'normal',
    parentId: options.parentId ?? null,
    clippingMask: false,
    transform: {
      x: placement.x,
      y: placement.y,
      scaleX: placement.scaleX,
      scaleY: placement.scaleY,
      rotation: 0,
      skewX: 0,
      skewY: 0,
      flipH: false,
      flipV: false,
    },
    pixels: buf,
    mask,
    maskEnabled: Boolean(mask),
    styles: {},
  };

  return { layer, placement };
}

/** Decode any supported image Blob/Bytes (PNG, JPEG, WebP, GIF, BMP, TIFF, DIB, sanitized SVG) to a lossless RGBA PixelBuffer. */
export async function decodeClipboardBytesToPixelBuffer(
  bytes: Uint8Array,
  declaredMime?: string
): Promise<{ buffer: PixelBuffer; mimeType: string; originalWidth: number; originalHeight: number }> {
  if (bytes.length === 0) {
    throw new Error('Clipboard image data is empty.');
  }
  if (bytes.length > MAX_CLIPBOARD_RAW_BYTES) {
    throw new Error(`Clipboard image (${Math.round(bytes.length / (1024 * 1024))} MB) exceeds the 64 MB limit.`);
  }

  const detected = detectClipboardImageMime(bytes, declaredMime);
  if (!detected) {
    throw new Error('Unsupported clipboard image format.');
  }

  // Native pure-TS decoders for Windows DIB, BMP, and TIFF (100% alpha & resolution fidelity)
  if (detected === 'image/x-dib') {
    const buf = decodeDIBToPixelBuffer(bytes);
    return { buffer: buf, mimeType: 'image/x-dib', originalWidth: buf.width, originalHeight: buf.height };
  }
  if (detected === 'image/bmp') {
    try {
      const buf = decodeBMP(bytes);
      return { buffer: buf, mimeType: 'image/bmp', originalWidth: buf.width, originalHeight: buf.height };
    } catch {
      // Fall through to browser bitmap decoder if BMP variant is unusual
    }
  }
  if (detected === 'image/tiff') {
    try {
      const buf = decodeTIFF(bytes);
      return { buffer: buf, mimeType: 'image/tiff', originalWidth: buf.width, originalHeight: buf.height };
    } catch {
      // Fall through to browser bitmap decoder
    }
  }

  let blob: Blob;
  if (detected === 'image/svg+xml') {
    const rawSvg = new TextDecoder('utf-8').decode(bytes);
    const cleanSvg = sanitizeSvgMarkup(rawSvg);
    if (!cleanSvg.includes('<svg')) {
      throw new Error('Clipboard SVG content is invalid or empty.');
    }
    blob = new Blob([cleanSvg], { type: 'image/svg+xml;charset=utf-8' });
  } else {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    blob = new Blob([copy], { type: detected });
  }

  const buf = await decodeImageBlobViaCanvas(blob);
  return { buffer: buf, mimeType: detected, originalWidth: buf.width, originalHeight: buf.height };
}

/** Decode a Blob via createImageBitmap (with non-premultiplied lossless color flags) or safe Image fallback. */
async function decodeImageBlobViaCanvas(blob: Blob): Promise<PixelBuffer> {
  if (typeof document === 'undefined') {
    throw new Error('Browser canvas API is not available for decoding compressed image formats.');
  }

  let bitmap: ImageBitmap | null = null;
  let objectUrl: string | null = null;
  const canvas = document.createElement('canvas');

  try {
    let width = 0;
    let height = 0;

    if (typeof createImageBitmap === 'function' && blob.type !== 'image/svg+xml') {
      try {
        bitmap = await createImageBitmap(blob, {
          colorSpaceConversion: 'none',
          premultiplyAlpha: 'none',
        });
      } catch {
        bitmap = await createImageBitmap(blob);
      }
      width = bitmap.width;
      height = bitmap.height;
    }

    if (!bitmap) {
      objectUrl = URL.createObjectURL(blob);
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.decoding = 'async';
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Failed to decode clipboard image.'));
        el.src = objectUrl!;
      });
      width = img.naturalWidth || img.width || 512;
      height = img.naturalHeight || img.height || 512;
      if (width <= 0 || height <= 0) {
        throw new Error('Decoded clipboard image has zero dimensions.');
      }
      if (width > MAX_CLIPBOARD_IMAGE_DIM || height > MAX_CLIPBOARD_IMAGE_DIM || width * height * 4 > MAX_CLIPBOARD_DECODED_BYTES) {
        throw new Error(`Clipboard image (${width}×${height}) is too large to paste safely.`);
      }
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('Could not initialize 2D decoding context.');
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      const imageData = ctx.getImageData(0, 0, width, height);
      return { width, height, data: new Uint8ClampedArray(imageData.data) };
    }

    if (width <= 0 || height <= 0) {
      throw new Error('Decoded clipboard image has zero dimensions.');
    }
    if (width > MAX_CLIPBOARD_IMAGE_DIM || height > MAX_CLIPBOARD_IMAGE_DIM || width * height * 4 > MAX_CLIPBOARD_DECODED_BYTES) {
      throw new Error(`Clipboard image (${width}×${height}) is too large to paste safely.`);
    }

    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Could not initialize 2D decoding context.');
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0);
    const imageData = ctx.getImageData(0, 0, width, height);
    return { width, height, data: new Uint8ClampedArray(imageData.data) };
  } finally {
    if (bitmap) {
      try {
        bitmap.close();
      } catch {
        // ignore close errors
      }
    }
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
    // Release backing GPU/RAM surface immediately
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** Decode an image URL (data:image/*, blob:, or CORS-enabled http/https) safely into a PixelBuffer. */
export async function decodeImageUrlToPixelBuffer(
  rawUrl: string
): Promise<{ buffer: PixelBuffer; mimeType: string; originalWidth: number; originalHeight: number }> {
  if (!isAllowedClipboardImageUrl(rawUrl)) {
    throw new Error('Blocked unsafe or unsupported clipboard image URL.');
  }

  if (rawUrl.startsWith('data:')) {
    const commaIdx = rawUrl.indexOf(',');
    if (commaIdx < 0) throw new Error('Malformed clipboard data URL.');
    const meta = rawUrl.slice(5, commaIdx);
    const payload = rawUrl.slice(commaIdx + 1);
    const mimeType = meta.split(';')[0] || 'image/png';
    if (meta.includes(';base64')) {
      const bin = atob(payload);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return decodeClipboardBytesToPixelBuffer(bytes, mimeType);
    }
    const decodedText = decodeURIComponent(payload);
    const bytes = new TextEncoder().encode(decodedText);
    return decodeClipboardBytesToPixelBuffer(bytes, mimeType);
  }

  const response = await fetch(rawUrl, { mode: 'cors', credentials: 'omit' });
  if (!response.ok) {
    throw new Error(`Could not download clipboard image (HTTP ${response.status}).`);
  }
  const declaredMime = response.headers.get('content-type') ?? undefined;
  const arr = await response.arrayBuffer();
  return decodeClipboardBytesToPixelBuffer(new Uint8Array(arr), declaredMime);
}

/** Encode a PixelBuffer to a lossless PNG Blob (preserving full RGBA transparency). */
export async function pixelBufferToPngBlob(buf: PixelBuffer): Promise<Blob> {
  if (typeof document === 'undefined') {
    throw new Error('Canvas PNG encoder requires a browser environment.');
  }
  const canvas = document.createElement('canvas');
  canvas.width = buf.width;
  canvas.height = buf.height;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not initialize canvas for clipboard export.');
    const clamped = new Uint8ClampedArray(buf.data);
    ctx.putImageData(new ImageData(clamped, buf.width, buf.height), 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('PNG clipboard encoding failed.'))),
        'image/png'
      );
    });
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Extract real image/SVG/HTML/text content synchronously from a native browser `ClipboardEvent.clipboardData`.
 * Works seamlessly for Google Chrome "Copy Image", Windows Snipping Tool, File Explorer, and graphic editors.
 */
export async function extractFromPasteEventData(
  dataTransfer: DataTransfer | null
): Promise<ClipboardReadResult> {
  if (!dataTransfer) {
    return { ok: false, code: 'empty', message: 'Clipboard is empty.' };
  }

  const files = Array.from(dataTransfer.files ?? []);
  const items = Array.from(dataTransfer.items ?? []);

  // 1. Direct image files (Chrome Copy Image, Windows Snipping Tool, Explorer PNG/JPG/WebP/GIF/BMP/TIFF/SVG)
  const imagePriority = [
    'image/png',
    'image/svg+xml',
    'image/webp',
    'image/tiff',
    'image/bmp',
    'image/gif',
    'image/jpeg',
    'image/jpg',
  ];

  // Try to read optional HTML alt text / filename alongside binary image data
  let htmlText = '';
  try {
    htmlText = dataTransfer.getData('text/html') || '';
  } catch {
    htmlText = '';
  }
  const parsedHtml = htmlText ? sanitizeAndExtractImageSourcesFromHtml(htmlText) : null;
  const htmlAlt = parsedHtml?.imageUrls[0]?.alt;
  const htmlUrl = parsedHtml?.imageUrls[0]?.url;

  const sortedFiles = [...files].sort((a, b) => {
    const ia = imagePriority.indexOf((a.type || '').toLowerCase());
    const ib = imagePriority.indexOf((b.type || '').toLowerCase());
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  for (const file of sortedFiles) {
    const isLikelyImage =
      file.type.startsWith('image/') ||
      /\.(png|jpe?g|webp|gif|bmp|tiff?|svg)$/i.test(file.name);
    if (!isLikelyImage) continue;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const decoded = await decodeClipboardBytesToPixelBuffer(bytes, file.type || undefined);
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
          fileName: file.name,
          altText: htmlAlt,
          url: htmlUrl,
          kind: isSvg ? 'svg' : 'image',
          origin: 'paste-event',
        }),
        origin: 'paste-event',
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

  // 2. Direct clipboard items with image MIME types (e.g. DataTransferItem without FileList entry)
  for (const mime of imagePriority) {
    const item = items.find((it) => it.kind === 'file' && it.type.toLowerCase() === mime);
    if (!item) continue;
    const file = item.getAsFile();
    if (!file) continue;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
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
          fileName: file.name,
          altText: htmlAlt,
          url: htmlUrl,
          kind: isSvg ? 'svg' : 'image',
          origin: 'paste-event',
        }),
        origin: 'paste-event',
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

  // 3. Inline SVG or <img src> inside HTML clipboard data
  if (parsedHtml) {
    if (parsedHtml.svgMarkup) {
      try {
        const bytes = new TextEncoder().encode(parsedHtml.svgMarkup);
        const decoded = await decodeClipboardBytesToPixelBuffer(bytes, 'image/svg+xml');
        return {
          ok: true,
          kind: 'svg',
          buffer: decoded.buffer,
          svg: parsedHtml.svgMarkup,
          mimeType: 'image/svg+xml',
          originalWidth: decoded.originalWidth,
          originalHeight: decoded.originalHeight,
          sourceName: deriveClipboardLayerName({ altText: htmlAlt, kind: 'svg', origin: 'paste-event' }),
          origin: 'paste-event',
        };
      } catch (err) {
        return {
          ok: false,
          code: 'decode-failed',
          message: err instanceof Error ? err.message : 'Could not decode SVG graphic from clipboard.',
        };
      }
    }

    if (parsedHtml.imageUrls.length > 0) {
      const first = parsedHtml.imageUrls[0];
      try {
        const decoded = await decodeImageUrlToPixelBuffer(first.url);
        return {
          ok: true,
          kind: decoded.mimeType === 'image/svg+xml' ? 'svg' : 'image',
          buffer: decoded.buffer,
          mimeType: decoded.mimeType,
          originalWidth: decoded.originalWidth,
          originalHeight: decoded.originalHeight,
          sourceName: deriveClipboardLayerName({
            altText: first.alt,
            url: first.url,
            kind: decoded.mimeType === 'image/svg+xml' ? 'svg' : 'image',
            origin: 'paste-event',
          }),
          origin: 'paste-event',
        };
      } catch {
        return {
          ok: false,
          code: 'cors-blocked',
          message:
            'This website blocked direct image download. Right-click the image in Chrome and choose "Copy Image" (not "Copy Image Address"), then press Ctrl+V.',
        };
      }
    }
  }

  // 4. Plain text fallback (supports raw SVG markup, direct image data URL, or editable text)
  let plainText = '';
  try {
    plainText = (dataTransfer.getData('text/plain') || '').trim();
  } catch {
    plainText = '';
  }

  if (plainText) {
    if (/^<svg\b[\s\S]*<\/svg>$/i.test(plainText) || (plainText.startsWith('<?xml') && plainText.includes('<svg'))) {
      try {
        const cleanSvg = sanitizeSvgMarkup(plainText);
        const bytes = new TextEncoder().encode(cleanSvg);
        const decoded = await decodeClipboardBytesToPixelBuffer(bytes, 'image/svg+xml');
        return {
          ok: true,
          kind: 'svg',
          buffer: decoded.buffer,
          svg: cleanSvg,
          mimeType: 'image/svg+xml',
          originalWidth: decoded.originalWidth,
          originalHeight: decoded.originalHeight,
          sourceName: 'Pasted Graphic',
          origin: 'paste-event',
        };
      } catch {
        // fall through to unsupported/text
      }
    }

    if (isAllowedClipboardImageUrl(plainText) && plainText.startsWith('data:image/')) {
      try {
        const decoded = await decodeImageUrlToPixelBuffer(plainText);
        return {
          ok: true,
          kind: decoded.mimeType === 'image/svg+xml' ? 'svg' : 'image',
          buffer: decoded.buffer,
          mimeType: decoded.mimeType,
          originalWidth: decoded.originalWidth,
          originalHeight: decoded.originalHeight,
          sourceName: 'Pasted Image',
          origin: 'paste-event',
        };
      } catch (err) {
        return {
          ok: false,
          code: 'decode-failed',
          message: err instanceof Error ? err.message : 'Failed to decode image data URL.',
        };
      }
    }

    return {
      ok: true,
      kind: 'text',
      text: plainText,
      mimeType: 'text/plain',
      sourceName: 'Clipboard Text',
      origin: 'paste-event',
    };
  }

  if (files.length > 0 || items.length > 0) {
    return {
      ok: false,
      code: 'unsupported',
      message: 'Clipboard contains unsupported content. Copy an image (PNG, JPG, WebP, GIF, BMP, TIFF, SVG) or text.',
    };
  }

  return { ok: false, code: 'empty', message: 'Clipboard is empty.' };
}
