import { initializeCanvas, readPsd, writePsd, Layer as PsdLayer } from 'ag-psd';
import { jsPDF } from 'jspdf';
import { DocumentState, Layer, PixelBuffer } from './types';
import {
  compositeLayersHeadless,
  createPixelBuffer,
  defaultTransform,
  getLayerBounds,
  renderDocumentRegionToCanvas,
  renderDocumentToCanvas,
} from './compositor';
import {
  decodeBigTiffWithLayersFromBlob,
  encodeBigTiff,
  exportTiledProjectToBlob,
  isBigTiffBytes,
} from './largeFileSystem';
import { hasActiveLayerStyles } from './layerStyles';
import { backgroundTaskManager } from './taskManager';
import { clearAllMemoryPools } from './memoryPool';
import { clampDpi } from './units';
import { buildVectorPathSvgD } from './bezierEngine';
import { BROWSER_SINGLE_CANVAS_MAX_DIM, BROWSER_SINGLE_CANVAS_MAX_PIXELS, detectBrowserCanvasLimits } from './largeFormatEngine';
import {
  CompositeComparisonMetrics,
  FileInspectionSummary,
  PsdCompatibilityReport,
  UnsupportedFeatureEntry,
  buildPsdVectorFillForLayer,
  buildPsdVectorMaskForShape,
  comparePixelBuffers,
  detectInstalledFonts,
  detectUnicodeScripts,
  extractIccProfileSummary,
  hexToPsdColor,
  mapAdjustmentParamsToPsd,
  mapAnchorsToPsdVectorMask,
  mapLayerStylesToPsdEffects,
  mapNativeBlendModeToPsd,
  mapNativeColorModeToPsd,
  mapPsdAdjustmentToParams,
  mapPsdBlendModeToNative,
  mapPsdColorMode,
  mapPsdEffectsToLayerStyles,
  mapPsdVectorMaskToAnchors,
  mapTextStyleFromPsd,
  psdColorToHex,
  summarizeDocumentLayers,
} from './psdCompatibility';

export interface PsdImportOptions {
  preserveUnsupportedData?: boolean;
  autoCompareComposite?: boolean;
  warnOnMissingFonts?: boolean;
  iccProfilePolicy?: 'preserve' | 'convert-to-working' | 'ask';
  workingColorProfile?: string;
}

export interface PsdExportOptions {
  embedXmp?: boolean;
  exportNativeLayers?: boolean;
  compression?: 'rle' | 'zip';
  generateThumbnail?: boolean;
}

export interface PsdImportReport {
  document: DocumentState;
  warnings: string[];
  compatibility?: PsdCompatibilityReport;
}

// Encode PixelBuffer to 32-bit uncompressed BMP binary
export function encodeBMP(buf: PixelBuffer): Uint8Array {
  const { width, height, data } = buf;
  const rowSize = width * 4;
  const pixelArraySize = rowSize * height;
  const fileSize = 54 + pixelArraySize;
  const out = new Uint8Array(fileSize);
  const view = new DataView(out.buffer);

  // BITMAPFILEHEADER
  out[0] = 0x42; // 'B'
  out[1] = 0x4d; // 'M'
  view.setUint32(2, fileSize, true);
  view.setUint32(10, 54, true);

  // BITMAPINFOHEADER
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true); // positive = bottom-up
  view.setUint16(26, 1, true);
  view.setUint16(28, 32, true); // BGRA
  view.setUint32(30, 0, true); // BI_RGB
  view.setUint32(34, pixelArraySize, true);

  for (let y = 0; y < height; y++) {
    const srcY = height - 1 - y;
    for (let x = 0; x < width; x++) {
      const s = (srcY * width + x) * 4;
      const d = 54 + (y * width + x) * 4;
      out[d] = data[s + 2];     // B
      out[d + 1] = data[s + 1]; // G
      out[d + 2] = data[s];     // R
      out[d + 3] = data[s + 3]; // A
    }
  }
  return out;
}

// Decode 24-bit or 32-bit uncompressed BMP binary
export function decodeBMP(bytes: Uint8Array): PixelBuffer {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] !== 0x42 || bytes[1] !== 0x4d) {
    throw new Error('Invalid BMP signature');
  }
  const dataOffset = view.getUint32(10, true);
  const width = Math.abs(view.getInt32(18, true));
  const rawHeight = view.getInt32(22, true);
  const height = Math.abs(rawHeight);
  const topDown = rawHeight < 0;
  const bpp = view.getUint16(28, true);
  if (bpp !== 24 && bpp !== 32) {
    throw new Error(`Unsupported BMP bit depth: ${bpp}bpp (supports 24/32-bit)`);
  }

  const out = new Uint8ClampedArray(width * height * 4);
  const bytesPerPixel = bpp / 8;
  const rowStride = Math.ceil((width * bytesPerPixel) / 4) * 4;

  for (let y = 0; y < height; y++) {
    const dstY = topDown ? y : height - 1 - y;
    const rowStart = dataOffset + y * rowStride;
    for (let x = 0; x < width; x++) {
      const s = rowStart + x * bytesPerPixel;
      const d = (dstY * width + x) * 4;
      out[d] = bytes[s + 2];
      out[d + 1] = bytes[s + 1];
      out[d + 2] = bytes[s];
      out[d + 3] = bpp === 32 ? bytes[s + 3] : 255;
    }
  }
  return { width, height, data: out };
}

const LAYERED_MAGIC = 'PSD_D_LAYER_V1\0';

function encodeUtf8Bytes(text: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text);
  return new Uint8Array(Buffer.from(text, 'utf8'));
}

function decodeUtf8Bytes(bytes: Uint8Array): string {
  if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(bytes);
  return Buffer.from(bytes).toString('utf8');
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof btoa !== 'function') return Buffer.from(bytes).toString('base64');
  const parts: string[] = [];
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const sub = bytes.subarray(i, Math.min(bytes.length, i + chunk));
    parts.push(String.fromCharCode.apply(null, sub as unknown as number[]));
  }
  return btoa(parts.join(''));
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof atob !== 'function') return new Uint8Array(Buffer.from(b64, 'base64'));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function packBitsEncode(src: ArrayLike<number>): Uint8Array {
  const out: number[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    // Detect run of >= 3 identical bytes
    let runLen = 1;
    while (i + runLen < n && runLen < 128 && src[i + runLen] === src[i]) {
      runLen++;
    }
    if (runLen >= 3) {
      out.push((257 - runLen) & 0xff, src[i]);
      i += runLen;
      continue;
    }
    // Collect literal sequence up to 128 bytes until a run of >= 3 starts
    const litStart = i;
    while (i < n && i - litStart < 128) {
      if (i + 2 < n && src[i] === src[i + 1] && src[i] === src[i + 2]) break;
      i++;
    }
    const litLen = i - litStart;
    if (litLen > 0) {
      out.push(litLen - 1);
      for (let k = litStart; k < litStart + litLen; k++) out.push(src[k]);
    }
  }
  return new Uint8Array(out);
}

function packBitsDecode(bytes: Uint8Array, offset: number, byteLength: number, maxOut?: number): Uint8Array {
  const out: number[] = [];
  const end = Math.min(bytes.length, offset + byteLength);
  let i = offset;
  while (i < end) {
    if (maxOut !== undefined && out.length >= maxOut) break;
    const raw = bytes[i++];
    const n = raw > 127 ? raw - 256 : raw;
    if (n >= 0) {
      const count = n + 1;
      for (let k = 0; k < count && i < end; k++) {
        out.push(bytes[i++]);
      }
    } else if (n >= -127) {
      if (i >= end) break;
      const val = bytes[i++];
      const count = 1 - n;
      for (let k = 0; k < count; k++) {
        out.push(val);
      }
    }
    // n === -128 -> NOP per TIFF spec
  }
  return new Uint8Array(out);
}

// Encode uncompressed or PackBits RGBA TIFF (Little-Endian) with DPI resolution tags, optional ICC profile (Tag 34675), & optional unmerged Tag 37724
export function encodeTIFF(
  buf: PixelBuffer,
  embeddedLayersJson?: string,
  options: { dpi?: number; compression?: 'none' | 'packbits'; iccProfileBytes?: Uint8Array } = {}
): Uint8Array {
  const { width, height, data } = buf;
  const safeDpi = Math.max(1, Math.round(clampDpi(options.dpi ?? 72)));
  const usePackBits = options.compression === 'packbits';
  const stripPayload = usePackBits ? packBitsEncode(data) : data;
  const iccPayload = options.iccProfileBytes && options.iccProfileBytes.length > 0 ? options.iccProfileBytes : null;
  const tagPayload = embeddedLayersJson ? encodeUtf8Bytes(LAYERED_MAGIC + embeddedLayersJson) : null;
  const ifdOffset = 8 + stripPayload.length;
  const numTags = 13 + (iccPayload ? 1 : 0) + (tagPayload ? 1 : 0);
  const ifdSize = 2 + numTags * 12 + 4;
  const extraOffset = ifdOffset + ifdSize;
  const extraSize = 24; // 8 bytes BitsPerSample [8,8,8,8] + 8 bytes XResolution + 8 bytes YResolution
  const iccOffset = extraOffset + extraSize;
  const payloadOffset = iccOffset + (iccPayload ? iccPayload.length : 0);
  const totalSize = payloadOffset + (tagPayload ? tagPayload.length : 0);
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  // Header: 'II', 42, IFD offset
  out[0] = 0x49;
  out[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, ifdOffset, true);

  // Strip pixel payload
  out.set(stripPayload, 8);

  // BitsPerSample [8,8,8,8]
  view.setUint16(extraOffset, 8, true);
  view.setUint16(extraOffset + 2, 8, true);
  view.setUint16(extraOffset + 4, 8, true);
  view.setUint16(extraOffset + 6, 8, true);
  // XResolution Rational (safeDpi / 1)
  view.setUint32(extraOffset + 8, safeDpi, true);
  view.setUint32(extraOffset + 12, 1, true);
  // YResolution Rational (safeDpi / 1)
  view.setUint32(extraOffset + 16, safeDpi, true);
  view.setUint32(extraOffset + 20, 1, true);

  if (iccPayload) {
    out.set(iccPayload, iccOffset);
  }
  if (tagPayload) {
    out.set(tagPayload, payloadOffset);
  }

  let pos = ifdOffset;
  view.setUint16(pos, numTags, true);
  pos += 2;

  const writeTag = (tag: number, type: number, count: number, val: number) => {
    view.setUint16(pos, tag, true);
    view.setUint16(pos + 2, type, true);
    view.setUint32(pos + 4, count, true);
    view.setUint32(pos + 8, val, true);
    pos += 12;
  };

  writeTag(256, 4, 1, width); // ImageWidth
  writeTag(257, 4, 1, height); // ImageLength
  writeTag(258, 3, 4, extraOffset); // BitsPerSample
  writeTag(259, 3, 1, usePackBits ? 32773 : 1); // Compression = PackBits | None
  writeTag(262, 3, 1, 2); // Photometric = RGB
  writeTag(273, 4, 1, 8); // StripOffsets
  writeTag(277, 3, 1, 4); // SamplesPerPixel
  writeTag(278, 4, 1, height); // RowsPerStrip
  writeTag(279, 4, 1, stripPayload.length); // StripByteCounts
  writeTag(282, 5, 1, extraOffset + 8); // XResolution
  writeTag(283, 5, 1, extraOffset + 16); // YResolution
  writeTag(296, 3, 1, 2); // ResolutionUnit = inches
  writeTag(338, 3, 1, 2); // ExtraSamples = Unassociated alpha
  if (iccPayload) {
    // Standard ICC Profile Tag (34675 / 0x8773), type UNDEFINED (7)
    writeTag(34675, 7, iccPayload.length, iccOffset);
  }
  if (tagPayload) {
    // Standard Adobe Photoshop ImageSourceData tag (37724 / 0x935C) storing unmerged layer data
    writeTag(37724, 1, tagPayload.length, payloadOffset);
  }
  view.setUint32(pos, 0, true); // Next IFD = 0

  return out;
}

export interface TiffMetadata {
  width: number;
  height: number;
  dpi: number;
  colorMode: 'RGB' | 'CMYK' | 'Grayscale';
  bitDepth: 8 | 16 | 32;
  compression: number;
  hasAlpha: boolean;
  pageCount: number;
  iccProfileBytes?: Uint8Array;
  iccProfileName?: string;
}

