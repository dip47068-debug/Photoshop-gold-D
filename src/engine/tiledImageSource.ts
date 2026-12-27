/**
 * High-Resolution Tiled Image Source & Streaming Header Parsers for Photoshop D.
 *
 * Preserves exact original dimensions and full-resolution image data (>16,384 px)
 * without rejecting uploads or silently downscaling into a single browser canvas.
 * Uses binary header parsing (O(1) RAM), bounded display proxies for instant tools,
 * and lazy tiled/strip decoding via createImageBitmap / BigTIFF streaming with LRU cache.
 */

import { BigTiffHeaderInfo, parseBigTiffHeaderFromBlob, readBigTiffStripOrTile } from './largeFileSystem';
import type { PixelBuffer, TiledImageSourceMeta } from './types';

export interface ParsedImageDimensions {
  width: number;
  height: number;
  format: 'png' | 'jpeg' | 'webp' | 'bmp' | 'gif' | 'tiff' | 'bigtiff' | 'svg' | 'unknown';
  bitsPerSample?: number;
  samplesPerPixel?: number;
}

export interface RegisteredTiledSource {
  meta: TiledImageSourceMeta;
  blob: Blob;
  objectUrl: string | null;
  decodedImage: HTMLImageElement | ImageBitmap | null;
  bigTiffInfo: BigTiffHeaderInfo | null;
  tileCache: Map<string, { canvas: HTMLCanvasElement; bytes: number; lastUsed: number }>;
  inflight: Map<string, Promise<HTMLCanvasElement | null>>;
  totalCacheBytes: number;
}

// ============================================================================
// Pure Binary Header Dimension Parsers (Zero Canvas Limit, O(1) RAM)
// ============================================================================

function readUint16BE(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}

function readUint32BE(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function readUint16LE(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}

function readUint24LE(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
}

function readUint32LE(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function readInt32LE(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24);
}

/**
 * Parse PNG dimensions directly from the 24-byte IHDR header.
 */
export function parsePngDimensions(bytes: Uint8Array): ParsedImageDimensions | null {
  if (bytes.length < 24) return null;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    return null;
  }
  const width = readUint32BE(bytes, 16);
  const height = readUint32BE(bytes, 20);
  if (width <= 0 || height <= 0) return null;
  return {
    width,
    height,
    format: 'png',
    bitsPerSample: bytes[24] || 8,
  };
}

/**
 * Parse JPEG dimensions by walking marker segments to the first SOF marker.
 */
export function parseJpegDimensions(bytes: Uint8Array): ParsedImageDimensions | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    // Standalone markers with no payload length
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (offset + 2 > bytes.length) break;
    const segLen = readUint16BE(bytes, offset);
    if (segLen < 2) break;
    // Start of Frame markers containing dimensions (exclude DHT 0xC4, JPG 0xC8, DAC 0xCC)
    const isSof =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isSof) {
      if (offset + 7 > bytes.length) break;
      const precision = bytes[offset + 2];
      const height = readUint16BE(bytes, offset + 3);
      const width = readUint16BE(bytes, offset + 5);
      const components = bytes[offset + 7];
      if (width > 0 && height > 0) {
        return {
          width,
          height,
          format: 'jpeg',
          bitsPerSample: precision || 8,
          samplesPerPixel: components || 3,
        };
      }
      break;
    }
    // Start of Scan reached without SOF in scanned window
    if (marker === 0xda) break;
    offset += segLen;
  }
  return null;
}

/**
 * Parse WebP dimensions from VP8X (extended), VP8 (lossy), or VP8L (lossless) chunk headers.
 */
export function parseWebpDimensions(bytes: Uint8Array): ParsedImageDimensions | null {
  if (bytes.length < 30) return null;
  if (
    bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46 || // RIFF
    bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50 // WEBP
  ) {
    return null;
  }
  const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (chunk === 'VP8X' && bytes.length >= 30) {
    const width = readUint24LE(bytes, 24) + 1;
    const height = readUint24LE(bytes, 27) + 1;
    if (width > 0 && height > 0) return { width, height, format: 'webp' };
  } else if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
    const bits = readUint32LE(bytes, 21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    if (width > 0 && height > 0) return { width, height, format: 'webp' };
  } else if (chunk === 'VP8 ' && bytes.length >= 30) {
    if (bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = readUint16LE(bytes, 26) & 0x3fff;
      const height = readUint16LE(bytes, 28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height, format: 'webp' };
    }
  }
  return null;
}