function decodeTiffIfdPage(
  bytes: Uint8Array,
  view: DataView,
  le: boolean,
  ifdOffset: number
): { buffer: PixelBuffer; meta: Omit<TiffMetadata, 'pageCount'>; nextIfdOffset: number } {
  const count = view.getUint16(ifdOffset, le);
  let width = 0;
  let height = 0;
  let compression = 1;
  let samplesPerPixel = 3;
  let bitsPerSample = 8;
  let photometric = 2; // 0=WhiteIsZero, 1=BlackIsZero, 2=RGB, 5=CMYK
  let sampleFormat = 1; // 1=uint, 2=int, 3=float
  let resolutionUnit = 2; // 2=inches, 3=cm
  let xRes = 72;
  let iccProfileBytes: Uint8Array | undefined;
  let stripOffsets: number[] = [];
  let stripCounts: number[] = [];

  for (let i = 0; i < count; i++) {
    const entry = ifdOffset + 2 + i * 12;
    if (entry + 12 > bytes.length) break;
    const tag = view.getUint16(entry, le);
    const type = view.getUint16(entry + 2, le);
    const cnt = view.getUint32(entry + 4, le);
    const valOffset = entry + 8;
    const readVal = (idx = 0) => {
      if (type === 3) {
        return cnt <= 2
          ? view.getUint16(valOffset + idx * 2, le)
          : view.getUint16(view.getUint32(valOffset, le) + idx * 2, le);
      }
      return cnt === 1 ? view.getUint32(valOffset, le) : view.getUint32(view.getUint32(valOffset, le) + idx * 4, le);
    };
    const readRational = () => {
      const off = view.getUint32(valOffset, le);
      if (off + 8 > bytes.length) return 72;
      const num = view.getUint32(off, le);
      const den = view.getUint32(off + 4, le);
      return den > 0 ? num / den : 72;
    };

    if (tag === 256) width = readVal();
    else if (tag === 257) height = readVal();
    else if (tag === 258) bitsPerSample = readVal(0) || 8;
    else if (tag === 259) compression = readVal();
    else if (tag === 262) photometric = readVal();
    else if (tag === 277) samplesPerPixel = readVal();
    else if (tag === 282 && type === 5) xRes = readRational();
    else if (tag === 296) resolutionUnit = readVal();
    else if (tag === 339) sampleFormat = readVal(0) || 1;
    else if (tag === 34675 && cnt > 0) {
      const off = cnt <= 4 ? valOffset : view.getUint32(valOffset, le);
      if (off + cnt <= bytes.length) {
        iccProfileBytes = bytes.slice(off, off + cnt);
      }
    } else if (tag === 273) {
      stripOffsets = Array.from({ length: cnt }, (_, k) => readVal(k));
    } else if (tag === 279) {
      stripCounts = Array.from({ length: cnt }, (_, k) => readVal(k));
    }
  }

  const nextIfdPtr = ifdOffset + 2 + count * 12;
  const nextIfdOffset = nextIfdPtr + 4 <= bytes.length ? view.getUint32(nextIfdPtr, le) : 0;

  if (compression !== 1 && compression !== 32773) {
    throw new Error(`Compressed TIFF (compression=${compression}) is unsupported; use Uncompressed or PackBits TIFF.`);
  }
  if (!width || !height || stripOffsets.length === 0) {
    throw new Error('Malformed TIFF dimensions or strip offsets');
  }

  const dpi = clampDpi(resolutionUnit === 3 ? xRes * 2.54 : xRes || 72);
  const colorMode: 'RGB' | 'CMYK' | 'Grayscale' =
    photometric === 5 ? 'CMYK' : photometric === 0 || photometric === 1 ? 'Grayscale' : 'RGB';
  const bitDepth: 8 | 16 | 32 = bitsPerSample >= 32 ? 32 : bitsPerSample >= 16 ? 16 : 8;
  const hasAlpha =
    colorMode === 'CMYK' ? samplesPerPixel >= 5 : colorMode === 'Grayscale' ? samplesPerPixel >= 2 : samplesPerPixel >= 4;
  const iccSummary = extractIccProfileSummary(iccProfileBytes);

  const out = new Uint8ClampedArray(width * height * 4);
  const bytesPerChannel = bitsPerSample >= 32 ? 4 : bitsPerSample >= 16 ? 2 : 1;
  const pixelStride = samplesPerPixel * bytesPerChannel;
  let dstIdx = 0;

  for (let s = 0; s < stripOffsets.length; s++) {
    const off = stripOffsets[s];
    const len = stripCounts[s] ?? (bytes.length - off);
    const stripBytes =
      compression === 32773
        ? packBitsDecode(bytes, off, len, width * height * pixelStride)
        : bytes.subarray(off, Math.min(bytes.length, off + len));
    const stripDv = new DataView(stripBytes.buffer, stripBytes.byteOffset, stripBytes.byteLength);

    const readChan = (base: number, ch: number): number => {
      const idx = base + ch * bytesPerChannel;
      if (idx + bytesPerChannel > stripBytes.length) return 255;
      if (bytesPerChannel === 4) {
        if (sampleFormat === 3) {
          const fv = stripDv.getFloat32(idx, le);
          return Number.isFinite(fv) ? Math.max(0, Math.min(255, Math.round(fv * 255))) : 0;
        }
        return stripDv.getUint32(idx, le) >>> 24;
      }
      if (bytesPerChannel === 2) {
        return le ? stripBytes[idx + 1] : stripBytes[idx];
      }
      return stripBytes[idx];
    };

    for (let p = 0; p + pixelStride <= stripBytes.length && dstIdx < out.length; p += pixelStride) {
      if (colorMode === 'CMYK' && samplesPerPixel >= 4) {
        const c = readChan(p, 0) / 255;
        const m = readChan(p, 1) / 255;
        const y = readChan(p, 2) / 255;
        const k = readChan(p, 3) / 255;
        out[dstIdx] = Math.round(255 * (1 - c) * (1 - k));
        out[dstIdx + 1] = Math.round(255 * (1 - m) * (1 - k));
        out[dstIdx + 2] = Math.round(255 * (1 - y) * (1 - k));
        out[dstIdx + 3] = samplesPerPixel >= 5 ? readChan(p, 4) : 255;
      } else if (colorMode === 'Grayscale') {
        const rawG = readChan(p, 0);
        const g = photometric === 0 ? 255 - rawG : rawG;
        out[dstIdx] = g;
        out[dstIdx + 1] = g;
        out[dstIdx + 2] = g;
        out[dstIdx + 3] = samplesPerPixel >= 2 ? readChan(p, 1) : 255;
      } else {
        out[dstIdx] = readChan(p, 0);
        out[dstIdx + 1] = samplesPerPixel >= 2 ? readChan(p, 1) : readChan(p, 0);
        out[dstIdx + 2] = samplesPerPixel >= 3 ? readChan(p, 2) : readChan(p, 0);
        out[dstIdx + 3] = samplesPerPixel >= 4 ? readChan(p, 3) : 255;
      }
      dstIdx += 4;
    }
  }

  return {
    buffer: { width, height, data: out },
    meta: {
      width,
      height,
      dpi,
      colorMode,
      bitDepth,
      compression,
      hasAlpha,
      iccProfileBytes,
      iccProfileName: iccSummary.present ? iccSummary.description : undefined,
    },
    nextIfdOffset,
  };
}

// Decode Grayscale/RGB/RGBA/CMYK 8-bit, 16-bit & 32-bit float TIFF (Uncompressed or PackBits, Little-Endian or Big-Endian)
export function decodeTIFF(bytes: Uint8Array): PixelBuffer {
  const le = bytes[0] === 0x49 && bytes[1] === 0x49;
  const be = bytes[0] === 0x4d && bytes[1] === 0x4d;
  if (!le && !be) throw new Error('Invalid TIFF header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(2, le) !== 42) throw new Error('Invalid TIFF magic number');
  const ifdOffset = view.getUint32(4, le);
  return decodeTiffIfdPage(bytes, view, le, ifdOffset).buffer;
}

/** Decode all pages of a single-page or multi-page TIFF along with color mode, bit depth, DPI & ICC profile metadata. */
export function decodeTIFFAllPages(bytes: Uint8Array, maxPages = 64): { pages: PixelBuffer[]; meta: TiffMetadata } {
  const le = bytes[0] === 0x49 && bytes[1] === 0x49;
  const be = bytes[0] === 0x4d && bytes[1] === 0x4d;
  if (!le && !be) throw new Error('Invalid TIFF header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(2, le) !== 42) throw new Error('Invalid TIFF magic number');

  const pages: PixelBuffer[] = [];
  const visited = new Set<number>();
  let ifdOffset = view.getUint32(4, le);
  let firstMeta: Omit<TiffMetadata, 'pageCount'> | null = null;

  while (ifdOffset > 0 && ifdOffset + 2 <= bytes.length && !visited.has(ifdOffset) && pages.length < maxPages) {
    visited.add(ifdOffset);
    const decoded = decodeTiffIfdPage(bytes, view, le, ifdOffset);
    pages.push(decoded.buffer);
    if (!firstMeta) firstMeta = decoded.meta;
    ifdOffset = decoded.nextIfdOffset;
  }

  if (!firstMeta || pages.length === 0) {
    throw new Error('TIFF contains no readable image pages');
  }

  return {
    pages,
    meta: { ...firstMeta, pageCount: pages.length },
  };
}

/**
 * Decode a TIFF file preserving all unmerged PHOTOSHOP D layers if Tag 37724
 * contains embedded layer metadata; otherwise decode all pages (never silently flattening
 * multi-page TIFFs) along with DPI, color mode, bit depth, and ICC metadata.
 */
export function decodeTIFFWithLayers(
  bytes: Uint8Array,
  fileName = 'image.tiff'
): { document: DocumentState | null; pixels: PixelBuffer | null; pages?: PixelBuffer[]; meta?: TiffMetadata; warnings?: string[] } {
  const le = bytes[0] === 0x49 && bytes[1] === 0x49;
  const be = bytes[0] === 0x4d && bytes[1] === 0x4d;
  if (le || be) {
    try {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (view.getUint16(2, le) === 42) {
        const ifdOffset = view.getUint32(4, le);
        const count = view.getUint16(ifdOffset, le);
        for (let i = 0; i < count; i++) {
          const entry = ifdOffset + 2 + i * 12;
          const tag = view.getUint16(entry, le);
          if (tag === 37724) {
            const cnt = view.getUint32(entry + 4, le);
            const dataOff = view.getUint32(entry + 8, le);
            if (cnt > LAYERED_MAGIC.length && dataOff + cnt <= bytes.length) {
              const raw = decodeUtf8Bytes(bytes.subarray(dataOff, dataOff + cnt));
              if (raw.startsWith(LAYERED_MAGIC)) {
                const doc = deserializeNativeProject(raw.slice(LAYERED_MAGIC.length));
                const baseName = fileName.replace(/\.(tiff?|btf|psd|pdf|psd_d|psdl)$/i, '') || doc.name;
                return { document: { ...doc, name: baseName, dirty: false }, pixels: null };
              }
            }
          }
        }
      }
    } catch {
      // Fall through to standard TIFF decode
    }
  }
  const { pages, meta } = decodeTIFFAllPages(bytes);
  const warnings: string[] = [];
  if (meta.colorMode === 'CMYK') {
    warnings.push('CMYK TIFF detected; RGB preview conversion active while original CMYK color mode metadata is preserved.');
  }
  if (meta.bitDepth !== 8) {
    warnings.push(`${meta.bitDepth}-bit TIFF detected; bit depth is recorded in metadata while editing buffers use 8-bit preview.`);
  }
  if (pages.length > 1) {
    const now = Date.now();
    const layers: Layer[] = pages.map((pg, idx) => ({
      id: `layer_tiff_p${idx + 1}_${now}`,
      name: `TIFF Page ${idx + 1}`,
      type: 'pixel',
      visible: idx === pages.length - 1,
      locked: false,
      opacity: 100,
      fillOpacity: 100,
      blendMode: 'normal',
      parentId: null,
      clippingMask: false,
      transform: defaultTransform(),
      pixels: pg,
      styles: {},
    }));
    const doc: DocumentState = {
      id: `doc_tiff_${now}_${Math.random().toString(36).slice(2, 6)}`,
      name: fileName.replace(/\.(tiff?|btf)$/i, '') || 'TIFF Document',
      width: meta.width,
      height: meta.height,
      dpi: meta.dpi,
      colorMode: meta.colorMode,
      bitDepth: meta.bitDepth,
      colorProfile:
        meta.iccProfileName ||
        (meta.colorMode === 'CMYK' ? 'U.S. Web Coated (SWOP) v2' : meta.colorMode === 'Grayscale' ? 'Gray Gamma 2.2' : 'sRGB IEC61966-2.1'),
      softProofing: meta.colorMode === 'CMYK',
      iccProfileBytesBase64: meta.iccProfileBytes ? bytesToBase64(meta.iccProfileBytes) : undefined,
      layers,
      activeLayerId: layers[layers.length - 1]?.id ?? null,
      selection: null,
      lastSelection: null,
      savedSelections: [],
      paths: [],
      activePathId: null,
      guides: [],
      slices: [],
      history: [],
      historyIndex: 0,
      dirty: false,
      zoom: 1,
      panX: 0,
      panY: 0,
      rotation: 0,
      createdAt: now,
      updatedAt: now,
      psdCompatibility: {
        sourceFormat: 'tiff',
        importedAt: now,
        warnings,
        unsupportedFeatures: [],
      },
    };
    warnings.push(`Multi-page TIFF (${pages.length} pages) imported as ${pages.length} separate layers without flattening.`);
    return { document: doc, pixels: pages[0], pages, meta, warnings };
  }
  return { document: null, pixels: pages[0], pages, meta, warnings };
}

export async function decodeTiffOrBigTiffFromBlob(
  blob: Blob,
  fileName = 'image.tiff'
): Promise<{
  document: DocumentState | null;
  pixels: PixelBuffer | null;
  pages?: PixelBuffer[];
  meta?: TiffMetadata;
  isBigTiff: boolean;
  warnings: string[];
}> {
  const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
  if (isBigTiffBytes(head)) {
    const res = await decodeBigTiffWithLayersFromBlob(blob, fileName);
    return { document: res.document, pixels: res.pixels, isBigTiff: true, warnings: res.warnings };
  }
  const allBytes = new Uint8Array(await blob.arrayBuffer());
  const decoded = decodeTIFFWithLayers(allBytes, fileName);
  return {
    document: decoded.document,
    pixels: decoded.pixels,
    pages: decoded.pages,
    meta: decoded.meta,
    isBigTiff: false,
    warnings: decoded.warnings || [],
  };
}

// Serialize native PHOTOSHOP D (.psd_d) project JSON with base64 pixel/mask buffers
interface SerializedBuffer {
  width: number;
  height: number;
  dataBase64: string;
}

function bufferToBase64(buf: PixelBuffer): SerializedBuffer {
  const bytes = buf.data;
  if (typeof btoa !== 'function') {
    return { width: buf.width, height: buf.height, dataBase64: Buffer.from(bytes).toString('base64') };
  }
  const parts: string[] = [];
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const sub = bytes.subarray(i, Math.min(bytes.length, i + chunk));
    parts.push(String.fromCharCode.apply(null, sub as unknown as number[]));
  }
  return { width: buf.width, height: buf.height, dataBase64: btoa(parts.join('')) };
}

function base64ToBuffer(ser: SerializedBuffer): PixelBuffer {
  let bytes: Uint8ClampedArray;
  if (typeof atob === 'function') {
    const bin = atob(ser.dataBase64);
    bytes = new Uint8ClampedArray(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } else {
    bytes = new Uint8ClampedArray(Buffer.from(ser.dataBase64, 'base64'));
  }
  return { width: ser.width, height: ser.height, data: bytes };
}

export function serializeDocumentInternal(doc: DocumentState, includeHistory: boolean): string {
  const serializeLayer = (l: Layer) => ({
    ...l,
    pixels: l.pixels ? bufferToBase64(l.pixels) : undefined,
    mask: l.mask ? bufferToBase64(l.mask) : undefined,
    smartSource: l.smartSource
      ? {
          ...l.smartSource,
          pixels: bufferToBase64(l.smartSource.pixels),
        }
      : undefined,
  });

  const buildPayload = (hasHistory: boolean) => ({
    format: 'PHOTOSHOP_D_PROJECT',
    version: 1,
    document: {
      ...doc,
      layers: doc.layers.map(serializeLayer),
      selection: doc.selection
        ? {
            width: doc.selection.width,
            height: doc.selection.height,
            logicalWidth: doc.selection.logicalWidth,
            logicalHeight: doc.selection.logicalHeight,
            maskScale: doc.selection.maskScale,
            bounds: doc.selection.bounds,
            dataBase64: bufferToBase64({
              width: doc.selection.width,
              height: doc.selection.height,
              data: doc.selection.data,
            }).dataBase64,
          }
        : null,
      lastSelection: null,
      savedSelections: doc.savedSelections.map((s) => ({
        id: s.id,
        name: s.name,
        width: s.mask.width,
        height: s.mask.height,
        logicalWidth: s.mask.logicalWidth,
        logicalHeight: s.mask.logicalHeight,
        maskScale: s.mask.maskScale,
        bounds: s.mask.bounds,
        dataBase64: bufferToBase64({
          width: s.mask.width,
          height: s.mask.height,
          data: s.mask.data,
        }).dataBase64,
      })),
      history: hasHistory
        ? doc.history.slice(-2).map((h) => ({
            ...h,
            layers: h.layers.map(serializeLayer),
          }))
        : [],
    },
  });

  try {
    return JSON.stringify(buildPayload(includeHistory));
  } catch (err) {
    if (includeHistory) {
      try {
        return JSON.stringify(buildPayload(false));
      } catch (innerErr) {
        throw new Error('Document is too large to serialize into JSON project format.');
      }
    }
    throw err;
  }
}

export function serializeNativeProject(doc: DocumentState): string {
  return serializeDocumentInternal(doc, true);
}

// Fast non-blocking autosave payload (saves current layered state without redundant 46MB history snapshots)
export function serializeAutosaveProject(doc: DocumentState): string {
  return serializeDocumentInternal(doc, false);
}

export function deserializeNativeProject(jsonText: string): DocumentState {
  const parsed = JSON.parse(jsonText);
  if (parsed?.format !== 'PHOTOSHOP_D_PROJECT' || !parsed.document) {
    throw new Error('Invalid PHOTOSHOP D (.psd_d) project file.');
  }

  type SerializedLayer = Omit<Layer, 'pixels' | 'mask' | 'smartSource'> & {
    pixels?: SerializedBuffer;
    mask?: SerializedBuffer;
    smartSource?: {
      originalName: string;
      pixels: SerializedBuffer;
      linked?: boolean;
      linkedFileName?: string;
      lastSyncedAt?: number;
      sourceMime?: string;
    };
  };

  const d = parsed.document;
  const deserializeLayer = (l: SerializedLayer): Layer => ({
    ...l,
    pixels: l.pixels ? base64ToBuffer(l.pixels) : undefined,
    mask: l.mask ? base64ToBuffer(l.mask) : undefined,
    smartSource: l.smartSource
      ? {
          ...l.smartSource,
          pixels: base64ToBuffer(l.smartSource.pixels),
        }
      : undefined,
  });

  return {
    ...d,
    layers: (d.layers || []).map(deserializeLayer),
    selection: d.selection
      ? {
          width: d.selection.width,
          height: d.selection.height,
          logicalWidth: d.selection.logicalWidth,
          logicalHeight: d.selection.logicalHeight,
          maskScale: d.selection.maskScale,
          bounds: d.selection.bounds,
          data: base64ToBuffer({ width: d.selection.width, height: d.selection.height, dataBase64: d.selection.dataBase64 }).data,
        }
      : null,
    lastSelection: null,
    savedSelections: (d.savedSelections || []).map((s: { id: string; name: string; width: number; height: number; logicalWidth?: number; logicalHeight?: number; maskScale?: number; bounds: null; dataBase64: string }) => ({
      id: s.id,
      name: s.name,
      mask: {
        width: s.width,
        height: s.height,
        logicalWidth: s.logicalWidth,
        logicalHeight: s.logicalHeight,
        maskScale: s.maskScale,
        bounds: s.bounds,
        data: base64ToBuffer({ width: s.width, height: s.height, dataBase64: s.dataBase64 }).data,
      },
    })),
    history: (d.history || []).map((h: { id: string; label: string; timestamp: number; layers: SerializedLayer[]; activeLayerId: string | null; canvasWidth: number; canvasHeight: number }) => ({
      ...h,
      layers: (h.layers || []).map(deserializeLayer),
    })),
    dirty: false,
  };
}

const PSD_XMP_START = '<psdD:ProjectData>';
const PSD_XMP_END = '</psdD:ProjectData>';
const PDF_LAYER_BEGIN = '%PSD_D_LAYER_V1_BEGIN\n%';
const PDF_LAYER_END = '\n%PSD_D_LAYER_V1_END';

function wrapPsdXmpPayload(json: string): string {
  const b64 = bytesToBase64(encodeUtf8Bytes(json));
  return `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:psdD="https://photoshopd.app/ns/1.0/">${PSD_XMP_START}${b64}${PSD_XMP_END}</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
}

function extractPsdEmbeddedDocument(xmp: string | undefined, fileName: string): DocumentState | null {
  if (!xmp) return null;
  const s = xmp.indexOf(PSD_XMP_START);
  if (s < 0) return null;
  const e = xmp.indexOf(PSD_XMP_END, s + PSD_XMP_START.length);
  if (e < 0) return null;
  try {
    const b64 = xmp.slice(s + PSD_XMP_START.length, e).trim();
    const json = decodeUtf8Bytes(base64ToBytes(b64));
    const doc = deserializeNativeProject(json);
    const baseName = fileName.replace(/\.(psd|pdd|psd_d|tiff?|pdf)$/i, '') || doc.name;
    return { ...doc, name: baseName, dirty: false };
  } catch {
    return null;
  }
}

export function embedLayersIntoPdfBytes(pdfBytes: Uint8Array, embeddedLayersJson: string): Uint8Array {
  const b64 = bytesToBase64(encodeUtf8Bytes(embeddedLayersJson));
  const block = encodeUtf8Bytes(`\n${PDF_LAYER_BEGIN}${b64}${PDF_LAYER_END}\n`);
  // Insert right before trailing %%EOF so PDF stays valid in every external viewer
  const tailScan = Math.max(0, pdfBytes.length - 64);
  const tailStr = decodeUtf8Bytes(pdfBytes.subarray(tailScan));
  const eofRel = tailStr.lastIndexOf('%%EOF');
  if (eofRel >= 0) {
    const insertAt = tailScan + eofRel;
    const out = new Uint8Array(pdfBytes.length + block.length);
    out.set(pdfBytes.subarray(0, insertAt), 0);
    out.set(block, insertAt);
    out.set(pdfBytes.subarray(insertAt), insertAt + block.length);
    return out;
  }
  const out = new Uint8Array(pdfBytes.length + block.length);
  out.set(pdfBytes, 0);
  out.set(block, pdfBytes.length);
  return out;
}

export function extractLayeredPdfDocument(bytes: Uint8Array, fileName = 'document.pdf'): DocumentState | null {
  const markerStart = encodeUtf8Bytes(PDF_LAYER_BEGIN);
  const markerEnd = encodeUtf8Bytes(PDF_LAYER_END);

  const findSeq = (hay: Uint8Array, needle: Uint8Array, from = 0): number => {
    const limit = hay.length - needle.length;
    outer: for (let i = from; i <= limit; i++) {
      if (hay[i] !== needle[0]) continue;
      for (let j = 1; j < needle.length; j++) {
        if (hay[i + j] !== needle[j]) continue outer;
      }
      return i;
    }
    return -1;
  };

  // Search from end in case the PDF is large
  const searchFrom = Math.max(0, bytes.length - 120 * 1024 * 1024);
  const s = findSeq(bytes, markerStart, searchFrom);
  if (s < 0) return null;
  const payloadStart = s + markerStart.length;
  const e = findSeq(bytes, markerEnd, payloadStart);
  if (e < 0) return null;

  try {
    const b64 = decodeUtf8Bytes(bytes.subarray(payloadStart, e)).replace(/\s+/g, '');
    const json = decodeUtf8Bytes(base64ToBytes(b64));
    const doc = deserializeNativeProject(json);
    const baseName = fileName.replace(/\.(pdf|psd|psd_d|tiff?)$/i, '') || doc.name;
    return { ...doc, name: baseName, dirty: false };
  } catch {
    return null;
  }
}

export interface PdfInspectionReport {
  hasEditablePhotoshopDLayers: boolean;
  pageCount: number;
  widthPt: number;
  heightPt: number;
  orientation: 'landscape' | 'portrait';
  hasEmbeddedImages: boolean;
  hasFonts: boolean;
  hasVectorOps: boolean;
  hasIccProfile: boolean;
  fontNames: string[];
  warnings: string[];
}

/** Inspect PDF structure honestly before importing (never falsely claiming flattened PDFs contain Photoshop layers). */
export function inspectPdfBytes(bytes: Uint8Array, _fileName = 'document.pdf'): PdfInspectionReport {
  const sampleLen = Math.min(bytes.length, 512 * 1024);
  const tailLen = Math.min(bytes.length, 64 * 1024);
  const headStr = decodeUtf8Bytes(bytes.subarray(0, sampleLen));
  const tailStr = bytes.length > sampleLen ? decodeUtf8Bytes(bytes.subarray(bytes.length - tailLen)) : '';
  const combined = headStr + '\n' + tailStr;
  const hasEditablePhotoshopDLayers = combined.includes('%PSD_D_LAYER_V1_BEGIN');

  const mb = headStr.match(/\/MediaBox\s*\[\s*([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s*\]/);
  const widthPt = mb ? Math.max(16, Math.round(Math.abs(Number(mb[3]) - Number(mb[1])))) : 612;
  const heightPt = mb ? Math.max(16, Math.round(Math.abs(Number(mb[4]) - Number(mb[2])))) : 792;
  const pageMatches = headStr.match(/\/Type\s*\/Page\b(?!s)/g);
  const countMatch = headStr.match(/\/Count\s+(\d+)/);
  const pageCount = Math.max(1, pageMatches?.length || (countMatch ? Number(countMatch[1]) : 1));
  const hasEmbeddedImages = /\/Subtype\s*\/Image\b/.test(headStr) || bytes.some((b, i) => i + 2 < bytes.length && b === 0xff && bytes[i + 1] === 0xd8 && bytes[i + 2] === 0xff);
  const fontMatches = Array.from(headStr.matchAll(/\/BaseFont\s*\/([^\s/<>\[\]()]+)/g)).map((m) => m[1]);
  const fontNames = Array.from(new Set(fontMatches)).slice(0, 12);
  const hasFonts = fontNames.length > 0 || /\/Type\s*\/Font\b/.test(headStr);
  const hasVectorOps = /\s(re|m|l|c)\s/.test(headStr);
  const hasIccProfile = /\/ICCBased\b/.test(headStr);

  const warnings: string[] = [];
  if (!hasEditablePhotoshopDLayers) {
    warnings.push(
      'External PDF does not contain Photoshop D editable layer streams. Imported artwork is flattened page content rather than Photoshop-style layers.'
    );
  }
  if (pageCount > 1) {
    warnings.push(`PDF reports ${pageCount} pages; page 1 raster preview is extracted when no editable layer stream is embedded.`);
  }
  return {
    hasEditablePhotoshopDLayers,
    pageCount,
    widthPt,
    heightPt,
    orientation: widthPt >= heightPt ? 'landscape' : 'portrait',
    hasEmbeddedImages,
    hasFonts,
    hasVectorOps,
    hasIccProfile,
    fontNames,
    warnings,
  };
}

/**
 * Automatically detect and analyze PSD, PSB, TIFF, BigTIFF, or PDF bytes BEFORE full import
 * so the app can report dimensions, color mode, bit depth, ICC profile, layer counts, and warnings.
 */
export function inspectFileForCompatibility(arrayBuffer: ArrayBuffer, fileName: string): FileInspectionSummary {
  const bytes = new Uint8Array(arrayBuffer);
  const ext = fileName.toLowerCase().split('.').pop() || '';
  const isPsd = bytes.length >= 6 && bytes[0] === 0x38 && bytes[1] === 0x42 && bytes[2] === 0x50 && bytes[3] === 0x53;
  const isPsb = isPsd && ((bytes[4] << 8) | bytes[5]) === 2;
  const isPdf = bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
  const isBigTiff = isBigTiffBytes(bytes.subarray(0, Math.min(16, bytes.length)));
  const isTiff =
    !isBigTiff &&
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 42 && bytes[3] === 0) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 42));

  if (isPsd || ext === 'psd' || ext === 'psb') {
    ensureAgPsdHeadlessImageData();
    try {
      const meta = readPsd(arrayBuffer, {
        skipLayerImageData: true,
        skipCompositeImageData: true,
        skipThumbnail: true,
      });
      const colorInfo = mapPsdColorMode(meta.colorMode);
      const icc = extractIccProfileSummary(meta.imageResources?.iccProfile);
      const resInfo = meta.imageResources?.resolutionInfo;
      const dpi = clampDpi(
        resInfo
          ? resInfo.horizontalResolutionUnit === 'PPCM'
            ? resInfo.horizontalResolution * 2.54
            : resInfo.horizontalResolution
          : 72
      );
      let layerCount = 0;
      let groupCount = 0;
      let textLayerCount = 0;
      let adjustmentLayerCount = 0;
      let smartObjectCount = 0;
      let maskedLayerCount = 0;
      let styledLayerCount = 0;
      const walk = (nodes?: PsdLayer[]) => {
        if (!nodes) return;
        for (const n of nodes) {
          layerCount++;
          if (Array.isArray(n.children)) {
            groupCount++;
            walk(n.children);
          }
          if (n.text) textLayerCount++;
          if (n.adjustment) adjustmentLayerCount++;
          if (n.placedLayer) smartObjectCount++;
          if (n.mask || n.vectorMask) maskedLayerCount++;
          if (n.effects && !n.effects.disabled) styledLayerCount++;
        }
      };
      walk(meta.children);
      const bitDepth: 8 | 16 | 32 = meta.bitsPerChannel === 32 ? 32 : meta.bitsPerChannel === 16 ? 16 : 8;
      return {
        format: isPsb || ext === 'psb' ? 'psb' : 'psd',
        fileName,
        byteLength: bytes.byteLength,
        width: meta.width || 0,
        height: meta.height || 0,
        dpi,
        colorMode: colorInfo.mode,
        bitDepth,
        iccProfileName: icc.present ? icc.description : 'None embedded',
        hasEmbeddedIcc: icc.present,
        layerCount,
        groupCount,
        textLayerCount,
        adjustmentLayerCount,
        smartObjectCount,
        maskedLayerCount,
        styledLayerCount,
        pageCount: 1,
        hasEditableLayers: layerCount > 0,
        hasSeparableObjects: layerCount > 1,
        unsupportedFeatures: [],
        warnings: !colorInfo.exact ? [`Color mode "${colorInfo.label}" maps to ${colorInfo.mode}.`] : [],
      };
    } catch (err) {
      return {
        format: isPsb ? 'psb' : 'psd',
        fileName,
        byteLength: bytes.byteLength,
        width: 0,
        height: 0,
        dpi: 72,
        colorMode: 'RGB',
        bitDepth: 8,
        iccProfileName: 'Unknown',
        hasEmbeddedIcc: false,
        layerCount: 0,
        groupCount: 0,
        textLayerCount: 0,
        adjustmentLayerCount: 0,
        smartObjectCount: 0,
        maskedLayerCount: 0,
        styledLayerCount: 0,
        pageCount: 1,
        hasEditableLayers: false,
        hasSeparableObjects: false,
        unsupportedFeatures: [],
        warnings: [err instanceof Error ? err.message : 'Unable to pre-parse PSD header.'],
      };
    }
  }

  if (isTiff || ext === 'tif' || ext === 'tiff') {
    try {
      const { pages, meta } = decodeTIFFAllPages(bytes, 32);
      return {
        format: 'tiff',
        fileName,
        byteLength: bytes.byteLength,
        width: meta.width,
        height: meta.height,
        dpi: meta.dpi,
        colorMode: meta.colorMode,
        bitDepth: meta.bitDepth,
        iccProfileName: meta.iccProfileName || 'None embedded',
        hasEmbeddedIcc: Boolean(meta.iccProfileBytes),
        layerCount: pages.length,
        groupCount: 0,
        textLayerCount: 0,
        adjustmentLayerCount: 0,
        smartObjectCount: 0,
        maskedLayerCount: 0,
        styledLayerCount: 0,
        pageCount: pages.length,
        hasEditableLayers: pages.length > 1,
        hasSeparableObjects: pages.length > 1,
        unsupportedFeatures: [],
        warnings: pages.length > 1 ? [`Multi-page TIFF (${pages.length} pages) will open as separate layers.`] : [],
      };
    } catch (err) {
      return {
        format: 'tiff',
        fileName,
        byteLength: bytes.byteLength,
        width: 0,
        height: 0,
        dpi: 72,
        colorMode: 'RGB',
        bitDepth: 8,
        iccProfileName: 'Unknown',
        hasEmbeddedIcc: false,
        layerCount: 0,
        groupCount: 0,
        textLayerCount: 0,
        adjustmentLayerCount: 0,
        smartObjectCount: 0,
        maskedLayerCount: 0,
        styledLayerCount: 0,
        pageCount: 1,
        hasEditableLayers: false,
        hasSeparableObjects: false,
        unsupportedFeatures: [],
        warnings: [err instanceof Error ? err.message : 'Unable to pre-parse TIFF header.'],
      };
    }
  }

  if (isPdf || ext === 'pdf') {
    const pdfInfo = inspectPdfBytes(bytes, fileName);
    return {
      format: 'pdf',
      fileName,
      byteLength: bytes.byteLength,
      width: pdfInfo.widthPt,
      height: pdfInfo.heightPt,
      dpi: 72,
      colorMode: 'RGB',
      bitDepth: 8,
      iccProfileName: pdfInfo.hasIccProfile ? 'Embedded ICC' : 'None detected',
      hasEmbeddedIcc: pdfInfo.hasIccProfile,
      layerCount: pdfInfo.hasEditablePhotoshopDLayers ? 1 : pdfInfo.pageCount,
      groupCount: 0,
      textLayerCount: pdfInfo.hasFonts ? pdfInfo.fontNames.length : 0,
      adjustmentLayerCount: 0,
      smartObjectCount: 0,
      maskedLayerCount: 0,
      styledLayerCount: 0,
      pageCount: pdfInfo.pageCount,
      hasEditableLayers: pdfInfo.hasEditablePhotoshopDLayers,
      hasSeparableObjects: pdfInfo.hasVectorOps || pdfInfo.hasFonts,
      unsupportedFeatures: [],
      warnings: pdfInfo.warnings,
    };
  }

  return {
    format: isBigTiff ? 'bigtiff' : ext === 'psd_d' ? 'psd_d' : ext === 'psdl' ? 'psdl' : 'unknown',
    fileName,
    byteLength: bytes.byteLength,
    width: 0,
    height: 0,
    dpi: 72,
    colorMode: 'RGB',
    bitDepth: 8,
    iccProfileName: 'Unknown',
    hasEmbeddedIcc: false,
    layerCount: 0,
    groupCount: 0,
    textLayerCount: 0,
    adjustmentLayerCount: 0,
    smartObjectCount: 0,
    maskedLayerCount: 0,
    styledLayerCount: 0,
    pageCount: 1,
    hasEditableLayers: ext === 'psd_d' || ext === 'psdl',
    hasSeparableObjects: ext === 'psd_d' || ext === 'psdl',
    unsupportedFeatures: [],
    warnings: [],
  };
}

let agPsdHeadlessInitDone = false;
function ensureAgPsdHeadlessImageData() {
  if (agPsdHeadlessInitDone || typeof document !== 'undefined') return;
  agPsdHeadlessInitDone = true;
  const createImageData = (w: number, h: number) =>
    ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) } as unknown as ImageData);
  const createCanvas = (w: number, h: number) => {
    const data = createImageData(w, h);
    return {
      width: w,
      height: h,
      getContext: () => ({
        createImageData,
        getImageData: () => data,
        putImageData: (img: ImageData) => {
          data.data.set(img.data.subarray(0, data.data.length));
        },
        drawImage: () => undefined,
      }),
    } as unknown as HTMLCanvasElement;
  };
  initializeCanvas(createCanvas, createImageData);
}

// Import PSD/PSB using ag-psd; restores lossless PHOTOSHOP D state when XMP metadata is present,
// otherwise maps nested groups, masks, vector masks, adjustments, text, fx styles, smart objects,
// ICC profiles, guides, alpha channels, and DPI without flattening or discarding unsupported metadata.
export function importPsdBuffer(
  arrayBuffer: ArrayBuffer,
  fileName: string,
  options: PsdImportOptions = {}
): PsdImportReport {
  ensureAgPsdHeadlessImageData();
  const preserveUnsupported = options.preserveUnsupportedData !== false;
  const shouldWarnFonts = options.warnOnMissingFonts !== false;
  const shouldCompareComposite = options.autoCompareComposite !== false;
  const iccPolicy = options.iccProfilePolicy ?? 'preserve';

  const headerBytes = new Uint8Array(arrayBuffer, 0, Math.min(8, arrayBuffer.byteLength));
  const isPsbHeader =
    headerBytes.length >= 6 &&
    headerBytes[0] === 0x38 && // '8'
    headerBytes[1] === 0x42 && // 'B'
    headerBytes[2] === 0x50 && // 'P'
    headerBytes[3] === 0x53 && // 'S'
    ((headerBytes[4] << 8) | headerBytes[5]) === 2;
  const sourceFormat: 'psd' | 'psb' =
    isPsbHeader || /\.psb$/i.test(fileName) ? 'psb' : 'psd';

  const buildReport = (
    doc: DocumentState,
    warnings: string[],
    unsupportedFeatures: UnsupportedFeatureEntry[],
    missingFonts: string[],
    installedFonts: string[],
    iccName: string,
    hasEmbeddedIcc: boolean,
    usedLosslessXmp: boolean,
    compositeMetrics?: CompositeComparisonMetrics
  ): PsdCompatibilityReport => {
    const counts = summarizeDocumentLayers(doc);
    return {
      sourceFormat,
      fileName,
      width: doc.width,
      height: doc.height,
      dpi: doc.dpi,
      colorMode: doc.colorMode,
      bitDepth: doc.bitDepth || 8,
      iccProfileName: iccName,
      hasEmbeddedIcc,
      ...counts,
      alphaChannelCount: doc.alphaChannelNames?.length ?? 0,
      guideCount: doc.guides.length,
      missingFonts,
      installedFonts,
      unsupportedFeatures,
      warnings,
      compositeMetrics,
      usedLosslessXmp,
    };
  };

  // Fast header+XMP read first: avoids decoding heavy raster data for native round-trip PSD/PSB files
  try {
    const metaPsd = readPsd(arrayBuffer, {
      skipLayerImageData: true,
      skipCompositeImageData: true,
      skipThumbnail: true,
    });
    const embedded = extractPsdEmbeddedDocument(metaPsd.imageResources?.xmpMetadata, fileName);
    if (embedded) {
      const fontFamilies = embedded.layers
        .filter((l) => l.type === 'text' && l.text?.fontFamily)
        .map((l) => l.text!.fontFamily);
      const fontCheck = shouldWarnFonts
        ? detectInstalledFonts(fontFamilies)
        : { installed: fontFamilies, missing: [], checkedViaBrowser: false };
      const warnings: string[] = [];
      if (fontCheck.missing.length > 0) {
        warnings.push(`Missing fonts preserved without silent replacement: ${fontCheck.missing.join(', ')}.`);
      }
      const compatibility = buildReport(
        embedded,
        warnings,
        embedded.psdCompatibility?.unsupportedFeatures ?? [],
        fontCheck.missing,
        fontCheck.installed,
        embedded.colorProfile,
        Boolean(embedded.iccProfileBytesBase64),
        true
      );
      return { document: embedded, warnings, compatibility };
    }
  } catch {
    // Fall through to full readPsd
  }

  const psd = readPsd(arrayBuffer, { useImageData: true });
  const embedded = extractPsdEmbeddedDocument(psd.imageResources?.xmpMetadata, fileName);
  if (embedded) {
    const compatibility = buildReport(
      embedded,
      [],
      embedded.psdCompatibility?.unsupportedFeatures ?? [],
      embedded.psdCompatibility?.missingFonts ?? [],
      [],
      embedded.colorProfile,
      Boolean(embedded.iccProfileBytesBase64),
      true
    );
    return { document: embedded, warnings: [], compatibility };
  }

  const warnings: string[] = [];
  const unsupportedFeatures: UnsupportedFeatureEntry[] = [];
  const width = psd.width || 800;
  const height = psd.height || 600;
  const resInfo = psd.imageResources?.resolutionInfo;
  const rawDpi = resInfo
    ? resInfo.horizontalResolutionUnit === 'PPCM'
      ? resInfo.horizontalResolution * 2.54
      : resInfo.horizontalResolution
    : 72;
  const dpi = clampDpi(rawDpi || 72);

  const colorModeInfo = mapPsdColorMode(psd.colorMode);
  if (!colorModeInfo.exact) {
    warnings.push(`Source color mode (${colorModeInfo.label}) is not natively editable; mapped to ${colorModeInfo.mode}.`);
    unsupportedFeatures.push({
      layerName: 'Document',
      feature: `Color Mode: ${colorModeInfo.label}`,
      preservation: `Mapped to ${colorModeInfo.mode} workspace`,
    });
  } else if (colorModeInfo.mode === 'CMYK' || colorModeInfo.mode === 'Lab') {
    warnings.push(`Document uses ${colorModeInfo.label} color mode; RGB display conversion is used for preview while preserving original color mode metadata.`);
  }

  const bitDepth: 8 | 16 | 32 = psd.bitsPerChannel === 32 ? 32 : psd.bitsPerChannel === 16 ? 16 : 8;
  if (bitDepth !== 8) {
    warnings.push(`Source bit depth is ${bitDepth}-bit per channel; preserved in document metadata while editing buffers use 8-bit preview.`);
  }

  const iccBytes = psd.imageResources?.iccProfile;
  const iccSummary = extractIccProfileSummary(iccBytes);
  let colorProfile =
    iccSummary.present
      ? iccSummary.description
      : colorModeInfo.mode === 'CMYK'
      ? 'U.S. Web Coated (SWOP) v2'
      : colorModeInfo.mode === 'Grayscale'
      ? 'Gray Gamma 2.2'
      : colorModeInfo.mode === 'Lab'
      ? 'CIELAB D50'
      : 'sRGB IEC61966-2.1';
  let iccProfileBytesBase64: string | undefined;
  if (iccBytes && iccBytes.length > 0 && iccPolicy === 'preserve') {
    iccProfileBytesBase64 = bytesToBase64(iccBytes);
  } else if (iccBytes && iccBytes.length > 0 && iccPolicy === 'convert-to-working' && options.workingColorProfile) {
    warnings.push(`Embedded ICC profile "${iccSummary.description}" noted; workspace profile set to "${options.workingColorProfile}" per Color Settings.`);
    colorProfile = options.workingColorProfile;
  } else if (iccBytes && iccBytes.length > 0 && iccPolicy === 'ask') {
    iccProfileBytesBase64 = bytesToBase64(iccBytes);
    warnings.push(`Embedded ICC profile "${iccSummary.description}" preserved. Review in Image → Mode / Document Settings before converting.`);
  }

  const guides = (psd.imageResources?.gridAndGuidesInformation?.guides || []).map((g, idx) => ({
    id: g.id || `guide_psd_${idx}`,
    orientation: g.direction === 'vertical' ? ('vertical' as const) : ('horizontal' as const),
    position: Math.round(g.location / 32), // PSD guides are stored in 1/32 px fixed units
  }));
  const alphaChannelNames = psd.imageResources?.alphaChannelNames
    ? [...psd.imageResources.alphaChannelNames]
    : undefined;

  const layers: Layer[] = [];
  const referencedFonts: string[] = [];

  const toByteChannel = (src: ArrayLike<number>, idx: number): number => {
    const v = src[idx] ?? 0;
    if (src instanceof Float32Array) return Math.max(0, Math.min(255, Math.round(v * 255)));
    if (src instanceof Uint16Array) return Math.max(0, Math.min(255, v >> 8));
    return v;
  };

  const copyLayerImageData = (
    src: { width: number; height: number; data: Uint8ClampedArray | Uint8Array | Uint16Array | Float32Array },
    left = 0,
    top = 0
  ): PixelBuffer => {
    const buf = createPixelBuffer(width, height);
    const sw = src.width;
    const sh = src.height;
    for (let y = 0; y < sh; y++) {
      const dy = top + y;
      if (dy < 0 || dy >= height) continue;
      for (let x = 0; x < sw; x++) {
        const dx = left + x;
        if (dx < 0 || dx >= width) continue;
        const si = (y * sw + x) * 4;
        const di = (dy * width + dx) * 4;
        buf.data[di] = toByteChannel(src.data, si);
        buf.data[di + 1] = toByteChannel(src.data, si + 1);
        buf.data[di + 2] = toByteChannel(src.data, si + 2);
        buf.data[di + 3] = toByteChannel(src.data, si + 3);
      }
    }
    return buf;
  };

  const extractRasterMask = (node: PsdLayer): { mask?: PixelBuffer; enabled: boolean; meta?: Record<string, number> } => {
    const md = node.mask;
    if (!md?.imageData) return { enabled: true };
    const defaultFill = md.defaultColor === 255 ? 255 : 0;
    const maskBuf = createPixelBuffer(width, height);
    for (let i = 0; i < maskBuf.data.length; i += 4) {
      maskBuf.data[i] = defaultFill;
      maskBuf.data[i + 1] = defaultFill;
      maskBuf.data[i + 2] = defaultFill;
      maskBuf.data[i + 3] = 255;
    }
    const left = md.left ?? 0;
    const top = md.top ?? 0;
    const sw = md.imageData.width;
    const sh = md.imageData.height;
    for (let y = 0; y < sh; y++) {
      const dy = top + y;
      if (dy < 0 || dy >= height) continue;
      for (let x = 0; x < sw; x++) {
        const dx = left + x;
        if (dx < 0 || dx >= width) continue;
        const si = (y * sw + x) * 4;
        const di = (dy * width + dx) * 4;
        const g = md.imageData.data[si];
        maskBuf.data[di] = g;
        maskBuf.data[di + 1] = g;
        maskBuf.data[di + 2] = g;
        maskBuf.data[di + 3] = 255;
      }
    }
    const meta: Record<string, number> = {};
    if (md.userMaskDensity !== undefined) meta.userMaskDensity = md.userMaskDensity;
    if (md.userMaskFeather !== undefined) meta.userMaskFeather = md.userMaskFeather;
    if (md.vectorMaskFeather !== undefined) meta.vectorMaskFeather = md.vectorMaskFeather;
    return { mask: maskBuf, enabled: !md.disabled, meta: Object.keys(meta).length > 0 ? meta : undefined };
  };

  const processNode = (node: PsdLayer, parentId: string | null = null) => {
    const id = `layer_${Math.random().toString(36).slice(2, 10)}`;
    const layerName = node.name || 'Layer';
    const layerUnsupported: string[] = [];

    const blendMapped = mapPsdBlendModeToNative(node.blendMode);
    if (!blendMapped.exact && node.blendMode && node.blendMode !== 'pass through') {
      const msg = `Blend mode "${node.blendMode}" mapped to "${blendMapped.blendMode}"`;
      layerUnsupported.push(msg);
      unsupportedFeatures.push({
        layerName,
        feature: `Blend Mode: ${node.blendMode}`,
        preservation: `Original name preserved in metadata; rendered as ${blendMapped.blendMode}`,
      });
    }

    const fxMapped = mapPsdEffectsToLayerStyles(node.effects);
    for (const u of fxMapped.unsupported) {
      layerUnsupported.push(u);
      unsupportedFeatures.push({
        layerName,
        feature: u,
        preservation: 'Visual approximation active; original metadata retained',
      });
    }

    const maskInfo = extractRasterMask(node);
    const vectorMaskInfo = mapPsdVectorMaskToAnchors(node.vectorMask, width, height);
    const opacityPct = Math.round(((node.opacity ?? 1) as number) * 100);
    const fillOpacityVal =
      (node as PsdLayer & { fillOpacity?: number }).fillOpacity !== undefined
        ? Math.round(((node as PsdLayer & { fillOpacity?: number }).fillOpacity as number) * 100)
        : 100;

    const baseSourceMeta: Layer['psdSourceMeta'] = preserveUnsupported
      ? {
          ...(node.blendMode && !blendMapped.exact ? { originalBlendMode: node.blendMode } : {}),
          ...(layerUnsupported.length > 0 ? { unsupportedFeatures: layerUnsupported } : {}),
          ...(node.layerColor && node.layerColor !== 'none' ? { layerColor: node.layerColor } : {}),
          ...(maskInfo.meta ?? {}),
        }
      : undefined;

    if (Array.isArray(node.children)) {
      const groupLayer: Layer = {
        id,
        name: node.name || 'Group',
        type: 'group',
        visible: !node.hidden,
        locked: Boolean(node.protected?.all),
        lockedPixels: Boolean(node.protected?.transparency),
        lockedPosition: Boolean(node.protected?.position),
        opacity: opacityPct,
        fillOpacity: fillOpacityVal,
        blendMode: blendMapped.blendMode,
        parentId,
        clippingMask: Boolean(node.clipping),
        transform: defaultTransform(),
        mask: maskInfo.mask,
        maskEnabled: maskInfo.enabled,
        vectorMask: vectorMaskInfo?.points,
        vectorMaskClosed: vectorMaskInfo?.closed,
        vectorMaskInverted: vectorMaskInfo?.inverted,
        vectorMaskEnabled: vectorMaskInfo?.enabled,
        styles: fxMapped.styles,
        psdSourceMeta: baseSourceMeta && Object.keys(baseSourceMeta).length > 0 ? baseSourceMeta : undefined,
      };
      layers.push(groupLayer);
      for (const child of node.children) {
        processNode(child, id);
      }
      return;
    }

    // Adjustment layer (native bidirectional mapping)
    if (node.adjustment) {
      const adjParams = mapPsdAdjustmentToParams(node.adjustment);
      if (adjParams) {
        layers.push({
          id,
          name: node.name || `Adjustment (${node.adjustment.type})`,
          type: 'adjustment',
          visible: !node.hidden,
          locked: Boolean(node.protected?.all),
          opacity: opacityPct,
          fillOpacity: fillOpacityVal,
          blendMode: blendMapped.blendMode,
          parentId,
          clippingMask: Boolean(node.clipping),
          transform: defaultTransform(),
          adjustment: adjParams,
          mask: maskInfo.mask,
          maskEnabled: maskInfo.enabled,
          vectorMask: vectorMaskInfo?.points,
          vectorMaskClosed: vectorMaskInfo?.closed,
          vectorMaskInverted: vectorMaskInfo?.inverted,
          vectorMaskEnabled: vectorMaskInfo?.enabled,
          styles: fxMapped.styles,
          psdSourceMeta: preserveUnsupported
            ? {
                ...baseSourceMeta,
                hasOriginalAdjustment: true,
                originalAdjustmentType: node.adjustment.type,
              }
            : undefined,
        });
        return;
      }
      unsupportedFeatures.push({
        layerName,
        feature: `Adjustment: ${node.adjustment.type}`,
        preservation: 'Preserved as raster layer with original type metadata',
      });
      warnings.push(`Layer "${layerName}": Adjustment "${node.adjustment.type}" could not be mapped 1:1; preserved safely.`);
    }

    const buf = node.imageData
      ? copyLayerImageData(node.imageData, node.left ?? 0, node.top ?? 0)
      : createPixelBuffer(width, height);

    // Smart Object preservation
    if (node.placedLayer) {
      const filterNames = (node.placedLayer.filter?.list || []).map((f) => f.name || f.type).filter(Boolean);
      if (filterNames.length > 0) {
        unsupportedFeatures.push({
          layerName,
          feature: `Smart Filters: ${filterNames.join(', ')}`,
          preservation: 'Embedded raster preserved as Smart Object; filter names recorded',
        });
        warnings.push(`Layer "${layerName}": Smart Object filters (${filterNames.join(', ')}) are preserved visually in embedded raster.`);
      }
      layers.push({
        id,
        name: node.name || 'Smart Object',
        type: 'smart',
        visible: !node.hidden,
        locked: Boolean(node.protected?.all),
        lockedPixels: Boolean(node.protected?.transparency),
        lockedPosition: Boolean(node.protected?.position),
        opacity: opacityPct,
        fillOpacity: fillOpacityVal,
        blendMode: blendMapped.blendMode,
        parentId,
        clippingMask: Boolean(node.clipping),
        transform: defaultTransform(),
        pixels: buf,
        smartSource: {
          originalName: node.name || 'Smart Object',
          pixels: { width: buf.width, height: buf.height, data: new Uint8ClampedArray(buf.data) },
          linked: Boolean(node.placedLayer.external),
        },
        mask: maskInfo.mask,
        maskEnabled: maskInfo.enabled,
        vectorMask: vectorMaskInfo?.points,
        vectorMaskClosed: vectorMaskInfo?.closed,
        vectorMaskInverted: vectorMaskInfo?.inverted,
        vectorMaskEnabled: vectorMaskInfo?.enabled,
        styles: fxMapped.styles,
        psdSourceMeta: preserveUnsupported
          ? {
              ...baseSourceMeta,
              smartObjectId: node.placedLayer.id,
              smartObjectExternal: Boolean(node.placedLayer.external),
              ...(filterNames.length > 0 ? { smartObjectFilters: filterNames } : {}),
            }
          : undefined,
      });
      return;
    }

    // Editable Text Layer preservation (never silently replace missing fontFamily!)
    if (node.text) {
      const mappedStyle = mapTextStyleFromPsd(node.text.style, node.text.style?.fontSize ?? 36);
      const originalFont = mappedStyle.fontFamily || node.text.style?.font?.name || 'Plus Jakarta Sans';
      if (node.text.style?.font?.name) {
        referencedFonts.push(node.text.style.font.name);
      }
      if (node.text.substitutesUsed) {
        warnings.push(`Layer "${layerName}": Adobe Photoshop recorded substitute font usage; original font name "${originalFont}" preserved.`);
      }
      const just = node.text.paragraphStyle?.justification;
      const align: 'left' | 'center' | 'right' =
        just === 'center' || just === 'justify-center'
          ? 'center'
          : just === 'right' || just === 'justify-right'
          ? 'right'
          : 'left';
      const txArr = node.text.transform;
      const txX = txArr?.[4] ?? node.left ?? 20;
      const txY = txArr?.[5] ?? node.top ?? 20;
      const txScaleX = txArr ? Math.hypot(txArr[0] ?? 1, txArr[1] ?? 0) : 1;
      const txScaleY = txArr ? Math.hypot(txArr[2] ?? 0, txArr[3] ?? 1) : 1;
      const txRot = txArr ? (Math.atan2(txArr[1] ?? 0, txArr[0] ?? 1) * 180) / Math.PI : 0;
      const pStyle = node.text.paragraphStyle;
      const cleanText = (node.text.text || '').replace(/\r/g, '\n') || 'Text';
      const detectedScripts = detectUnicodeScripts(cleanText);
      const hasComplexScript = detectedScripts.some((s) => s === 'Bengali' || s === 'Hindi/Devanagari' || s === 'Arabic');
      if (hasComplexScript && !node.text.style?.font?.name) {
        warnings.push(`Layer "${layerName}": Contains ${detectedScripts.join('/')} Unicode text with no explicit font name.`);
      }
      layers.push({
        id,
        name: node.name || cleanText.slice(0, 24) || 'Text Layer',
        type: 'text',
        visible: !node.hidden,
        locked: Boolean(node.protected?.all),
        lockedPixels: Boolean(node.protected?.transparency),
        lockedPosition: Boolean(node.protected?.position),
        opacity: opacityPct,
        fillOpacity: fillOpacityVal,
        blendMode: blendMapped.blendMode,
        parentId,
        clippingMask: Boolean(node.clipping),
        transform: {
          ...defaultTransform(),
          x: txX,
          y: txY,
          scaleX: Number.isFinite(txScaleX) && txScaleX > 0.001 ? Number(txScaleX.toFixed(4)) : 1,
          scaleY: Number.isFinite(txScaleY) && txScaleY > 0.001 ? Number(txScaleY.toFixed(4)) : 1,
          rotation: Number.isFinite(txRot) ? Number(txRot.toFixed(2)) : 0,
        },
        text: {
          text: cleanText,
          fontFamily: originalFont,
          fontSize: mappedStyle.fontSize ?? 36,
          fontWeight: mappedStyle.fontWeight ?? 400,
          italic: Boolean(mappedStyle.italic),
          underline: Boolean(mappedStyle.underline),
          ...(mappedStyle.strikethrough ? { strikethrough: true } : {}),
          ...(mappedStyle.allCaps ? { allCaps: true } : {}),
          ...(mappedStyle.smallCaps ? { smallCaps: true } : {}),
          ...(mappedStyle.baselineShift !== undefined ? { baselineShift: mappedStyle.baselineShift } : {}),
          ...(mappedStyle.scaleX !== undefined ? { scaleX: mappedStyle.scaleX } : {}),
          ...(mappedStyle.scaleY !== undefined ? { scaleY: mappedStyle.scaleY } : {}),
          letterSpacing: mappedStyle.letterSpacing ?? 0,
          lineHeight: mappedStyle.lineHeight ?? 1.25,
          align,
          ...(pStyle?.spaceBefore !== undefined ? { paragraphSpacingBefore: pStyle.spaceBefore } : {}),
          ...(pStyle?.spaceAfter !== undefined ? { paragraphSpacingAfter: pStyle.spaceAfter } : {}),
          ...(pStyle?.firstLineIndent !== undefined ? { firstLineIndent: pStyle.firstLineIndent } : {}),
          ...(pStyle?.startIndent !== undefined ? { indentLeft: pStyle.startIndent } : {}),
          ...(pStyle?.endIndent !== undefined ? { indentRight: pStyle.endIndent } : {}),
          orientation: node.text.orientation === 'vertical' ? 'vertical' : 'horizontal',
          color: mappedStyle.color ?? '#FFFFFF',
        },
        mask: maskInfo.mask,
        maskEnabled: maskInfo.enabled,
        vectorMask: vectorMaskInfo?.points,
        vectorMaskClosed: vectorMaskInfo?.closed,
        vectorMaskInverted: vectorMaskInfo?.inverted,
        vectorMaskEnabled: vectorMaskInfo?.enabled,
        styles: fxMapped.styles,
        psdSourceMeta: preserveUnsupported
          ? {
              ...baseSourceMeta,
              ...(node.text.style?.font?.name ? { originalFontName: node.text.style.font.name } : {}),
            }
          : undefined,
      });
      return;
    }

    // Editable Fill Layer preservation (when PSD contains vectorFill without a vector mask)
    if (node.vectorFill && !node.vectorMask) {
      if (node.vectorFill.type === 'color') {
        layers.push({
          id,
          name: layerName,
          type: 'fill',
          visible: !node.hidden,
          locked: Boolean(node.protected?.all),
          opacity: opacityPct,
          fillOpacity: fillOpacityVal,
          blendMode: blendMapped.blendMode,
          parentId,
          clippingMask: Boolean(node.clipping),
          transform: defaultTransform(),
          fill: {
            kind: 'solid',
            color: psdColorToHex(node.vectorFill.color, '#ffffff'),
          },
          mask: maskInfo.mask,
          maskEnabled: maskInfo.enabled,
          styles: fxMapped.styles,
          psdSourceMeta: baseSourceMeta && Object.keys(baseSourceMeta).length > 0 ? baseSourceMeta : undefined,
        });
        return;
      }
      if (node.vectorFill.type === 'solid' && node.vectorFill.colorStops && node.vectorFill.colorStops.length >= 2) {
        layers.push({
          id,
          name: layerName,
          type: 'fill',
          visible: !node.hidden,
          locked: Boolean(node.protected?.all),
          opacity: opacityPct,
          fillOpacity: fillOpacityVal,
          blendMode: blendMapped.blendMode,
          parentId,
          clippingMask: Boolean(node.clipping),
          transform: defaultTransform(),
          fill: {
            kind: 'gradient',
            color: psdColorToHex(node.vectorFill.colorStops[0].color, '#000000'),
            color2: psdColorToHex(node.vectorFill.colorStops[node.vectorFill.colorStops.length - 1].color, '#ffffff'),
            angle: Math.round(node.vectorFill.angle ?? 90),
          },
          mask: maskInfo.mask,
          maskEnabled: maskInfo.enabled,
          styles: fxMapped.styles,
          psdSourceMeta: baseSourceMeta && Object.keys(baseSourceMeta).length > 0 ? baseSourceMeta : undefined,
        });
        return;
      }
    }

    // Standard editable pixel layer
    layers.push({
      id,
      name: layerName,
      type: 'pixel',
      visible: !node.hidden,
      locked: Boolean(node.protected?.all),
      lockedPixels: Boolean(node.protected?.transparency),
      lockedPosition: Boolean(node.protected?.position),
      opacity: opacityPct,
      fillOpacity: fillOpacityVal,
      blendMode: blendMapped.blendMode,
      parentId,
      clippingMask: Boolean(node.clipping),
      transform: defaultTransform(),
      pixels: buf,
      mask: maskInfo.mask,
      maskEnabled: maskInfo.enabled,
      vectorMask: vectorMaskInfo?.points,
      vectorMaskClosed: vectorMaskInfo?.closed,
      vectorMaskInverted: vectorMaskInfo?.inverted,
      vectorMaskEnabled: vectorMaskInfo?.enabled,
      styles: fxMapped.styles,
      psdSourceMeta: baseSourceMeta && Object.keys(baseSourceMeta).length > 0 ? baseSourceMeta : undefined,
    });
  };

  if (psd.children && psd.children.length > 0) {
    for (const child of psd.children) {
      processNode(child, null);
    }
  } else if (psd.imageData) {
    layers.push({
      id: 'layer_psd_bg',
      name: 'Background',
      type: 'pixel',
      visible: true,
      locked: false,
      opacity: 100,
      fillOpacity: 100,
      blendMode: 'normal',
      parentId: null,
      clippingMask: false,
      transform: defaultTransform(),
      pixels: { width, height, data: new Uint8ClampedArray(psd.imageData.data) },
      styles: {},
    });
  }

  if (layers.length === 0) {
    layers.push({
      id: 'layer_empty',
      name: 'Background',
      type: 'pixel',
      visible: true,
      locked: false,
      opacity: 100,
      fillOpacity: 100,
      blendMode: 'normal',
      parentId: null,
      clippingMask: false,
      transform: defaultTransform(),
      pixels: createPixelBuffer(width, height, '#FFFFFF'),
      styles: {},
    });
  }

  // Font availability check (never silently substitutes missing fonts!)
  const fontCheck = shouldWarnFonts
    ? detectInstalledFonts(referencedFonts)
    : { installed: referencedFonts, missing: [], checkedViaBrowser: false };
  if (fontCheck.missing.length > 0) {
    const missingSet = new Set(fontCheck.missing.map((f) => f.toLowerCase()));
    warnings.push(`Missing font(s) preserved without silent replacement: ${fontCheck.missing.join(', ')}.`);
    for (const l of layers) {
      if (l.type === 'text' && l.text && missingSet.has(l.text.fontFamily.toLowerCase())) {
        l.psdSourceMeta = { ...l.psdSourceMeta, originalFontMissing: true };
        unsupportedFeatures.push({
          layerName: l.name,
          feature: `Missing Font: ${l.text.fontFamily}`,
          preservation: 'Original font name retained; install font or select substitute manually',
        });
      }
    }
  }

  const now = Date.now();
  const doc: DocumentState = {
    id: `doc_${now}_${Math.random().toString(36).slice(2, 6)}`,
    name: fileName.replace(/\.(psd|psb)$/i, ''),
    width,
    height,
    dpi,
    colorMode: colorModeInfo.mode,
    bitDepth,
    colorProfile,
    softProofing: colorModeInfo.mode === 'CMYK',
    iccProfileBytesBase64,
    alphaChannelNames,
    layers,
    activeLayerId: layers[layers.length - 1]?.id ?? null,
    selection: null,
    lastSelection: null,
    savedSelections: [],
    paths: [],
    activePathId: null,
    guides,
    slices: [],
    history: [],
    historyIndex: 0,
    dirty: false,
    zoom: 1,
    panX: 0,
    panY: 0,
    rotation: 0,
    createdAt: now,
    updatedAt: now,
    psdCompatibility: {
      sourceFormat,
      importedAt: now,
      missingFonts: fontCheck.missing,
      originalColorModeCode: psd.colorMode,
      warnings,
      unsupportedFeatures,
    },
  };

  // Optional pixel-perfect composite comparison when original PSD composite & browser canvas exist
  let compositeMetrics: CompositeComparisonMetrics | undefined;
  if (shouldCompareComposite && psd.imageData && typeof document !== 'undefined' && width * height <= 16_000_000) {
    try {
      const renderCanvas = document.createElement('canvas');
      renderDocumentToCanvas(doc, renderCanvas, { skipColorMode: true });
      const ctx = renderCanvas.getContext('2d');
      if (ctx) {
        const rendered = ctx.getImageData(0, 0, renderCanvas.width, renderCanvas.height);
        compositeMetrics = comparePixelBuffers(
          { width: psd.imageData.width, height: psd.imageData.height, data: new Uint8ClampedArray(psd.imageData.data) },
          { width: rendered.width, height: rendered.height, data: rendered.data }
        );
        if (compositeMetrics.rmse > 4) {
          warnings.push(
            `Composite preview differs from Photoshop composite (RMSE ${compositeMetrics.rmse}, ${compositeMetrics.withinTolerancePct}% pixels within tolerance).`
          );
        }
      }
      renderCanvas.width = 0;
      renderCanvas.height = 0;
    } catch {
      // Ignore comparison errors in non-DOM or restricted environments
    }
  }

  const compatibility = buildReport(
    doc,
    warnings,
    unsupportedFeatures,
    fontCheck.missing,
    fontCheck.installed,
    colorProfile,
    iccSummary.present,
    false,
    compositeMetrics
  );

  return { document: doc, warnings, compatibility };
}

export type ExportFormat =
  | 'png'
  | 'jpg'
  | 'webp'
  | 'bmp'
  | 'tiff'
  | 'bigtiff'
  | 'svg'
  | 'pdf'
  | 'pdf-unmerged'
  | 'psd'
  | 'psb'
  | 'psd_d'
  | 'psdl';

export interface ExportOptions {
  quality?: number;
  includeLayers?: boolean;
  includeAlpha?: boolean;
  separatePdfPages?: boolean;
  maxTileDim?: 1024 | 2048 | 4096;
  preferStreaming?: boolean;
  embedXmpInPsd?: boolean;
  exportPsdNativeLayers?: boolean;
  psdCompression?: 'rle' | 'zip';
  generateThumbnail?: boolean;
}

/**
 * Inspect a DocumentState against a chosen export format and surface honest, non-silent
 * compatibility warnings whenever layers, effects, masks, adjustments, or paths cannot be saved natively.
 */
export function getExportCompatibilityWarnings(
  doc: DocumentState,
  format: ExportFormat,
  includeLayers = true
): string[] {
  const warnings: string[] = [];
  const hasMultipleLayers = doc.layers.length > 1;
  const hasEffects = doc.layers.some((l) => hasActiveLayerStyles(l.styles));
  const hasMasks = doc.layers.some((l) => Boolean(l.mask || (l.vectorMask && l.vectorMask.length > 0)));
  const hasAdjustments = doc.layers.some((l) => l.type === 'adjustment');
  const hasTextOrShape = doc.layers.some((l) => l.type === 'text' || l.type === 'shape');

  if (format === 'jpg') {
    const lostParts: string[] = [];
    if (hasMultipleLayers) lostParts.push('layers');
    if (hasMasks) lostParts.push('masks');
    if (hasEffects) lostParts.push('layer effects');
    if (hasAdjustments) lostParts.push('adjustments');
    if (hasTextOrShape) lostParts.push('editable text/shapes');
    const detail = lostParts.length > 0 ? ` Unsupported ${lostParts.join(', ')} will be flattened (use .psdl or .psd_d to preserve them).` : '';
    warnings.push(`JPEG flattens all layers, discards transparency/alpha, and applies lossy compression.${detail}`);
  } else if (format === 'png' || format === 'webp' || format === 'bmp') {
    if (hasMultipleLayers || hasEffects || hasMasks || hasAdjustments) {
      warnings.push(
        `${format.toUpperCase()} is a flat single-image format: layers, masks, effects, and adjustments will be flattened into one composite (use .psdl, .psd_d, or Layered TIFF/BigTIFF to preserve editing data).`
      );
    }
  } else if (format === 'psd' || format === 'psb') {
    if (doc.colorMode !== 'RGB') {
      warnings.push(
        `Document color mode is ${doc.colorMode}; exported ${format.toUpperCase()} preserves color mode header while preview pixels are rendered in RGB.`
      );
    }
    if (doc.psdCompatibility?.missingFonts && doc.psdCompatibility.missingFonts.length > 0) {
      warnings.push(
        `Missing font references preserved in ${format.toUpperCase()}: ${doc.psdCompatibility.missingFonts.join(', ')}.`
      );
    }
    if (format === 'psd' && (doc.width > 30_000 || doc.height > 30_000 || doc.width * doc.height * 4 > 1.8e9)) {
      warnings.push('Standard PSD is capped at 30,000 px / 2 GB; switch to PSB (.psb), .psdl Tiled Project, or BigTIFF.');
    } else if (format === 'psb' && doc.width * doc.height > 250_000_000) {
      warnings.push('Multi-hundred-megapixel documents may exceed browser PSB assembly memory; prefer .psdl Tiled Project or .psd_d.');
    }
  } else if (format === 'tiff' && !includeLayers && (hasMultipleLayers || hasEffects)) {
    warnings.push('Layers checkbox is unchecked: TIFF will save a flattened composite without editable layers.');
  } else if (format === 'svg' && doc.layers.some((l) => hasActiveLayerStyles(l.styles))) {
    warnings.push('SVG export flattens pixel-shader layer effects onto rasterized fallbacks.');
  } else if (format === 'tiff' && doc.width * doc.height * 4 > 2.5e9) {
    warnings.push('Classic 32-bit TIFF is limited to 4GB; switch to BigTIFF (.btf) for huge 64-bit datasets.');
  }
  if ((format === 'pdf' || format === 'pdf-unmerged') && hasEffects && !hasTextOrShape) {
    // effects rasterized crisply inside PDF layer images
  }
  return warnings;
}

function mapBlendModeToPsd(mode: Layer['blendMode']): PsdLayer['blendMode'] {
  switch (mode) {
    case 'color-dodge':
      return 'color dodge';
    case 'color-burn':
      return 'color burn';
    case 'hard-light':
      return 'hard light';
    case 'soft-light':
      return 'soft light';
    default:
      return mode;
  }
}

function renderSingleLayerCanvas(doc: DocumentState, layer: Layer): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = doc.width;
  c.height = doc.height;
  renderDocumentToCanvas(
    {
      ...doc,
      layers: [{ ...layer, visible: true, opacity: 100, blendMode: 'normal', clippingMask: false }],
    },
    c,
    { skipColorMode: true }
  );
  return c;
}

function escapeXmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeXmlAttr(value: string): string {
  return escapeXmlText(value).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function renderDocRegionToUint8Clamped(
  doc: DocumentState,
  rx: number,
  ry: number,
  rw: number,
  rh: number
): Uint8ClampedArray {
  const safeW = Math.max(1, Math.round(rw));
  const safeH = Math.max(1, Math.round(rh));
  if (typeof document === 'undefined') {
    const full = compositeLayersHeadless(doc.width, doc.height, doc.layers);
    if (rx === 0 && ry === 0 && safeW === full.width && safeH === full.height) {
      return new Uint8ClampedArray(full.data);
    }
    const region = new Uint8ClampedArray(safeW * safeH * 4);
    for (let y = 0; y < safeH; y++) {
      const sy = ry + y;
      if (sy < 0 || sy >= full.height) continue;
      for (let x = 0; x < safeW; x++) {
        const sx = rx + x;
        if (sx < 0 || sx >= full.width) continue;
        const si = (sy * full.width + sx) * 4;
        const di = (y * safeW + x) * 4;
        region[di] = full.data[si];
        region[di + 1] = full.data[si + 1];
        region[di + 2] = full.data[si + 2];
        region[di + 3] = full.data[si + 3];
      }
    }
    return region;
  }
  const out = new Uint8ClampedArray(safeW * safeH * 4);
  const scratch = document.createElement('canvas');
  const tileSpan = 2048;
  try {
    for (let ty = 0; ty < safeH; ty += tileSpan) {
      const th = Math.min(tileSpan, safeH - ty);
      for (let tx = 0; tx < safeW; tx += tileSpan) {
        const tw = Math.min(tileSpan, safeW - tx);
        renderDocumentRegionToCanvas(
          doc,
          scratch,
          { x: rx + tx, y: ry + ty, width: tw, height: th },
          1,
          { skipColorMode: true, imageSmoothingQuality: 'high' }
        );
        const sCtx = scratch.getContext('2d');
        if (!sCtx) continue;
        const src = sCtx.getImageData(0, 0, tw, th).data;
        if (tx === 0 && tw === safeW) {
          out.set(src, ty * safeW * 4);
        } else {
          for (let row = 0; row < th; row++) {
            const sOff = row * tw * 4;
            const dOff = ((ty + row) * safeW + tx) * 4;
            out.set(src.subarray(sOff, sOff + tw * 4), dOff);
          }
        }
      }
    }
    return out;
  } finally {
    scratch.width = 0;
    scratch.height = 0;
  }
}

// Export DocumentState to PSD or PSB (Large Document Format) binary via ag-psd
// Writes genuine nested Photoshop groups, editable text, native adjustment layers, raster/vector masks,
// layer styles (fx), ICC profile, guides, alpha channel names, DPI, and optional lossless XMP state.
export function exportDocumentToPsd(
  doc: DocumentState,
  includeLayers = true,
  asPsb = false,
  options: PsdExportOptions = {}
): Uint8Array {
  const limits = detectBrowserCanvasLimits();
  const pixels = doc.width * doc.height;
  const rawRgbaBytes = pixels * 4;
  if (!asPsb && (doc.width > 30_000 || doc.height > 30_000 || rawRgbaBytes > 1_800_000_000)) {
    throw new Error(
      `Document (${doc.width.toLocaleString()} × ${doc.height.toLocaleString()} px) exceeds the standard PSD limit (30,000 px / 2 GB). Export as PSB (.psb), Tiled Large Project (.psdl), or Native Master (.psd_d).`
    );
  }
  if (asPsb && (doc.width > 300_000 || doc.height > 300_000)) {
    throw new Error(
      `Document (${doc.width.toLocaleString()} × ${doc.height.toLocaleString()} px) exceeds the PSB 300,000 × 300,000 px limit. Save as Native Master (.psd_d) or Vector SVG instead.`
    );
  }
  if (pixels > 250_000_000) {
    throw new Error(
      `Document (${doc.width.toLocaleString()} × ${doc.height.toLocaleString()} px, ${(pixels / 1_000_000).toFixed(1)} MP) exceeds browser multi-layer ${asPsb ? 'PSB' : 'PSD'} memory. Save as Tiled Large Project (.psdl), Native Master (.psd_d), Streaming PNG / BigTIFF, or Vector SVG.`
    );
  }

  const embedXmp = options.embedXmp !== false;
  const nativeLayers = options.exportNativeLayers !== false;
  const useZipCompression = options.compression === 'zip';
  const exceedsCanvasLimits =
    doc.width > limits.maxDim || doc.height > limits.maxDim || pixels > limits.maxPixels;
  const safeDpi = clampDpi(doc.dpi || 72);
  const embeddedXmp =
    includeLayers && embedXmp ? wrapPsdXmpPayload(serializeDocumentInternal(doc, false)) : undefined;

  const iccProfile = doc.iccProfileBytesBase64 ? base64ToBytes(doc.iccProfileBytesBase64) : undefined;
  const psdGuides =
    doc.guides && doc.guides.length > 0
      ? {
          guides: doc.guides.map((g) => ({
            location: Math.round(g.position * 32),
            direction: g.orientation,
          })),
        }
      : undefined;

  const buildImageResources = () => ({
    resolutionInfo: {
      horizontalResolution: safeDpi,
      horizontalResolutionUnit: 'PPI' as const,
      widthUnit: 'Inches' as const,
      verticalResolution: safeDpi,
      verticalResolutionUnit: 'PPI' as const,
      heightUnit: 'Inches' as const,
    },
    ...(iccProfile ? { iccProfile } : {}),
    ...(psdGuides ? { gridAndGuidesInformation: psdGuides } : {}),
    ...(doc.alphaChannelNames && doc.alphaChannelNames.length > 0
      ? { alphaChannelNames: doc.alphaChannelNames }
      : {}),
    ...(embeddedXmp ? { xmpMetadata: embeddedXmp } : {}),
  });

  const buildMaskData = (l: Layer) => {
    if (!l.mask) return undefined;
    return {
      top: 0,
      left: 0,
      bottom: l.mask.height,
      right: l.mask.width,
      disabled: l.maskEnabled === false,
      defaultColor: 255,
      imageData: {
        width: l.mask.width,
        height: l.mask.height,
        data: new Uint8ClampedArray(l.mask.data),
      } as unknown as ImageData,
    };
  };

  const buildTextPayload = (l: Layer): PsdLayer['text'] | undefined => {
    if (!nativeLayers || l.type !== 'text' || !l.text) return undefined;
    const t = l.text;
    // IMPORTANT: TextData.scaleX/scaleY are percentages (default 100), while LayerTransform.scaleX/scaleY are unit multipliers!
    const layerSx = l.transform.scaleX ?? 1;
    const layerSy = l.transform.scaleY ?? 1;
    const rotRad = ((l.transform.rotation ?? 0) * Math.PI) / 180;
    const cosR = Math.cos(rotRad);
    const sinR = Math.sin(rotRad);
    const a = Number((layerSx * cosR).toFixed(6));
    const b = Number((layerSx * sinR).toFixed(6));
    const c = Number((-layerSy * sinR).toFixed(6));
    const d = Number((layerSy * cosR).toFixed(6));
    const fontCaps = t.allCaps ? 2 : t.smallCaps ? 1 : undefined;
    const hScale = t.scaleX !== undefined && Number.isFinite(t.scaleX) && t.scaleX > 0 ? t.scaleX / 100 : undefined;
    const vScale = t.scaleY !== undefined && Number.isFinite(t.scaleY) && t.scaleY > 0 ? t.scaleY / 100 : undefined;
    return {
      text: t.text.replace(/\n/g, '\r'),
      orientation: t.orientation === 'vertical' ? 'vertical' : 'horizontal',
      transform: [a, b, c, d, l.transform.x, l.transform.y],
      style: {
        font: { name: t.fontFamily || 'Plus Jakarta Sans' },
        fontSize: t.fontSize,
        fauxBold: t.fontWeight >= 600,
        fauxItalic: Boolean(t.italic),
        underline: Boolean(t.underline),
        ...(t.strikethrough ? { strikethrough: true } : {}),
        ...(fontCaps !== undefined ? { fontCaps } : {}),
        ...(t.baselineShift ? { baselineShift: t.baselineShift } : {}),
        ...(hScale !== undefined && hScale !== 1 ? { horizontalScale: hScale } : {}),
        ...(vScale !== undefined && vScale !== 1 ? { verticalScale: vScale } : {}),
        leading: Math.round(t.fontSize * (t.lineHeight || 1.25)),
        tracking: t.fontSize > 0 ? Math.round(((t.letterSpacing || 0) / t.fontSize) * 1000) : 0,
        fillColor: hexToPsdColor(t.color),
      },
      paragraphStyle: {
        justification:
          t.paragraphJustify === 'all'
            ? 'justify-all'
            : t.paragraphJustify === 'last-center'
            ? 'justify-center'
            : t.paragraphJustify === 'last-right'
            ? 'justify-right'
            : t.paragraphJustify === 'last-left'
            ? 'justify-left'
            : t.align === 'center'
            ? 'center'
            : t.align === 'right'
            ? 'right'
            : 'left',
        ...(t.paragraphSpacingBefore !== undefined ? { spaceBefore: t.paragraphSpacingBefore } : {}),
        ...(t.paragraphSpacingAfter !== undefined ? { spaceAfter: t.paragraphSpacingAfter } : {}),
        ...(t.firstLineIndent !== undefined ? { firstLineIndent: t.firstLineIndent } : {}),
        ...(t.indentLeft !== undefined ? { startIndent: t.indentLeft } : {}),
        ...(t.indentRight !== undefined ? { endIndent: t.indentRight } : {}),
      },
    };
  };

  const buildCommonLayerMeta = (l: Layer): Partial<PsdLayer> => {
    const effects = nativeLayers ? mapLayerStylesToPsdEffects(l.styles) : undefined;
    const vectorMask = nativeLayers
      ? l.type === 'shape'
        ? buildPsdVectorMaskForShape(l, doc.width, doc.height)
        : l.vectorMask && l.vectorMask.length >= 2
        ? mapAnchorsToPsdVectorMask(
            l.vectorMask,
            doc.width,
            doc.height,
            l.vectorMaskClosed !== false,
            Boolean(l.vectorMaskInverted),
            l.vectorMaskEnabled !== false
          )
        : undefined
      : undefined;
    const vectorFill = nativeLayers ? buildPsdVectorFillForLayer(l) : undefined;
    const mask = buildMaskData(l);
    return {
      name: l.name,
      hidden: !l.visible,
      opacity: Math.max(0, Math.min(1, l.opacity / 100)),
      fillOpacity: Math.max(0, Math.min(1, (l.fillOpacity ?? 100) / 100)),
      blendMode: mapNativeBlendModeToPsd(l.blendMode),
      clipping: Boolean(l.clippingMask),
      ...(l.locked || l.lockedPixels || l.lockedPosition
        ? {
            protected: {
              all: Boolean(l.locked),
              transparency: Boolean(l.lockedPixels),
              position: Boolean(l.lockedPosition),
            },
          }
        : {}),
      ...(mask ? { mask } : {}),
      ...(vectorMask ? { vectorMask } : {}),
      ...(vectorFill ? { vectorFill } : {}),
      ...(effects ? { effects } : {}),
    };
  };

  const buildLayerTree = (renderLeaf: (l: Layer) => Partial<PsdLayer>): PsdLayer[] => {
    const childrenByParent = new Map<string | null, Layer[]>();
    for (const l of doc.layers) {
      const parentKey = l.parentId && doc.layers.some((p) => p.id === l.parentId && p.type === 'group')
        ? l.parentId
        : null;
      const arr = childrenByParent.get(parentKey) || [];
      arr.push(l);
      childrenByParent.set(parentKey, arr);
    }

    const convert = (parentKey: string | null): PsdLayer[] => {
      const list = childrenByParent.get(parentKey) || [];
      const out: PsdLayer[] = [];
      for (const l of list) {
        if (l.type === 'group') {
          out.push({
            ...buildCommonLayerMeta(l),
            opened: true,
            children: convert(l.id),
          });
        } else if (l.type === 'adjustment') {
          const psdAdj = nativeLayers ? mapAdjustmentParamsToPsd(l.adjustment) : undefined;
          if (psdAdj) {
            out.push({
              ...buildCommonLayerMeta(l),
              adjustment: psdAdj,
            });
          } else {
            out.push({
              ...buildCommonLayerMeta(l),
              ...renderLeaf(l),
            });
          }
        } else {
          const textPayload = buildTextPayload(l);
          out.push({
            ...buildCommonLayerMeta(l),
            ...(textPayload ? { text: textPayload } : {}),
            ...renderLeaf(l),
          });
        }
      }
      return out;
    };

    return convert(null);
  };

  // ag-psd supports writing Grayscale/RGB/CMYK (not Lab); rendered preview buffers are 8-bit RGBA.
  // Original Lab colorMode, bitDepth, and ICC profile bytes remain preserved losslessly inside XMP.
  const writeColorMode = doc.colorMode === 'Lab' ? mapNativeColorModeToPsd('RGB') : mapNativeColorModeToPsd(doc.colorMode);
  const writeBitsPerChannel = 8;

  if (!exceedsCanvasLimits && typeof document !== 'undefined') {
    const tempCanvases: HTMLCanvasElement[] = [];
    const compositeCanvas = document.createElement('canvas');
    tempCanvases.push(compositeCanvas);
    try {
      renderDocumentToCanvas(doc, compositeCanvas);

      const children: PsdLayer[] = includeLayers
        ? buildLayerTree((l) => {
            const canvas = renderSingleLayerCanvas(doc, l);
            tempCanvases.push(canvas);
            return { canvas };
          })
        : [
            {
              name: 'Background',
              hidden: false,
              opacity: 1,
              blendMode: 'normal',
              canvas: compositeCanvas,
            },
          ];

      const buffer = writePsd(
        {
          width: doc.width,
          height: doc.height,
          colorMode: writeColorMode,
          bitsPerChannel: writeBitsPerChannel,
          canvas: compositeCanvas,
          children,
          imageResources: buildImageResources(),
        },
        {
          ...(asPsb ? { psb: true } : {}),
          ...(useZipCompression ? { compress: true } : {}),
          ...(options.generateThumbnail ? { generateThumbnail: true } : {}),
        }
      );
      return new Uint8Array(buffer);
    } finally {
      for (const c of tempCanvases) {
        c.width = 0;
        c.height = 0;
      }
    }
  }

  // Strip-based ImageData path for huge & headless PSD/PSB documents (no giant <canvas> allocation)
  const compositeData = renderDocRegionToUint8Clamped(doc, 0, 0, doc.width, doc.height);
  const compositeImageData = {
    width: doc.width,
    height: doc.height,
    data: compositeData,
  } as unknown as ImageData;

  let children: PsdLayer[] = [];
  if (includeLayers) {
    let allocatedLayerBytes = compositeData.byteLength;
    const MAX_TOTAL_PSD_BYTES = 1_350_000_000;
    children = buildLayerTree((l) => {
      const bounds = getLayerBounds(l, doc.width, doc.height);
      const bx = Math.max(0, Math.floor(bounds.x));
      const by = Math.max(0, Math.floor(bounds.y));
      const bx2 = Math.min(doc.width, Math.ceil(bounds.x + bounds.width));
      const by2 = Math.min(doc.height, Math.ceil(bounds.y + bounds.height));
      const bw = Math.max(0, bx2 - bx);
      const bh = Math.max(0, by2 - by);
      const estLayerBytes = bw * bh * 4;
      if (bw === 0 || bh === 0 || allocatedLayerBytes + estLayerBytes > MAX_TOTAL_PSD_BYTES) {
        if (l.pixels) {
          return {
            left: 0,
            top: 0,
            imageData: {
              width: l.pixels.width,
              height: l.pixels.height,
              data: new Uint8ClampedArray(l.pixels.data),
            } as unknown as ImageData,
          };
        }
        return {};
      }
      allocatedLayerBytes += estLayerBytes;
      const singleDoc: DocumentState = {
        ...doc,
        layers: [{ ...l, visible: true, opacity: 100, blendMode: 'normal', clippingMask: false }],
      };
      const layerData = renderDocRegionToUint8Clamped(singleDoc, bx, by, bw, bh);
      return {
        left: bx,
        top: by,
        imageData: { width: bw, height: bh, data: layerData } as unknown as ImageData,
      };
    });
  } else {
    children.push({
      name: 'Background',
      hidden: false,
      opacity: 1,
      blendMode: 'normal',
      left: 0,
      top: 0,
      imageData: compositeImageData,
    });
  }

  const buffer = writePsd(
    {
      width: doc.width,
      height: doc.height,
      colorMode: writeColorMode,
      bitsPerChannel: writeBitsPerChannel,
      imageData: compositeImageData,
      children,
      imageResources: buildImageResources(),
    },
    {
      ...(asPsb ? { psb: true } : {}),
      compress: useZipCompression,
    }
  );
  clearAllMemoryPools();
  return new Uint8Array(buffer);
}

// Export SVG preserving vector shapes, gradient fills, vector paths & text layers with physical DPI metadata (safe on multi-million-px virtual docs)
export function exportDocumentToSvg(doc: DocumentState): string {
  const defs: string[] = [];
  const elements: string[] = [];
  const safeDpi = Math.max(1, doc.dpi || 72);
  const physInW = Number((doc.width / safeDpi).toFixed(4));
  const physInH = Number((doc.height / safeDpi).toFixed(4));

  for (let li = 0; li < doc.layers.length; li++) {
    const layer = doc.layers[li];
    if (!layer.visible) continue;
    const opacity = ((layer.opacity / 100) * (layer.fillOpacity / 100)).toFixed(2);
    const sx = layer.transform.scaleX ?? 1;
    const sy = layer.transform.scaleY ?? 1;
    const scalePart = sx !== 1 || sy !== 1 ? ` scale(${sx}, ${sy})` : '';
    const tx = `translate(${layer.transform.x}, ${layer.transform.y}) rotate(${layer.transform.rotation})${scalePart}`;

    if (layer.type === 'fill' && layer.fill) {
      if (layer.fill.kind === 'gradient' && layer.fill.color2) {
        const gradId = `fill_grad_${li}`;
        const rad = ((layer.fill.angle ?? 90) * Math.PI) / 180;
        const x1 = Math.round(50 - Math.cos(rad) * 50);
        const y1 = Math.round(50 - Math.sin(rad) * 50);
        const x2 = Math.round(50 + Math.cos(rad) * 50);
        const y2 = Math.round(50 + Math.sin(rad) * 50);
        defs.push(
          `<linearGradient id="${gradId}" x1="${x1}%" y1="${y1}%" x2="${x2}%" y2="${y2}%"><stop offset="0%" stop-color="${escapeXmlAttr(layer.fill.color)}" /><stop offset="100%" stop-color="${escapeXmlAttr(layer.fill.color2)}" /></linearGradient>`
        );
        elements.push(
          `<rect width="${doc.width}" height="${doc.height}" fill="url(#${gradId})" opacity="${opacity}" />`
        );
      } else {
        elements.push(
          `<rect width="${doc.width}" height="${doc.height}" fill="${escapeXmlAttr(layer.fill.color)}" opacity="${opacity}" />`
        );
      }
    } else if (layer.type === 'shape' && layer.shape) {
      const s = layer.shape;
      const fill = s.fillOpacity > 0 ? escapeXmlAttr(s.fillColor) : 'none';
      const stroke = escapeXmlAttr(s.strokeColor);
      if (s.kind === 'ellipse') {
        elements.push(
          `<ellipse cx="${s.width / 2}" cy="${s.height / 2}" rx="${s.width / 2}" ry="${s.height / 2}" fill="${fill}" stroke="${stroke}" stroke-width="${s.strokeWidth}" transform="${tx}" opacity="${opacity}" />`
        );
      } else if (s.kind === 'line') {
        elements.push(
          `<line x1="0" y1="0" x2="${s.width}" y2="${s.height}" stroke="${stroke}" stroke-width="${s.strokeWidth}" transform="${tx}" opacity="${opacity}" />`
        );
      } else {
        elements.push(
          `<rect width="${s.width}" height="${s.height}" rx="${s.kind === 'rounded-rect' ? s.cornerRadius : 0}" fill="${fill}" stroke="${stroke}" stroke-width="${s.strokeWidth}" transform="${tx}" opacity="${opacity}" />`
        );
      }
    } else if (layer.type === 'text' && layer.text) {
      const t = layer.text;
      const rawText = t.allCaps ? t.text.toUpperCase() : t.text;
      const lines = rawText.split('\n');
      const lineStep = t.fontSize * (t.lineHeight || 1.2);
      const textAnchor = t.align === 'center' ? 'middle' : t.align === 'right' ? 'end' : 'start';
      const fontStyleAttr = t.italic ? ' font-style="italic"' : '';
      const textDeco = [t.underline ? 'underline' : '', t.strikethrough ? 'line-through' : ''].filter(Boolean).join(' ');
      const textDecoAttr = textDeco ? ` text-decoration="${textDeco}"` : '';
      const inner =
        lines.length === 1
          ? escapeXmlText(lines[0])
          : lines
              .map((line, i) => `<tspan x="0" dy="${i === 0 ? 0 : lineStep}">${escapeXmlText(line)}</tspan>`)
              .join('');
      elements.push(
        `<text x="0" y="${t.fontSize}" font-family="${escapeXmlAttr(t.fontFamily)}" font-size="${t.fontSize}" font-weight="${escapeXmlAttr(String(t.fontWeight))}"${fontStyleAttr}${textDecoAttr} text-anchor="${textAnchor}" fill="${escapeXmlAttr(t.color)}" transform="${tx}" opacity="${opacity}">${inner}</text>`
      );
    } else if (layer.pixels) {
      const logicalW = layer.tiledSource?.origWidth || layer.logicalWidth || layer.pixels.width;
      const logicalH = layer.tiledSource?.origHeight || layer.logicalHeight || layer.pixels.height;
      const srcW = layer.pixels.width;
      const srcH = layer.pixels.height;
      if (typeof document === 'undefined') {
        const b64 = bufferToBase64({ width: srcW, height: srcH, data: layer.pixels.data }).dataBase64;
        elements.push(
          `<image href="data:application/octet-stream;base64,${b64}" data-raw-rgba="1" width="${logicalW}" height="${logicalH}" transform="${tx}" opacity="${opacity}" />`
        );
      } else {
        const maxEmbedDim = 4096;
        const embedScale = Math.max(srcW, srcH) > maxEmbedDim ? maxEmbedDim / Math.max(srcW, srcH) : 1;
        const c = document.createElement('canvas');
        let tmp: HTMLCanvasElement | null = null;
        try {
          if (embedScale < 1) {
            tmp = document.createElement('canvas');
            tmp.width = srcW;
            tmp.height = srcH;
            tmp.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(layer.pixels.data), srcW, srcH), 0, 0);
            c.width = Math.max(1, Math.round(srcW * embedScale));
            c.height = Math.max(1, Math.round(srcH * embedScale));
            const eCtx = c.getContext('2d')!;
            eCtx.imageSmoothingEnabled = true;
            eCtx.imageSmoothingQuality = 'high';
            eCtx.drawImage(tmp, 0, 0, c.width, c.height);
          } else {
            c.width = srcW;
            c.height = srcH;
            c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(layer.pixels.data), srcW, srcH), 0, 0);
          }
          elements.push(
            `<image href="${c.toDataURL('image/png')}" width="${logicalW}" height="${logicalH}" transform="${tx}" opacity="${opacity}" />`
          );
        } finally {
          if (tmp) {
            tmp.width = 0;
            tmp.height = 0;
          }
          c.width = 0;
          c.height = 0;
        }
      }
    }
  }

  for (const vp of doc.paths) {
    if (!vp.points || vp.points.length < 2) continue;
    const dAttr = buildVectorPathSvgD(vp);
    elements.push(`<path id="${escapeXmlAttr(vp.id)}" d="${dAttr}" fill="none" stroke="none" data-name="${escapeXmlAttr(vp.name)}" />`);
  }

  const defsBlock = defs.length > 0 ? `<defs>\n${defs.join('\n')}\n</defs>\n` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${doc.width}" height="${doc.height}" viewBox="0 0 ${doc.width} ${doc.height}" data-dpi="${safeDpi}" data-physical-in="${physInW}x${physInH}" data-color-profile="${escapeXmlAttr(doc.colorProfile)}">\n<title>${escapeXmlText(doc.name)}</title>\n<desc>${doc.width}x${doc.height} px @ ${safeDpi} DPI (${physInW}x${physInH} in)</desc>\n${defsBlock}${elements.join('\n')}\n</svg>`;
}

export function exportDocumentToPdfBlob(
  doc: DocumentState,
  options: { unmerged?: boolean; separatePages?: boolean; quality?: number; embedLayers?: boolean } = {}
): Blob {
  const orientation = doc.width >= doc.height ? 'landscape' : 'portrait';
  // PDF 1.7 limits page dimensions to 14,400 pt (200 in). Scale page box cleanly when exceeded.
  const MAX_PDF_PX = 14_400;
  const pdfScale = Math.max(doc.width, doc.height) > MAX_PDF_PX ? MAX_PDF_PX / Math.max(doc.width, doc.height) : 1;
  const pdfW = Math.max(16, Math.round(doc.width * pdfScale));
  const pdfH = Math.max(16, Math.round(doc.height * pdfScale));
  const rasterMaxDim = 4096;
  const rasterScale = Math.max(doc.width, doc.height) > rasterMaxDim ? rasterMaxDim / Math.max(doc.width, doc.height) : 1;
  const rasterW = Math.max(16, Math.round(doc.width * rasterScale));
  const rasterH = Math.max(16, Math.round(doc.height * rasterScale));

  const pdf = new jsPDF({
    orientation,
    unit: 'px',
    format: [pdfW, pdfH],
    compress: true,
  });
  const safeDpi = clampDpi(doc.dpi || 72);
  pdf.setProperties({
    title: doc.name,
    subject: `${doc.width}x${doc.height} px @ ${safeDpi} DPI (${(doc.width / safeDpi).toFixed(2)}x${(doc.height / safeDpi).toFixed(2)} in)`,
    creator: 'Photoshop D',
  });
  const finalize = (): Blob => {
    if (!options.embedLayers) return pdf.output('blob');
    // Skip huge inline JSON embedding when doc exceeds safe memory
    try {
      const rawBytes = new Uint8Array(pdf.output('arraybuffer'));
      const embedded = embedLayersIntoPdfBytes(rawBytes, serializeDocumentInternal(doc, false));
      return new Blob([new Uint8Array(embedded)], { type: 'application/pdf' });
    } catch {
      return pdf.output('blob');
    }
  };

  if (options.unmerged) {
    const groupMap = new Map<string, Layer>();
    for (const l of doc.layers) {
      if (l.type === 'group') groupMap.set(l.id, l);
    }
    const visibleLayers = doc.layers.filter((l) => {
      if (!l.visible || l.type === 'group' || l.type === 'adjustment') return false;
      if (l.parentId) {
        const p = groupMap.get(l.parentId);
        if (p && !p.visible) return false;
      }
      return true;
    });

    if (visibleLayers.length === 0) {
      const canvas = document.createElement('canvas');
      try {
        canvas.width = rasterW;
        canvas.height = rasterH;
        renderDocumentToCanvas(doc, canvas, { previewScale: rasterScale });
        pdf.addImage(canvas.toDataURL('image/png'), 'PNG', 0, 0, pdfW, pdfH);
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
      return finalize();
    }

    visibleLayers.forEach((layer, idx) => {
      if (options.separatePages && idx > 0) {
        pdf.addPage([pdfW, pdfH], orientation);
      }
      if (
        !options.separatePages &&
        layer.type === 'text' &&
        layer.text &&
        (!layer.text.warp || layer.text.warp === 'none') &&
        layer.text.orientation !== 'vertical' &&
        layer.transform.rotation === 0 &&
        layer.transform.skewX === 0 &&
        layer.transform.skewY === 0
      ) {
        // Keep unwarped horizontal text unmerged & selectable as real PDF text
        const t = layer.text;
        const hex = t.color.replace('#', '');
        const r = parseInt(hex.slice(0, 2) || '00', 16) || 0;
        const g = parseInt(hex.slice(2, 4) || '00', 16) || 0;
        const b = parseInt(hex.slice(4, 6) || '00', 16) || 0;
        pdf.setTextColor(r, g, b);
        pdf.setFontSize(Math.max(4, t.fontSize * Math.abs(layer.transform.scaleY || 1) * pdfScale));
        const lines = (t.allCaps ? t.text.toUpperCase() : t.text).split('\n');
        const lineStep = t.fontSize * (t.lineHeight || 1.2) * Math.abs(layer.transform.scaleY || 1) * pdfScale;
        lines.forEach((line, li) => {
          pdf.text(line, layer.transform.x * pdfScale, (layer.transform.y + t.fontSize * 0.85) * pdfScale + li * lineStep, {
            align: t.align === 'center' ? 'center' : t.align === 'right' ? 'right' : 'left',
          });
        });
      } else if (
        !options.separatePages &&
        layer.type === 'shape' &&
        layer.shape &&
        (!layer.shape.points || layer.shape.points.length === 0) &&
        ['rectangle', 'rounded-rect', 'ellipse', 'line'].includes(layer.shape.kind) &&
        layer.transform.rotation === 0 &&
        layer.transform.skewX === 0 &&
        layer.transform.skewY === 0 &&
        !layer.mask &&
        (!layer.vectorMask || layer.vectorMask.length < 3) &&
        !hasActiveLayerStyles(layer.styles)
      ) {
        const s = layer.shape;
        const sx = Math.max(0.01, Math.abs(layer.transform.scaleX || 1));
        const sy = Math.max(0.01, Math.abs(layer.transform.scaleY || 1));
        const x = layer.transform.x * pdfScale;
        const y = layer.transform.y * pdfScale;
        const w = s.width * sx * pdfScale;
        const h = s.height * sy * pdfScale;
        const parseHex = (hex: string): [number, number, number] => {
          const clean = (hex || '#000000').replace('#', '');
          return [
            parseInt(clean.slice(0, 2) || '00', 16) || 0,
            parseInt(clean.slice(2, 4) || '00', 16) || 0,
            parseInt(clean.slice(4, 6) || '00', 16) || 0,
          ];
        };
        const [fr, fg, fb] = parseHex(s.fillColor);
        const [sr, sg, sb] = parseHex(s.strokeColor);
        const hasFill = s.kind !== 'line' && s.fillOpacity > 0 && layer.opacity > 0 && layer.fillOpacity > 0;
        const hasStroke = s.strokeWidth > 0 && layer.opacity > 0;
        pdf.setFillColor(fr, fg, fb);
        pdf.setDrawColor(sr, sg, sb);
        pdf.setLineWidth(Math.max(0.25, s.strokeWidth * pdfScale));
        const drawStyle = hasFill && hasStroke ? 'FD' : hasFill ? 'F' : hasStroke ? 'S' : '';
        if (s.kind === 'line') {
          if (hasStroke) pdf.line(x, y, x + w, y + h);
        } else if (drawStyle) {
          if (s.kind === 'rectangle') {
            pdf.rect(x, y, w, h, drawStyle);
          } else if (s.kind === 'rounded-rect') {
            const rad = Math.min(s.cornerRadius * Math.min(sx, sy) * pdfScale, Math.abs(w) / 2, Math.abs(h) / 2);
            pdf.roundedRect(x, y, w, h, rad, rad, drawStyle);
          } else if (s.kind === 'ellipse') {
            pdf.ellipse(x + w / 2, y + h / 2, Math.abs(w) / 2, Math.abs(h) / 2, drawStyle);
          }
        }
      } else {
        const layerCanvas = document.createElement('canvas');
        layerCanvas.width = rasterW;
        layerCanvas.height = rasterH;
        renderDocumentToCanvas(
          {
            ...doc,
            layers: [{ ...layer, clippingMask: false }],
          },
          layerCanvas,
          { skipColorMode: true, previewScale: rasterScale }
        );
        pdf.addImage(layerCanvas.toDataURL('image/png'), 'PNG', 0, 0, pdfW, pdfH);
        layerCanvas.width = 0;
        layerCanvas.height = 0;
      }
    });

    return finalize();
  }

  const canvas = document.createElement('canvas');
  canvas.width = rasterW;
  canvas.height = rasterH;
  renderDocumentToCanvas(doc, canvas, { previewScale: rasterScale });
  const q = Math.max(0.4, Math.min(1, options.quality ?? 0.94));
  const dataUrl = q >= 0.98 ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', q);
  pdf.addImage(dataUrl, q >= 0.98 ? 'PNG' : 'JPEG', 0, 0, pdfW, pdfH);
  canvas.width = 0;
  canvas.height = 0;
  return finalize();
}

export async function exportDocumentAsBlob(
  doc: DocumentState,
  format: ExportFormat,
  qualityOrOptions: number | ExportOptions = 0.92
): Promise<{ blob: Blob; extension: string; warnings: string[] }> {
  const opts: ExportOptions =
    typeof qualityOrOptions === 'number' ? { quality: qualityOrOptions } : qualityOrOptions;
  const quality = opts.quality ?? 0.92;
  const includeLayers = opts.includeLayers ?? true;
  const includeAlpha = opts.includeAlpha ?? true;
  const warnings = getExportCompatibilityWarnings(doc, format, includeLayers);

  const task = backgroundTaskManager.startTask('export', `Exporting ${doc.name} (${format.toUpperCase()})`, {
    cancellable: true,
  });

  try {
    if (format === 'psdl') {
      const { blob } = await exportTiledProjectToBlob(doc, { taskHandle: task });
      task.complete(`Exported ${doc.layers.length} tiled layers`);
      return { blob, extension: 'psdl', warnings };
    }
    if (format === 'psd_d') {
      const json = serializeNativeProject(doc);
      task.complete('Native project serialized');
      return { blob: new Blob([json], { type: 'application/json' }), extension: 'psd_d', warnings };
    }
    if (format === 'svg') {
      const svg = exportDocumentToSvg(doc);
      task.complete('Vector SVG generated');
      return { blob: new Blob([svg], { type: 'image/svg+xml' }), extension: 'svg', warnings };
    }
    if (format === 'pdf') {
      const blob = exportDocumentToPdfBlob(doc, { unmerged: includeLayers, embedLayers: includeLayers, quality });
      task.complete('PDF exported');
      return { blob, extension: 'pdf', warnings };
    }
    if (format === 'pdf-unmerged') {
      const blob = exportDocumentToPdfBlob(doc, {
        unmerged: includeLayers,
        embedLayers: includeLayers,
        separatePages: Boolean(opts.separatePdfPages),
        quality,
      });
      task.complete('Unmerged PDF exported');
      return { blob, extension: 'pdf', warnings };
    }
    if (format === 'psd' || format === 'psb') {
      const bytes = exportDocumentToPsd(doc, includeLayers, format === 'psb', {
        embedXmp: opts.embedXmpInPsd,
        exportNativeLayers: opts.exportPsdNativeLayers,
        compression: opts.psdCompression,
        generateThumbnail: opts.generateThumbnail,
      });
      task.complete(`${format.toUpperCase()} binary packaged`);
      return {
        blob: new Blob([new Uint8Array(bytes)], { type: 'application/octet-stream' }),
        extension: format,
        warnings,
      };
    }

    const limits = detectBrowserCanvasLimits();
    const pixels = doc.width * doc.height;
    const hasTiledSource = doc.layers.some((l) => l.visible && Boolean(l.tiledSource && !l.tiledSource.editsApplied));
    const needsStripStreaming =
      doc.width > Math.min(4096, limits.maxDim, BROWSER_SINGLE_CANVAS_MAX_DIM) ||
      doc.height > Math.min(4096, limits.maxDim, BROWSER_SINGLE_CANVAS_MAX_DIM) ||
      pixels > Math.min(8_388_608, limits.maxPixels, BROWSER_SINGLE_CANVAS_MAX_PIXELS) ||
      hasTiledSource;

    if (
      needsStripStreaming &&
      (format === 'png' || format === 'jpg' || format === 'webp' || format === 'tiff' || format === 'bigtiff')
    ) {
      const { exportDocumentInStrips } = await import('./tiledExporter');
      const res = await exportDocumentInStrips(doc, format, {
        quality,
        includeAlpha,
        includeLayers,
        maxTileDim: opts.maxTileDim ?? 4096,
        preferStreaming: opts.preferStreaming ?? true,
        embeddedLayersJson:
          includeLayers && (format === 'tiff' || format === 'bigtiff')
            ? serializeDocumentInternal(doc, false)
            : undefined,
        onProgress: (p) => task.update({ progress: p.pct, detail: p.label }),
        isCancelled: () => task.isCancelled(),
      });
      if (res.cancelled) {
        backgroundTaskManager.cancelTask(task.id);
        throw new Error(`${format.toUpperCase()} export cancelled`);
      }
      if (!res.blob) {
        throw new Error(
          `${doc.width.toLocaleString()} × ${doc.height.toLocaleString()} px ${format.toUpperCase()} requires tiled strip output or disk streaming.`
        );
      }
      task.complete(res.verificationMessage || `${res.extension.toUpperCase()} streamed & verified`);
      return { blob: res.blob, extension: res.extension, warnings };
    }

    if (format === 'bmp' && (doc.width > limits.maxDim || doc.height > limits.maxDim || pixels > limits.maxPixels)) {
      if (pixels > 250_000_000) {
        throw new Error('BMP exceeds practical browser single-file memory; use Streaming PNG, TIFF, or BigTIFF.');
      }
      const rawData = renderDocRegionToUint8Clamped(doc, 0, 0, doc.width, doc.height);
      const bmp = encodeBMP({ width: doc.width, height: doc.height, data: rawData });
      task.complete('BMP exported (tiled strip composite)');
      return { blob: new Blob([new Uint8Array(bmp)], { type: 'image/bmp' }), extension: 'bmp', warnings };
    }

    const canvas = document.createElement('canvas');
    try {
      renderDocumentToCanvas(doc, canvas);
      const ctx = canvas.getContext('2d')!;
      if (!includeAlpha || format === 'jpg') {
        ctx.save();
        ctx.globalCompositeOperation = 'destination-over';
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, doc.width, doc.height);
        ctx.restore();
      }
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);

      if (format === 'bmp') {
        const bmp = encodeBMP({ width: canvas.width, height: canvas.height, data: imgData.data });
        task.complete('BMP exported');
        return { blob: new Blob([new Uint8Array(bmp)], { type: 'image/bmp' }), extension: 'bmp', warnings };
      }
      if (format === 'bigtiff') {
        const embeddedJson = includeLayers ? serializeDocumentInternal(doc, false) : undefined;
        const btf = encodeBigTiff(
          { width: canvas.width, height: canvas.height, data: imgData.data },
          { tileSize: 256, embeddedLayersJson: embeddedJson }
        );
        task.complete('BigTIFF (64-bit tiled) exported');
        return { blob: new Blob([new Uint8Array(btf)], { type: 'image/tiff' }), extension: 'btf', warnings };
      }
      if (format === 'tiff') {
        const embeddedJson = includeLayers ? serializeDocumentInternal(doc, false) : undefined;
        const iccProfileBytes = doc.iccProfileBytesBase64 ? base64ToBytes(doc.iccProfileBytesBase64) : undefined;
        const tiff = encodeTIFF(
          { width: canvas.width, height: canvas.height, data: imgData.data },
          embeddedJson,
          { dpi: doc.dpi || 72, iccProfileBytes }
        );
        task.complete('TIFF exported');
        return { blob: new Blob([new Uint8Array(tiff)], { type: 'image/tiff' }), extension: 'tiff', warnings };
      }

      const mime = format === 'jpg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error('Canvas export failed'))),
          mime,
          quality
        );
      });
      task.complete(`${format.toUpperCase()} exported`);
      return { blob, extension: format, warnings };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
      clearAllMemoryPools();
    }
  } catch (err) {
    task.fail(err instanceof Error ? err.message : 'Export failed');
    throw err;
  }
}