/**
 * Parse BMP dimensions directly from DIB header.
 */
export function parseBmpDimensions(bytes: Uint8Array): ParsedImageDimensions | null {
  if (bytes.length < 26 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return null;
  const dibSize = readUint32LE(bytes, 14);
  if (dibSize === 12) {
    const width = readUint16LE(bytes, 18);
    const height = readUint16LE(bytes, 20);
    if (width > 0 && height > 0) return { width, height, format: 'bmp' };
    return null;
  }
  const width = Math.abs(readInt32LE(bytes, 18));
  const height = Math.abs(readInt32LE(bytes, 22));
  if (width > 0 && height > 0) {
    return {
      width,
      height,
      format: 'bmp',
      bitsPerSample: bytes.length >= 30 ? readUint16LE(bytes, 28) : 24,
    };
  }
  return null;
}

/**
 * Parse GIF dimensions from Logical Screen Descriptor.
 */
export function parseGifDimensions(bytes: Uint8Array): ParsedImageDimensions | null {
  if (bytes.length < 10) return null;
  const sig = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null;
  const width = readUint16LE(bytes, 6);
  const height = readUint16LE(bytes, 8);
  if (width > 0 && height > 0) return { width, height, format: 'gif' };
  return null;
}

/**
 * Parse classic TIFF (version 42, LE/BE) dimensions from IFD0 slice without loading pixels.
 */
export async function parseClassicTiffDimensionsFromBlob(blob: Blob): Promise<ParsedImageDimensions | null> {
  if (blob.size < 8) return null;
  const head = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  const le = head[0] === 0x49 && head[1] === 0x49;
  const be = head[0] === 0x4d && head[1] === 0x4d;
  if (!le && !be) return null;
  const hView = new DataView(head.buffer, head.byteOffset, head.byteLength);
  if (hView.getUint16(2, le) !== 42) return null;
  const ifdOff = hView.getUint32(4, le);
  if (ifdOff < 8 || ifdOff + 2 > blob.size) return null;

  const countBytes = new Uint8Array(await blob.slice(ifdOff, ifdOff + 2).arrayBuffer());
  const count = new DataView(countBytes.buffer).getUint16(0, le);
  const safeCount = Math.min(count, 512);
  const entriesEnd = Math.min(blob.size, ifdOff + 2 + safeCount * 12);
  if (entriesEnd <= ifdOff + 2) return null;

  const entryBytes = new Uint8Array(await blob.slice(ifdOff + 2, entriesEnd).arrayBuffer());
  const eView = new DataView(entryBytes.buffer);
  let width = 0;
  let height = 0;
  let samplesPerPixel = 4;

  for (let i = 0; i < safeCount; i++) {
    const base = i * 12;
    if (base + 12 > entryBytes.length) break;
    const tag = eView.getUint16(base, le);
    const type = eView.getUint16(base + 2, le);
    const readSingle = () => (type === 3 ? eView.getUint16(base + 8, le) : eView.getUint32(base + 8, le));
    if (tag === 256) width = readSingle();
    else if (tag === 257) height = readSingle();
    else if (tag === 277) samplesPerPixel = readSingle();
  }

  if (width > 0 && height > 0) {
    return { width, height, format: 'tiff', samplesPerPixel };
  }
  return null;
}

/**
 * Parse SVG width/height/viewBox from the leading text slice.
 */
export function parseSvgDimensions(text: string): ParsedImageDimensions | null {
  const svgTag = text.match(/<svg\b[^>]*>/i)?.[0];
  if (!svgTag) return null;
  const wMatch = svgTag.match(/\bwidth\s*=\s*["']\s*([0-9.]+)(?:px)?\s*["']/i);
  const hMatch = svgTag.match(/\bheight\s*=\s*["']\s*([0-9.]+)(?:px)?\s*["']/i);
  const vbMatch = svgTag.match(/\bviewBox\s*=\s*["']\s*[-0-9.]+[,\s]+[-0-9.]+[,\s]+([0-9.]+)[,\s]+([0-9.]+)\s*["']/i);
  const width = wMatch ? Math.round(Number(wMatch[1])) : vbMatch ? Math.round(Number(vbMatch[1])) : 0;
  const height = hMatch ? Math.round(Number(hMatch[1])) : vbMatch ? Math.round(Number(vbMatch[2])) : 0;
  if (width > 0 && height > 0) return { width, height, format: 'svg' };
  return null;
}

/**
 * Parse exact original image dimensions from ANY Blob (including >16,384 px and multi-GB files)
 * using tiny header slices only — never creates a canvas and never rejects oversized images.
 */
export async function parseImageDimensionsFromBlob(
  blob: Blob,
  fileName = ''
): Promise<ParsedImageDimensions | null> {
  if (blob.size < 8) return null;
  const headLen = Math.min(blob.size, 64 * 1024);
  const head = new Uint8Array(await blob.slice(0, headLen).arrayBuffer());

  const png = parsePngDimensions(head);
  if (png) return png;

  const jpeg = parseJpegDimensions(head);
  if (jpeg) return jpeg;

  // For large JPEGs where EXIF/ICC metadata pushes SOF past 64 KB, scan up to 2 MB
  if (head[0] === 0xff && head[1] === 0xd8 && blob.size > headLen) {
    const extHead = new Uint8Array(await blob.slice(0, Math.min(blob.size, 2 * 1024 * 1024)).arrayBuffer());
    const deepJpeg = parseJpegDimensions(extHead);
    if (deepJpeg) return deepJpeg;
  }

  const webp = parseWebpDimensions(head);
  if (webp) return webp;

  const bmp = parseBmpDimensions(head);
  if (bmp) return bmp;

  const gif = parseGifDimensions(head);
  if (gif) return gif;

  // BigTIFF / Classic TIFF
  const le = head[0] === 0x49 && head[1] === 0x49;
  const be = head[0] === 0x4d && head[1] === 0x4d;
  if (le || be) {
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const magic = view.getUint16(2, le);
    if (magic === 43) {
      const info = await parseBigTiffHeaderFromBlob(blob);
      if (info && info.width > 0 && info.height > 0) {
        return {
          width: info.width,
          height: info.height,
          format: 'bigtiff',
          samplesPerPixel: info.samplesPerPixel,
        };
      }
    } else if (magic === 42) {
      return await parseClassicTiffDimensionsFromBlob(blob);
    }
  }

  // SVG check
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.svg') || blob.type === 'image/svg+xml') {
    const txt = new TextDecoder().decode(head.subarray(0, Math.min(head.length, 16384)));
    return parseSvgDimensions(txt);
  }

  return null;
}

/**
 * Determine whether a raster image exceeds safe single-canvas decode/edit bounds
 * and should use the virtual tiled source pipeline while preserving exact original dimensions.
 */
export function needsTiledImagePipeline(width: number, height: number, maxDecodeDim = 4096): boolean {
  return Math.max(width, height) > maxDecodeDim || width * height > 12_000_000;
}

/**
 * Compute a safe bounded display proxy size that preserves exact aspect ratio.
 */
export function computeDisplayProxyDimensions(
  origWidth: number,
  origHeight: number,
  maxSide = 3072,
  maxPixels = 6_500_000
): { width: number; height: number; scale: number } {
  const safeW = Math.max(1, Math.round(origWidth));
  const safeH = Math.max(1, Math.round(origHeight));
  const scaleSide = Math.max(safeW, safeH) > maxSide ? maxSide / Math.max(safeW, safeH) : 1;
  const scalePx = safeW * safeH > maxPixels ? Math.sqrt(maxPixels / (safeW * safeH)) : 1;
  const scale = Math.max(0.00001, Math.min(1, scaleSide, scalePx));
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
    scale,
  };
}

/**
 * Render an exact rectangular sub-region from an uncompressed BigTIFF directly into a PixelBuffer.
 * Never allocates the full image!
 */
export async function decodeBigTiffRegionToBuffer(
  blob: Blob,
  info: BigTiffHeaderInfo,
  sx: number,
  sy: number,
  sw: number,
  sh: number
): Promise<PixelBuffer | null> {
  if (info.compression !== 1 || info.width <= 0 || info.height <= 0) return null;
  const rx0 = Math.max(0, Math.floor(sx));
  const ry0 = Math.max(0, Math.floor(sy));
  const rx1 = Math.min(info.width, Math.ceil(sx + sw));
  const ry1 = Math.min(info.height, Math.ceil(sy + sh));
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;
  if (rw <= 0 || rh <= 0) return null;

  const out = new Uint8ClampedArray(rw * rh * 4);
  const spp = info.samplesPerPixel || 4;

  if (info.isTiled && info.tileWidth > 0 && info.tileHeight > 0) {
    const tw = info.tileWidth;
    const th = info.tileHeight;
    const cols = Math.ceil(info.width / tw);
    const tx0 = Math.floor(rx0 / tw);
    const tx1 = Math.min(cols - 1, Math.floor((rx1 - 1) / tw));
    const ty0 = Math.floor(ry0 / th);
    const ty1 = Math.floor((ry1 - 1) / th);

    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const idx = ty * cols + tx;
        const tileRaw = await readBigTiffStripOrTile(blob, info, idx);
        if (!tileRaw) continue;
        const tileX0 = tx * tw;
        const tileY0 = ty * th;
        const ix0 = Math.max(rx0, tileX0);
        const iy0 = Math.max(ry0, tileY0);
        const ix1 = Math.min(rx1, tileX0 + tw);
        const iy1 = Math.min(ry1, tileY0 + th);
        for (let y = iy0; y < iy1; y++) {
          const srcRow = y - tileY0;
          const dstRow = y - ry0;
          for (let x = ix0; x < ix1; x++) {
            const srcCol = x - tileX0;
            const sIdx = (srcRow * tw + srcCol) * spp;
            const dIdx = (dstRow * rw + (x - rx0)) * 4;
            out[dIdx] = tileRaw[sIdx];
            out[dIdx + 1] = tileRaw[sIdx + 1] ?? tileRaw[sIdx];
            out[dIdx + 2] = tileRaw[sIdx + 2] ?? tileRaw[sIdx];
            out[dIdx + 3] = spp >= 4 ? tileRaw[sIdx + 3] : 255;
          }
        }
      }
    }
    return { width: rw, height: rh, data: out };
  }

  // Strip-based uncompressed BigTIFF
  const rps = Math.max(1, info.rowsPerStrip || info.height);
  const s0 = Math.floor(ry0 / rps);
  const s1 = Math.min(info.dataOffsets.length - 1, Math.floor((ry1 - 1) / rps));
  for (let s = s0; s <= s1; s++) {
    const stripRaw = await readBigTiffStripOrTile(blob, info, s);
    if (!stripRaw) continue;
    const stripY0 = s * rps;
    const stripRows = Math.min(rps, info.height - stripY0);
    const iy0 = Math.max(ry0, stripY0);
    const iy1 = Math.min(ry1, stripY0 + stripRows);
    for (let y = iy0; y < iy1; y++) {
      const localRow = y - stripY0;
      const dstRow = y - ry0;
      for (let x = rx0; x < rx1; x++) {
        const sIdx = (localRow * info.width + x) * spp;
        if (sIdx + 2 >= stripRaw.length) continue;
        const dIdx = (dstRow * rw + (x - rx0)) * 4;
        out[dIdx] = stripRaw[sIdx];
        out[dIdx + 1] = stripRaw[sIdx + 1] ?? stripRaw[sIdx];
        out[dIdx + 2] = stripRaw[sIdx + 2] ?? stripRaw[sIdx];
        out[dIdx + 3] = spp >= 4 ? stripRaw[sIdx + 3] : 255;
      }
    }
  }
  return { width: rw, height: rh, data: out };
}

/**
 * Decode a memory-safe display proxy PixelBuffer from any uploaded image Blob,
 * even when original dimensions exceed 16,384 px.
 */
export async function buildDisplayProxyFromBlob(
  blob: Blob,
  origWidth: number,
  origHeight: number,
  maxSide: number,
  maxPixels: number,
  bigTiffInfo?: BigTiffHeaderInfo | null
): Promise<{ pixels: PixelBuffer; displayScale: number; decodedFullRef: ImageBitmap | HTMLImageElement | null; warning?: string }> {
  const target = computeDisplayProxyDimensions(origWidth, origHeight, maxSide, maxPixels);

  // Path 1: Uncompressed BigTIFF — sample down directly from strips/tiles in O(tile) RAM!
  if (bigTiffInfo && bigTiffInfo.compression === 1) {
    try {
      const proxyData = new Uint8ClampedArray(target.width * target.height * 4);
      const spp = bigTiffInfo.samplesPerPixel || 4;
      const bandCount = Math.max(1, Math.min(16, Math.ceil(target.height / 64)));
      const bandOutH = Math.ceil(target.height / bandCount);
      for (let b = 0; b < bandCount; b++) {
        const dy0 = b * bandOutH;
        const dy1 = Math.min(target.height, dy0 + bandOutH);
        const sy0 = Math.floor(dy0 / target.scale);
        const sy1 = Math.min(origHeight, Math.ceil(dy1 / target.scale));
        const sh = Math.max(1, sy1 - sy0);
        // Only read strips/tiles intersecting this sampled band (bounded height)
        const sampleRows = Math.min(sh, bigTiffInfo.isTiled ? bigTiffInfo.tileHeight || 256 : bigTiffInfo.rowsPerStrip || 64);
        const stepY = Math.max(1, Math.floor(sh / Math.max(1, dy1 - dy0)));
        if (bigTiffInfo.isTiled && bigTiffInfo.tileWidth > 0 && bigTiffInfo.tileHeight > 0) {
          const cols = Math.ceil(origWidth / bigTiffInfo.tileWidth);
          for (let dy = dy0; dy < dy1; dy++) {
            const sy = Math.min(origHeight - 1, Math.floor(dy / target.scale));
            const ty = Math.floor(sy / bigTiffInfo.tileHeight);
            const rowInTile = sy - ty * bigTiffInfo.tileHeight;
            for (let tx = 0; tx < cols; tx++) {
              const raw = await readBigTiffStripOrTile(blob, bigTiffInfo, ty * cols + tx);
              if (!raw) continue;
              const dxStart = Math.floor(tx * bigTiffInfo.tileWidth * target.scale);
              const dxEnd = Math.min(target.width, Math.ceil((tx + 1) * bigTiffInfo.tileWidth * target.scale));
              for (let dx = dxStart; dx < dxEnd; dx++) {
                const sx = Math.min(origWidth - 1, Math.floor(dx / target.scale));
                const colInTile = sx - tx * bigTiffInfo.tileWidth;
                if (colInTile < 0 || colInTile >= bigTiffInfo.tileWidth) continue;
                const sIdx = (rowInTile * bigTiffInfo.tileWidth + colInTile) * spp;
                const dIdx = (dy * target.width + dx) * 4;
                proxyData[dIdx] = raw[sIdx];
                proxyData[dIdx + 1] = raw[sIdx + 1] ?? raw[sIdx];
                proxyData[dIdx + 2] = raw[sIdx + 2] ?? raw[sIdx];
                proxyData[dIdx + 3] = spp >= 4 ? raw[sIdx + 3] : 255;
              }
            }
          }
        } else {
          void sampleRows;
          void stepY;
          const rps = Math.max(1, bigTiffInfo.rowsPerStrip || origHeight);
          for (let dy = dy0; dy < dy1; dy++) {
            const sy = Math.min(origHeight - 1, Math.floor(dy / target.scale));
            const sIdxStrip = Math.floor(sy / rps);
            const raw = await readBigTiffStripOrTile(blob, bigTiffInfo, sIdxStrip);
            if (!raw) continue;
            const localRow = sy - sIdxStrip * rps;
            for (let dx = 0; dx < target.width; dx++) {
              const sx = Math.min(origWidth - 1, Math.floor(dx / target.scale));
              const pIdx = (localRow * origWidth + sx) * spp;
              if (pIdx + 2 >= raw.length) continue;
              const dIdx = (dy * target.width + dx) * 4;
              proxyData[dIdx] = raw[pIdx];
              proxyData[dIdx + 1] = raw[pIdx + 1] ?? raw[pIdx];
              proxyData[dIdx + 2] = raw[pIdx + 2] ?? raw[pIdx];
              proxyData[dIdx + 3] = spp >= 4 ? raw[pIdx + 3] : 255;
            }
          }
        }
        await new Promise((r) => setTimeout(r, 0));
      }
      return {
        pixels: { width: target.width, height: target.height, data: proxyData },
        displayScale: target.scale,
        decodedFullRef: null,
      };
    } catch {
      // Fall through to clean proxy fallback
    }
  }

  // Path 2: createImageBitmap with resizeWidth/resizeHeight — bypasses full-size canvas allocation in Chromium/Firefox/Safari!
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob, {
        resizeWidth: target.width,
        resizeHeight: target.height,
        resizeQuality: 'high',
      });
      const c = document.createElement('canvas');
      c.width = target.width;
      c.height = target.height;
      const ctx = c.getContext('2d');
      if (!ctx) throw new Error('2D context unavailable');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, target.width, target.height);
      const imgData = ctx.getImageData(0, 0, target.width, target.height);
      bitmap.close();
      return {
        pixels: { width: target.width, height: target.height, data: imgData.data },
        displayScale: target.scale,
        decodedFullRef: null,
      };
    } catch {
      // Try un-resized ImageBitmap or HTMLImageElement below
    }
  }

  // Path 3: HTMLImageElement decode drawn onto bounded proxy canvas
  if (typeof Image !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    try {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.decoding = 'async';
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('Browser image decoder rejected file'));
        img.src = url;
      });
      const actualW = img.naturalWidth || origWidth;
      const actualH = img.naturalHeight || origHeight;
      const finalTarget = computeDisplayProxyDimensions(actualW, actualH, maxSide, maxPixels);
      const c = document.createElement('canvas');
      c.width = finalTarget.width;
      c.height = finalTarget.height;
      const ctx = c.getContext('2d');
      if (!ctx) {
        URL.revokeObjectURL(url);
        throw new Error('2D context unavailable');
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, finalTarget.width, finalTarget.height);
      const imgData = ctx.getImageData(0, 0, finalTarget.width, finalTarget.height);
      URL.revokeObjectURL(url);
      return {
        pixels: { width: finalTarget.width, height: finalTarget.height, data: imgData.data },
        displayScale: finalTarget.scale,
        decodedFullRef: img,
      };
    } catch {
      // Fall through to tiled crop decode attempt
    }
  }

  // Path 4: Last-resort clean placeholder grid (never rejects >16,384 px dimensions!)
  const fallbackData = new Uint8ClampedArray(target.width * target.height * 4);
  for (let i = 0; i < fallbackData.length; i += 4) {
    fallbackData[i] = 44;
    fallbackData[i + 1] = 48;
    fallbackData[i + 2] = 56;
    fallbackData[i + 3] = 255;
  }
  return {
    pixels: { width: target.width, height: target.height, data: fallbackData },
    displayScale: target.scale,
    decodedFullRef: null,
    warning: `Original ${origWidth.toLocaleString()} × ${origHeight.toLocaleString()} px preserved as tiled virtual source; browser native decoder could not materialize a full preview bitmap.`,
  };
}

// ============================================================================
// Runtime Tiled Source Registry & LRU Region Tile Cache
// ============================================================================

const DEFAULT_TILE_CACHE_BUDGET_BYTES = 160 * 1024 * 1024; // 160 MB max full-res tile cache

class TiledImageSourceRegistry {
  private sources = new Map<string, RegisteredTiledSource>();
  private tick = 1;
  private listeners = new Set<(sourceId: string) => void>();
  private maxBytes = DEFAULT_TILE_CACHE_BUDGET_BYTES;

  onTileReady(cb: (sourceId: string) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  setCacheBudgetMb(mb: number): void {
    this.maxBytes = Math.max(32, mb) * 1024 * 1024;
    this.evictAcrossAll();
  }

  register(params: {
    blob: Blob;
    fileName: string;
    mimeType: string;
    origWidth: number;
    origHeight: number;
    displayScale: number;
    isBigTiff?: boolean;
    bigTiffInfo?: BigTiffHeaderInfo | null;
    decodedImage?: HTMLImageElement | ImageBitmap | null;
  }): TiledImageSourceMeta {
    const sourceId = `tsrc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const meta: TiledImageSourceMeta = {
      sourceId,
      fileName: params.fileName,
      mimeType: params.mimeType || params.blob.type || 'application/octet-stream',
      origWidth: Math.max(1, Math.round(params.origWidth)),
      origHeight: Math.max(1, Math.round(params.origHeight)),
      fileSize: params.blob.size,
      displayScale: params.displayScale,
      isBigTiff: Boolean(params.isBigTiff),
      preservedOriginal: true,
      editsApplied: false,
    };
    this.sources.set(sourceId, {
      meta,
      blob: params.blob,
      objectUrl: null,
      decodedImage: params.decodedImage ?? null,
      bigTiffInfo: params.bigTiffInfo ?? null,
      tileCache: new Map(),
      inflight: new Map(),
      totalCacheBytes: 0,
    });
    return meta;
  }

  has(sourceId: string): boolean {
    return this.sources.has(sourceId);
  }

  getEntry(sourceId: string): RegisteredTiledSource | undefined {
    return this.sources.get(sourceId);
  }

  getBlob(sourceId: string): Blob | null {
    return this.sources.get(sourceId)?.blob ?? null;
  }

  private tileKey(sx: number, sy: number, sw: number, sh: number, outW: number, outH: number): string {
    return `${sx},${sy},${sw},${sh}@${outW}x${outH}`;
  }

  /**
   * Synchronous cache lookup for compositor hot paths.
   */
  getCachedRegionCanvas(
    sourceId: string,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    outW: number,
    outH: number
  ): HTMLCanvasElement | null {
    const entry = this.sources.get(sourceId);
    if (!entry) return null;
    const key = this.tileKey(sx, sy, sw, sh, outW, outH);
    const cached = entry.tileCache.get(key);
    if (!cached) return null;
    cached.lastUsed = this.tick++;
    return cached.canvas;
  }

  /**
   * Async decode of an exact full-resolution region from the original Blob / BigTIFF.
   * Safe for images >16,384 px and multi-GB files: never allocates a full-size canvas!
   */
  async ensureRegionLoaded(
    sourceId: string,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    outW: number,
    outH: number,
    silent = false
  ): Promise<HTMLCanvasElement | null> {
    const entry = this.sources.get(sourceId);
    if (!entry || typeof document === 'undefined') return null;

    const cx = Math.max(0, Math.min(entry.meta.origWidth - 1, Math.floor(sx)));
    const cy = Math.max(0, Math.min(entry.meta.origHeight - 1, Math.floor(sy)));
    const cw = Math.max(1, Math.min(entry.meta.origWidth - cx, Math.ceil(sw)));
    const ch = Math.max(1, Math.min(entry.meta.origHeight - cy, Math.ceil(sh)));
    const dw = Math.max(1, Math.min(4096, Math.round(outW)));
    const dh = Math.max(1, Math.min(4096, Math.round(outH)));
    const key = this.tileKey(cx, cy, cw, ch, dw, dh);

    const existing = entry.tileCache.get(key);
    if (existing) {
      existing.lastUsed = this.tick++;
      return existing.canvas;
    }
    const pending = entry.inflight.get(key);
    if (pending) return pending;

    const promise = (async (): Promise<HTMLCanvasElement | null> => {
      try {
        let canvas: HTMLCanvasElement | null = null;

        // BigTIFF true sub-region streaming
        if (entry.bigTiffInfo && entry.bigTiffInfo.compression === 1) {
          const buf = await decodeBigTiffRegionToBuffer(entry.blob, entry.bigTiffInfo, cx, cy, cw, ch);
          if (buf) {
            const rawC = document.createElement('canvas');
            rawC.width = buf.width;
            rawC.height = buf.height;
            rawC.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(buf.data), buf.width, buf.height), 0, 0);
            if (buf.width === dw && buf.height === dh) {
              canvas = rawC;
            } else {
              canvas = document.createElement('canvas');
              canvas.width = dw;
              canvas.height = dh;
              const ctx = canvas.getContext('2d');
              if (ctx) {
                ctx.imageSmoothingEnabled = true;
                ctx.imageSmoothingQuality = 'high';
                ctx.drawImage(rawC, 0, 0, dw, dh);
              }
              rawC.width = 0;
              rawC.height = 0;
            }
          }
        }

        // Standard PNG/JPG/WebP/BMP/GIF sub-region crop via createImageBitmap
        if (!canvas && typeof createImageBitmap === 'function') {
          try {
            const bm = await createImageBitmap(entry.blob, cx, cy, cw, ch, {
              resizeWidth: dw,
              resizeHeight: dh,
              resizeQuality: 'high',
            });
            canvas = document.createElement('canvas');
            canvas.width = dw;
            canvas.height = dh;
            const ctx = canvas.getContext('2d');
            if (ctx) {
              ctx.imageSmoothingEnabled = true;
              ctx.imageSmoothingQuality = 'high';
              ctx.drawImage(bm, 0, 0, dw, dh);
            }
            bm.close();
          } catch {
            // Try reusing already decoded HTMLImageElement
          }
        }

        // Fallback: crop from already-decoded HTMLImageElement / ImageBitmap
        if (!canvas && entry.decodedImage) {
          canvas = document.createElement('canvas');
          canvas.width = dw;
          canvas.height = dh;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(entry.decodedImage, cx, cy, cw, ch, 0, 0, dw, dh);
          }
        }

        if (canvas) {
          const bytes = dw * dh * 4;
          entry.tileCache.set(key, { canvas, bytes, lastUsed: this.tick++ });
          entry.totalCacheBytes += bytes;
          this.evictAcrossAll();
          if (!silent) {
            for (const cb of this.listeners) cb(sourceId);
          }
        }
        return canvas;
      } catch {
        return null;
      } finally {
        entry.inflight.delete(key);
      }
    })();

    entry.inflight.set(key, promise);
    return promise;
  }

  private evictAcrossAll(): void {
    let total = 0;
    for (const src of this.sources.values()) total += src.totalCacheBytes;
    if (total <= this.maxBytes) return;

    const all: Array<{ src: RegisteredTiledSource; key: string; bytes: number; lastUsed: number; canvas: HTMLCanvasElement }> = [];
    for (const src of this.sources.values()) {
      for (const [key, item] of src.tileCache.entries()) {
        all.push({ src, key, bytes: item.bytes, lastUsed: item.lastUsed, canvas: item.canvas });
      }
    }
    all.sort((a, b) => a.lastUsed - b.lastUsed);
    for (const item of all) {
      if (total <= this.maxBytes) break;
      item.canvas.width = 0;
      item.canvas.height = 0;
      item.src.tileCache.delete(item.key);
      item.src.totalCacheBytes = Math.max(0, item.src.totalCacheBytes - item.bytes);
      total -= item.bytes;
    }
  }

  release(sourceId: string): void {
    const entry = this.sources.get(sourceId);
    if (!entry) return;
    if (entry.objectUrl && typeof URL !== 'undefined') URL.revokeObjectURL(entry.objectUrl);
    for (const item of entry.tileCache.values()) {
      item.canvas.width = 0;
      item.canvas.height = 0;
    }
    entry.tileCache.clear();
    entry.inflight.clear();
    entry.totalCacheBytes = 0;
    this.sources.delete(sourceId);
  }

  clearTileCaches(): number {
    let freed = 0;
    for (const src of this.sources.values()) {
      freed += src.totalCacheBytes;
      for (const item of src.tileCache.values()) {
        item.canvas.width = 0;
        item.canvas.height = 0;
      }
      src.tileCache.clear();
      src.totalCacheBytes = 0;
    }
    return freed;
  }

  getStats(): { sourceCount: number; cachedTiles: number; cachedBytes: number; budgetBytes: number } {
    let cachedTiles = 0;
    let cachedBytes = 0;
    for (const src of this.sources.values()) {
      cachedTiles += src.tileCache.size;
      cachedBytes += src.totalCacheBytes;
    }
    return { sourceCount: this.sources.size, cachedTiles, cachedBytes, budgetBytes: this.maxBytes };
  }
}

export const tiledSourceRegistry = new TiledImageSourceRegistry();
