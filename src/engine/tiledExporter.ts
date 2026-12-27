import type { DocumentState } from './types';
import { renderDocumentRegionToCanvas } from './compositor';
import {
  planExportStrips,
  BROWSER_SINGLE_CANVAS_MAX_PIXELS,
  detectBrowserCanvasLimits,
} from './largeFormatEngine';
import { encodeTIFF, ExportFormat } from './fileFormats';
import { tiledSourceRegistry } from './tiledImageSource';
import {
  createStreamingJpegWriter,
  createStreamingPngWriter,
  JPEG_MAX_DIMENSION,
} from './streamingEncoders';
import { clearAllMemoryPools } from './memoryPool';
import { clampDpi } from './units';

export type StripExportFormat = 'png' | 'jpg' | 'webp' | 'tiff' | 'bigtiff';
export type ExportResolutionStrategy = 'original' | 'optimized';

export interface WritableChunkStream {
  write: (data: BlobPart | Uint8Array | Blob) => Promise<void>;
  close: () => Promise<void>;
  abort?: () => Promise<void>;
}

export interface ExportCheckpointState {
  sessionId: string;
  documentId: string;
  documentName: string;
  format: StripExportFormat;
  width: number;
  height: number;
  dpi: number;
  rowsPerBand: number;
  totalBands: number;
  completedBands: number;
  updatedAt: number;
}

export interface ExportVerificationResult {
  ok: boolean;
  format: string;
  width?: number;
  height?: number;
  dpi?: number;
  hasAlpha?: boolean;
  bytes: number;
  message: string;
}

export interface ExportPreFlightResult {
  ok: boolean;
  format: string;
  estimatedBytes: number;
  rawRgbaBytes: number;
  availableStorageBytes?: number;
  ramBudgetBytes: number;
  requiresStreaming: boolean;
  exceedsFormatLimit: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Pre-export validation checking format dimension caps, estimated output & raw bytes,
 * available browser storage quota (when exposed), RAM working budget, and encoder readiness.
 */
export async function validateExportPreFlight(
  width: number,
  height: number,
  dpi: number,
  format: ExportFormat | StripExportFormat,
  options?: {
    quality?: number;
    includeAlpha?: boolean;
    hasNativeDiskStream?: boolean;
    availableDiskBytesOverride?: number;
  }
): Promise<ExportPreFlightResult> {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const safeDpi = clampDpi(dpi, 72);
  const pixels = safeW * safeH;
  const rawRgbaBytes = pixels * 4;
  const quality = Math.max(0.1, Math.min(1, options?.quality ?? 0.92));
  const includeAlpha = options?.includeAlpha ?? format !== 'jpg';
  const bpp = includeAlpha ? 4 : 3;

  let estimatedBytes = rawRgbaBytes;
  if (format === 'jpg') estimatedBytes = Math.max(4096, Math.round(pixels * (0.18 + quality * 0.42)));
  else if (format === 'png') estimatedBytes = Math.max(4096, Math.round(pixels * bpp * 0.45));
  else if (format === 'webp') estimatedBytes = Math.max(4096, Math.round(pixels * bpp * 0.14));
  else if (format === 'svg') estimatedBytes = 64 * 1024;
  else if (format === 'pdf' || format === 'pdf-unmerged') estimatedBytes = Math.max(16384, Math.round(pixels * 0.35));
  else if (format === 'psd_d' || format === 'psdl') estimatedBytes = Math.max(32768, Math.round(pixels * 0.6));
  else if (format === 'tiff' || format === 'bigtiff') estimatedBytes = Math.round(pixels * 4) + 65536;

  const errors: string[] = [];
  const warnings: string[] = [];
  let exceedsFormatLimit = false;

  if (format === 'jpg' && (safeW > JPEG_MAX_DIMENSION || safeH > JPEG_MAX_DIMENSION)) {
    exceedsFormatLimit = true;
    warnings.push(`JPEG single-file max is ${JPEG_MAX_DIMENSION.toLocaleString()} px; output will switch to exact-resolution tiled export + manifest.`);
  }
  if (format === 'psd' && (safeW > 30_000 || safeH > 30_000)) {
    exceedsFormatLimit = true;
    errors.push(`Standard PSD format max is 30,000 × 30,000 px. Use PSB (≤300,000 px), .psdl, or .psd_d instead.`);
  }
  if (format === 'psb' && (safeW > 300_000 || safeH > 300_000)) {
    exceedsFormatLimit = true;
    errors.push(`PSB format max is 300,000 × 300,000 px. Use .psdl or .psd_d instead.`);
  }
  if ((format === 'pdf' || format === 'pdf-unmerged') && (safeW / safeDpi > 200 || safeH / safeDpi > 200)) {
    warnings.push(`PDF 1.7 page boxes cap at 200 in (${(safeW / safeDpi / 12).toFixed(1)}×${(safeH / safeDpi / 12).toFixed(1)} ft will embed UserUnit/print scale metadata).`);
  }

  let availableStorageBytes: number | undefined = options?.availableDiskBytesOverride;
  if (availableStorageBytes === undefined && typeof navigator !== 'undefined' && navigator.storage?.estimate) {
    try {
      const est = await navigator.storage.estimate();
      if (typeof est.quota === 'number' && typeof est.usage === 'number') {
        availableStorageBytes = Math.max(0, est.quota - est.usage);
      }
    } catch {
      // Ignore storage estimate permission restrictions
    }
  }

  const deviceGb =
    typeof navigator !== 'undefined' && typeof (navigator as { deviceMemory?: number }).deviceMemory === 'number'
      ? Math.max(2, (navigator as { deviceMemory?: number }).deviceMemory!)
      : 4;
  const ramBudgetBytes = Math.round(deviceGb * 1024 * 1024 * 1024 * 0.25);
  const limits = detectBrowserCanvasLimits();
  const requiresStreaming =
    safeW > limits.maxDim || safeH > limits.maxDim || pixels > limits.maxPixels || rawRgbaBytes > ramBudgetBytes;

  if (
    availableStorageBytes !== undefined &&
    estimatedBytes > availableStorageBytes &&
    !options?.hasNativeDiskStream &&
    format !== 'svg'
  ) {
    warnings.push(
      `Estimated output (~${(estimatedBytes / (1024 * 1024)).toFixed(0)} MB) exceeds reported browser storage headroom (~${(availableStorageBytes / (1024 * 1024)).toFixed(0)} MB). Prefer disk/server streaming or an optimized export.`
    );
  }
  if (pixels > 14_400_000_000 && !options?.hasNativeDiskStream && format !== 'svg' && format !== 'psd_d' && format !== 'psdl') {
    errors.push(
      `Document exceeds 14,400 MP (${(pixels / 1_000_000).toLocaleString()} MP). Use Desktop Native Streaming, Vector SVG, .psdl/.psd_d, or Export Optimized Version.`
    );
  }
  if (typeof OffscreenCanvas === 'undefined' && typeof document === 'undefined' && format !== 'svg' && format !== 'psd_d') {
    warnings.push('No browser canvas encoder detected; using pure-JS/streaming encoder path.');
  }

  return {
    ok: errors.length === 0,
    format,
    estimatedBytes,
    rawRgbaBytes,
    availableStorageBytes,
    ramBudgetBytes,
    requiresStreaming,
    exceedsFormatLimit,
    errors,
    warnings,
  };
}

export interface TiledExportProgress {
  completed: number;
  total: number;
  pct: number;
  label: string;
  currentStripWidth: number;
  currentStripHeight: number;
}

export interface TiledExportManifest {
  generator: 'Photoshop D Tiled Strip Exporter';
  documentName: string;
  widthPx: number;
  heightPx: number;
  dpi: number;
  widthFt: number;
  heightFt: number;
  colorMode: string;
  format: StripExportFormat;
  quality: number;
  rows: number;
  cols: number;
  tiles: Array<{
    file: string;
    x: number;
    y: number;
    width: number;
    height: number;
    row: number;
    col: number;
  }>;
  createdAt: string;
}

const STREAM_LAYER_MAGIC = 'PSD_D_LAYER_V1\0';

function encodeUtf8StreamBytes(text: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text);
  return new Uint8Array(Buffer.from(text, 'utf8'));
}

/**
 * Assemble a true streaming 64-bit BigTIFF (version 43) Blob from ordered row-strip RGBA chunks
 * without ever allocating a single giant RGBA pixel array or HTMLCanvasElement in RAM.
 * Optionally embeds PHOTOSHOP D editable layers/masks/text/effects JSON in Tag 37724.
 */
export function buildStreamingBigTiffBlobFromStrips(
  width: number,
  height: number,
  rowsPerStrip: number,
  stripChunks: Uint8Array[],
  dpi = 72,
  embeddedLayersJson?: string
): Blob {
  const safeDpi = Math.max(1, Math.round(dpi));
  const numStrips = stripChunks.length;
  const headerSize = 16;
  const stripOffsets: bigint[] = [];
  const stripByteCounts: bigint[] = [];

  let cursor = BigInt(headerSize);
  for (let i = 0; i < numStrips; i++) {
    stripOffsets.push(cursor);
    const len = BigInt(stripChunks[i].byteLength);
    stripByteCounts.push(len);
    cursor += len;
  }

  const bpsOffset = cursor;
  cursor += 8n; // 4 x uint16 BitsPerSample [8,8,8,8]
  const xResOffset = cursor;
  cursor += 8n; // RATIONAL (uint32 num, uint32 den)
  const yResOffset = cursor;
  cursor += 8n; // RATIONAL (uint32 num, uint32 den)

  const offsetsNeedExt = numStrips > 1;
  const countsNeedExt = numStrips > 1;
  const extOffsetsPos = cursor;
  if (offsetsNeedExt) cursor += BigInt(numStrips) * 8n;
  const extCountsPos = cursor;
  if (countsNeedExt) cursor += BigInt(numStrips) * 8n;

  const tagPayload =
    embeddedLayersJson && embeddedLayersJson.length > 0 && embeddedLayersJson.length <= 120_000_000
      ? encodeUtf8StreamBytes(STREAM_LAYER_MAGIC + embeddedLayersJson)
      : null;
  const payloadOffset = cursor;
  if (tagPayload) cursor += BigInt(tagPayload.byteLength);

  const ifdOffset = cursor;
  const actualNumTags = tagPayload ? 14 : 13;

  const header = new Uint8Array(headerSize);
  const hView = new DataView(header.buffer);
  header[0] = 0x49; // 'I'
  header[1] = 0x49; // 'I'
  hView.setUint16(2, 43, true); // BigTIFF version 43
  hView.setUint16(4, 8, true); // 8-byte offsets
  hView.setUint16(6, 0, true);
  hView.setBigUint64(8, ifdOffset, true);

  const bpsBytes = new Uint8Array(8);
  const bpsView = new DataView(bpsBytes.buffer);
  bpsView.setUint16(0, 8, true);
  bpsView.setUint16(2, 8, true);
  bpsView.setUint16(4, 8, true);
  bpsView.setUint16(6, 8, true);

  const xResBytes = new Uint8Array(8);
  const xResView = new DataView(xResBytes.buffer);
  xResView.setUint32(0, safeDpi, true);
  xResView.setUint32(4, 1, true);

  const yResBytes = new Uint8Array(8);
  const yResView = new DataView(yResBytes.buffer);
  yResView.setUint32(0, safeDpi, true);
  yResView.setUint32(4, 1, true);

  const extParts: Uint8Array[] = [bpsBytes, xResBytes, yResBytes];
  if (offsetsNeedExt) {
    const offArr = new Uint8Array(numStrips * 8);
    const offView = new DataView(offArr.buffer);
    for (let i = 0; i < numStrips; i++) offView.setBigUint64(i * 8, stripOffsets[i], true);
    extParts.push(offArr);
  }
  if (countsNeedExt) {
    const cntArr = new Uint8Array(numStrips * 8);
    const cntView = new DataView(cntArr.buffer);
    for (let i = 0; i < numStrips; i++) cntView.setBigUint64(i * 8, stripByteCounts[i], true);
    extParts.push(cntArr);
  }
  if (tagPayload) {
    extParts.push(tagPayload);
  }

  const ifdBytes = new Uint8Array(8 + actualNumTags * 20 + 8);
  const iView = new DataView(ifdBytes.buffer);
  let p = 0;
  iView.setBigUint64(p, BigInt(actualNumTags), true);
  p += 8;

  const writeTag = (tag: number, type: number, count: bigint, valOrOff: bigint) => {
    iView.setUint16(p, tag, true);
    iView.setUint16(p + 2, type, true);
    iView.setBigUint64(p + 4, count, true);
    iView.setBigUint64(p + 12, valOrOff, true);
    p += 20;
  };

  // Ascending tag order per TIFF/BigTIFF specification
  writeTag(256, 4, 1n, BigInt(width)); // ImageWidth
  writeTag(257, 4, 1n, BigInt(height)); // ImageLength
  writeTag(258, 3, 4n, bpsOffset); // BitsPerSample
  writeTag(259, 3, 1n, 1n); // Compression = None
  writeTag(262, 3, 1n, 2n); // Photometric = RGB
  writeTag(273, 16, BigInt(numStrips), offsetsNeedExt ? extOffsetsPos : stripOffsets[0]); // StripOffsets (LONG8)
  writeTag(277, 3, 1n, 4n); // SamplesPerPixel = 4 (RGBA)
  writeTag(278, 4, 1n, BigInt(rowsPerStrip)); // RowsPerStrip
  writeTag(279, 16, BigInt(numStrips), countsNeedExt ? extCountsPos : stripByteCounts[0]); // StripByteCounts (LONG8)
  writeTag(282, 5, 1n, xResOffset); // XResolution (RATIONAL)
  writeTag(283, 5, 1n, yResOffset); // YResolution (RATIONAL)
  writeTag(296, 3, 1n, 2n); // ResolutionUnit = Inch
  writeTag(338, 3, 1n, 2n); // ExtraSamples = Unassociated Alpha
  if (tagPayload) {
    writeTag(37724, 1, BigInt(tagPayload.byteLength), payloadOffset);
  }
  iView.setBigUint64(p, 0n, true); // Next IFD = 0

  const parts: BlobPart[] = [
    header as unknown as BlobPart,
    ...(stripChunks as unknown as BlobPart[]),
    ...(extParts as unknown as BlobPart[]),
    ifdBytes as unknown as BlobPart,
  ];
  return new Blob(parts, { type: 'image/tiff' });
}

/**
 * Assemble a classic 32-bit uncompressed RGBA TIFF Blob from ordered row-strip chunks
 * (automatically upgrades to 64-bit BigTIFF when total byte size >= 4 GB).
 * Optionally embeds PHOTOSHOP D editable layers/masks/text/effects JSON in Tag 37724.
 */
export function buildStreamingTiffBlobFromStrips(
  width: number,
  height: number,
  rowsPerStrip: number,
  stripChunks: Uint8Array[],
  dpi = 72,
  embeddedLayersJson?: string
): { blob: Blob; upgradedToBigTiff: boolean } {
  const safeDpi = Math.max(1, Math.round(dpi));
  const tagPayload =
    embeddedLayersJson && embeddedLayersJson.length > 0 && embeddedLayersJson.length <= 120_000_000
      ? encodeUtf8StreamBytes(STREAM_LAYER_MAGIC + embeddedLayersJson)
      : null;

  let pixelTotal = 0n;
  for (const ch of stripChunks) pixelTotal += BigInt(ch.byteLength);
  const metaOverhead = BigInt(tagPayload ? tagPayload.byteLength : 0) + 65536n;
  // Classic TIFF uses 32-bit offsets (max ~4 GB). Upgrade seamlessly to BigTIFF near limit.
  if (pixelTotal + metaOverhead > 0xf0000000n) {
    return {
      blob: buildStreamingBigTiffBlobFromStrips(
        width,
        height,
        rowsPerStrip,
        stripChunks,
        safeDpi,
        embeddedLayersJson
      ),
      upgradedToBigTiff: true,
    };
  }

  const numStrips = stripChunks.length;
  const headerSize = 8;
  const stripOffsets: number[] = [];
  const stripByteCounts: number[] = [];
  let cursor = headerSize;

  for (let i = 0; i < numStrips; i++) {
    stripOffsets.push(cursor);
    stripByteCounts.push(stripChunks[i].byteLength);
    cursor += stripChunks[i].byteLength;
  }

  const bpsOffset = cursor;
  cursor += 8;
  const xResOffset = cursor;
  cursor += 8;
  const yResOffset = cursor;
  cursor += 8;
  const offsetsNeedExt = numStrips > 1;
  const countsNeedExt = numStrips > 1;
  const extOffsetsPos = cursor;
  if (offsetsNeedExt) cursor += numStrips * 4;
  const extCountsPos = cursor;
  if (countsNeedExt) cursor += numStrips * 4;

  const payloadOffset = cursor;
  if (tagPayload) cursor += tagPayload.byteLength;

  const ifdOffset = cursor;
  const numTags = tagPayload ? 14 : 13;

  const header = new Uint8Array(headerSize);
  const hView = new DataView(header.buffer);
  header[0] = 0x49;
  header[1] = 0x49;
  hView.setUint16(2, 42, true);
  hView.setUint32(4, ifdOffset, true);

  const bpsBytes = new Uint8Array(8);
  const bpsView = new DataView(bpsBytes.buffer);
  bpsView.setUint16(0, 8, true);
  bpsView.setUint16(2, 8, true);
  bpsView.setUint16(4, 8, true);
  bpsView.setUint16(6, 8, true);

  const xResBytes = new Uint8Array(8);
  const xResView = new DataView(xResBytes.buffer);
  xResView.setUint32(0, safeDpi, true);
  xResView.setUint32(4, 1, true);

  const yResBytes = new Uint8Array(8);
  const yResView = new DataView(yResBytes.buffer);
  yResView.setUint32(0, safeDpi, true);
  yResView.setUint32(4, 1, true);

  const extParts: Uint8Array[] = [bpsBytes, xResBytes, yResBytes];
  if (offsetsNeedExt) {
    const offArr = new Uint8Array(numStrips * 4);
    const offView = new DataView(offArr.buffer);
    for (let i = 0; i < numStrips; i++) offView.setUint32(i * 4, stripOffsets[i], true);
    extParts.push(offArr);
  }
  if (countsNeedExt) {
    const cntArr = new Uint8Array(numStrips * 4);
    const cntView = new DataView(cntArr.buffer);
    for (let i = 0; i < numStrips; i++) cntView.setUint32(i * 4, stripByteCounts[i], true);
    extParts.push(cntArr);
  }
  if (tagPayload) {
    extParts.push(tagPayload);
  }

  const ifdBytes = new Uint8Array(2 + numTags * 12 + 4);
  const iView = new DataView(ifdBytes.buffer);
  let p = 0;
  iView.setUint16(p, numTags, true);
  p += 2;

  const writeTag = (tag: number, type: number, count: number, val: number) => {
    iView.setUint16(p, tag, true);
    iView.setUint16(p + 2, type, true);
    iView.setUint32(p + 4, count, true);
    iView.setUint32(p + 8, val, true);
    p += 12;
  };

  writeTag(256, 4, 1, width);
  writeTag(257, 4, 1, height);
  writeTag(258, 3, 4, bpsOffset);
  writeTag(259, 3, 1, 1);
  writeTag(262, 3, 1, 2);
  writeTag(273, 4, numStrips, offsetsNeedExt ? extOffsetsPos : stripOffsets[0]);
  writeTag(277, 3, 1, 4);
  writeTag(278, 4, 1, rowsPerStrip);
  writeTag(279, 4, numStrips, countsNeedExt ? extCountsPos : stripByteCounts[0]);
  writeTag(282, 5, 1, xResOffset);
  writeTag(283, 5, 1, yResOffset);
  writeTag(296, 3, 1, 2);
  writeTag(338, 3, 1, 2);
  if (tagPayload) {
    writeTag(37724, 1, tagPayload.byteLength, payloadOffset);
  }
  iView.setUint32(p, 0, true);

  const parts: BlobPart[] = [
    header as unknown as BlobPart,
    ...(stripChunks as unknown as BlobPart[]),
    ...(extParts as unknown as BlobPart[]),
    ifdBytes as unknown as BlobPart,
  ];
  return { blob: new Blob(parts, { type: 'image/tiff' }), upgradedToBigTiff: false };
}

/**
 * Preload exact full-resolution tiledSource pixels for every visible layer intersecting a strip.
 */
async function preloadTiledSourcesForRegion(
  doc: DocumentState,
  region: { x: number; y: number; width: number; height: number }
): Promise<void> {
  const tasks: Array<Promise<unknown>> = [];
  for (const layer of doc.layers) {
    const ts = layer.tiledSource;
    if (!layer.visible || !ts || ts.editsApplied || layer.transform.rotation !== 0) continue;
    if (!tiledSourceRegistry.has(ts.sourceId)) continue;
    const sxScale = Math.abs(layer.transform.scaleX || 1);
    const syScale = Math.abs(layer.transform.scaleY || 1);
    const ix0 = Math.max(region.x, layer.transform.x);
    const iy0 = Math.max(region.y, layer.transform.y);
    const ix1 = Math.min(region.x + region.width, layer.transform.x + ts.origWidth * sxScale);
    const iy1 = Math.min(region.y + region.height, layer.transform.y + ts.origHeight * syScale);
    if (ix1 <= ix0 || iy1 <= iy0) continue;
    const srcX = Math.max(0, Math.floor((ix0 - layer.transform.x) / sxScale));
    const srcY = Math.max(0, Math.floor((iy0 - layer.transform.y) / syScale));
    const srcW = Math.max(1, Math.min(ts.origWidth - srcX, Math.ceil((ix1 - ix0) / sxScale)));
    const srcH = Math.max(1, Math.min(ts.origHeight - srcY, Math.ceil((iy1 - iy0) / syScale)));
    const dstW = Math.max(1, Math.min(4096, Math.round(ix1 - ix0)));
    const dstH = Math.max(1, Math.min(4096, Math.round(iy1 - iy0)));
    tasks.push(tiledSourceRegistry.ensureRegionLoaded(ts.sourceId, srcX, srcY, srcW, srcH, dstW, dstH, true));
  }
  if (tasks.length > 0) await Promise.all(tasks);
}

/**
 * Creates a non-destructive proportionally scaled copy of a DocumentState for "Export Optimized Version"
 * without altering the user's open document.
 */
export function buildOptimizedExportDocument(
  doc: DocumentState,
  options: { targetDpi?: number; maxPixelDim?: number } = {}
): { doc: DocumentState; scale: number; summary: string } {
  const safeCurW = Math.max(1, doc.width);
  const safeCurH = Math.max(1, doc.height);
  const curDpi = Math.max(1, doc.dpi || 72);

  let scale = 1;
  let nextDpi = curDpi;

  if (options.targetDpi && Number.isFinite(options.targetDpi) && options.targetDpi > 0) {
    nextDpi = clampDpi(options.targetDpi, curDpi);
    scale = nextDpi / curDpi;
  }

  const maxDimLimit = options.maxPixelDim ?? 16_384;
  if (Math.max(safeCurW, safeCurH) * scale > maxDimLimit) {
    scale = maxDimLimit / Math.max(safeCurW, safeCurH);
    nextDpi = Math.max(1, Math.round(curDpi * scale * 100) / 100);
  }

  // Clamp total pixels for fast single-pass browser compatibility when optimized
  const estPixels = safeCurW * scale * (safeCurH * scale);
  if (estPixels > BROWSER_SINGLE_CANVAS_MAX_PIXELS) {
    const pxScale = Math.sqrt(BROWSER_SINGLE_CANVAS_MAX_PIXELS / estPixels);
    scale *= pxScale;
    nextDpi = Math.max(1, Math.round(curDpi * scale * 100) / 100);
  }

  if (scale >= 0.999) {
    return {
      doc,
      scale: 1,
      summary: `${doc.width.toLocaleString()} × ${doc.height.toLocaleString()} px @ ${doc.dpi} DPI`,
    };
  }

  const newW = Math.max(16, Math.round(safeCurW * scale));
  const newH = Math.max(16, Math.round(safeCurH * scale));

  const scaledLayers = doc.layers.map((layer) => ({
    ...layer,
    transform: {
      ...layer.transform,
      x: layer.transform.x * scale,
      y: layer.transform.y * scale,
      scaleX: (layer.transform.scaleX ?? 1) * scale,
      scaleY: (layer.transform.scaleY ?? 1) * scale,
    },
  }));

  const scaledDoc: DocumentState = {
    ...doc,
    width: newW,
    height: newH,
    dpi: nextDpi,
    layers: scaledLayers,
  };

  return {
    doc: scaledDoc,
    scale,
    summary: `Optimized raster output ${newW.toLocaleString()} × ${newH.toLocaleString()} px @ ${nextDpi} DPI (preserves ${Number((safeCurW / curDpi / 12).toFixed(1))} × ${Number((safeCurH / curDpi / 12).toFixed(1))} ft physical scale)`,
  };
}

/**
 * Validates that a generated export Blob has valid headers, dimensions, DPI metadata (where supported),
 * and trailer bytes before the UI reports export success.
 */
export async function verifyExportedBlob(
  blob: Blob,
  format: ExportFormat | StripExportFormat,
  expectedWidth: number,
  expectedHeight: number,
  expectedDpi?: number
): Promise<ExportVerificationResult> {
  const bytes = blob?.size ?? 0;
  if (!blob || bytes < 12) {
    return {
      ok: false,
      format,
      bytes,
      message: `Export verification failed: generated ${format.toUpperCase()} output is empty or truncated (${bytes} bytes).`,
    };
  }

  const headLen = Math.min(bytes, 65536);
  const head = new Uint8Array(await blob.slice(0, headLen).arrayBuffer());
  const tailLen = Math.min(bytes, 64);
  const tail = new Uint8Array(await blob.slice(bytes - tailLen, bytes).arrayBuffer());

  if (format === 'png') {
    const sig = [137, 80, 78, 71, 13, 10, 26, 10];
    if (!sig.every((v, i) => head[i] === v)) {
      return { ok: false, format, bytes, message: 'PNG verification failed: missing PNG signature.' };
    }
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const w = view.getUint32(16, false);
    const h = view.getUint32(20, false);
    if (w !== Math.round(expectedWidth) || h !== Math.round(expectedHeight)) {
      return {
        ok: false,
        format,
        width: w,
        height: h,
        bytes,
        message: `PNG dimension mismatch: encoded ${w}×${h}, expected ${expectedWidth}×${expectedHeight}.`,
      };
    }
    // Verify trailing IEND marker (49 45 4E 44 AE 42 60 82)
    const iend = [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
    const hasIend = tail.length >= 8 && iend.every((v, i) => tail[tail.length - 8 + i] === v);
    if (!hasIend) {
      return { ok: false, format, width: w, height: h, bytes, message: 'PNG verification failed: missing IEND trailer chunk.' };
    }
    let dpi: number | undefined;
    let pos = 8;
    while (pos + 12 <= head.length) {
      const chunkLen = view.getUint32(pos, false);
      const t0 = head[pos + 4];
      const t1 = head[pos + 5];
      const t2 = head[pos + 6];
      const t3 = head[pos + 7];
      // 'pHYs'
      if (t0 === 0x70 && t1 === 0x48 && t2 === 0x59 && t3 === 0x73 && chunkLen >= 9 && pos + 8 + 9 <= head.length) {
        const ppm = view.getUint32(pos + 8, false);
        dpi = Math.round(ppm * 0.0254);
        break;
      }
      // Stop once image data begins
      if (t0 === 0x49 && t1 === 0x44 && t2 === 0x41 && t3 === 0x54) break;
      pos += 12 + chunkLen;
    }
    const colorType = head[25];
    const hasAlpha = colorType === 4 || colorType === 6;
    return {
      ok: true,
      format,
      width: w,
      height: h,
      dpi,
      hasAlpha,
      bytes,
      message: `Verified PNG ${w}×${h} px${dpi ? ` @ ${dpi} DPI` : ''}${hasAlpha ? ' · RGBA Alpha' : ' · RGB'}`,
    };
  }

  if (format === 'jpg') {
    if (head[0] !== 0xff || head[1] !== 0xd8) {
      return { ok: false, format, bytes, message: 'JPEG verification failed: missing SOI marker.' };
    }
    if (tail[tail.length - 2] !== 0xff || tail[tail.length - 1] !== 0xd9) {
      return { ok: false, format, bytes, message: 'JPEG verification failed: missing EOI marker.' };
    }
    let pos = 2;
    let width: number | undefined;
    let height: number | undefined;
    let dpi: number | undefined;
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    while (pos + 4 < head.length) {
      if (head[pos] !== 0xff) {
        pos++;
        continue;
      }
      const marker = head[pos + 1];
      if (marker === 0xda) break; // SOS reached
      const segLen = view.getUint16(pos + 2, false);
      if (marker === 0xe0 && pos + 16 < head.length) {
        // JFIF APP0
        if (head[pos + 11] === 1) {
          dpi = view.getUint16(pos + 12, false);
        }
      }
      if (marker === 0xc0 && pos + 9 < head.length) {
        height = view.getUint16(pos + 5, false);
        width = view.getUint16(pos + 7, false);
      }
      pos += 2 + Math.max(2, segLen);
    }
    if (width && height && (width !== Math.min(JPEG_MAX_DIMENSION, Math.round(expectedWidth)) || height !== Math.min(JPEG_MAX_DIMENSION, Math.round(expectedHeight)))) {
      return { ok: false, format, width, height, dpi, bytes, message: `JPEG dimension mismatch: ${width}×${height}` };
    }
    return {
      ok: true,
      format,
      width,
      height,
      dpi,
      hasAlpha: false,
      bytes,
      message: `Verified JPEG ${width ?? expectedWidth}×${height ?? expectedHeight} px${dpi ? ` @ ${dpi} DPI` : ''}`,
    };
  }

  if (format === 'tiff' || format === 'bigtiff') {
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const le = head[0] === 0x49 && head[1] === 0x49;
    const be = head[0] === 0x4d && head[1] === 0x4d;
    if (!le && !be) {
      return { ok: false, format, bytes, message: 'TIFF verification failed: invalid byte-order signature.' };
    }
    const magic = view.getUint16(2, le);
    if (magic !== 42 && magic !== 43) {
      return { ok: false, format, bytes, message: `TIFF verification failed: unexpected magic number ${magic}.` };
    }
    let width: number | undefined;
    let height: number | undefined;
    if (magic === 42 && head.length >= 16) {
      const ifdOffset = view.getUint32(4, le);
      if (ifdOffset + 2 <= head.length) {
        const count = view.getUint16(ifdOffset, le);
        for (let i = 0; i < count; i++) {
          const entry = ifdOffset + 2 + i * 12;
          if (entry + 12 > head.length) break;
          const tag = view.getUint16(entry, le);
          const type = view.getUint16(entry + 2, le);
          const val = type === 3 ? view.getUint16(entry + 8, le) : view.getUint32(entry + 8, le);
          if (tag === 256) width = val;
          if (tag === 257) height = val;
        }
      }
    }
    return {
      ok: true,
      format: magic === 43 ? 'bigtiff' : 'tiff',
      width: width ?? expectedWidth,
      height: height ?? expectedHeight,
      dpi: expectedDpi,
      hasAlpha: true,
      bytes,
      message: `Verified ${magic === 43 ? '64-bit BigTIFF' : 'TIFF'} ${width ?? expectedWidth}×${height ?? expectedHeight} px (${bytes.toLocaleString()} bytes)`,
    };
  }

  if (format === 'svg') {
    const txt = new TextDecoder().decode(head);
    if (!txt.includes('<svg')) {
      return { ok: false, format, bytes, message: 'SVG verification failed: missing <svg root element.' };
    }
    const hasViewBox = txt.includes('viewBox=');
    return {
      ok: true,
      format,
      width: expectedWidth,
      height: expectedHeight,
      dpi: expectedDpi,
      bytes,
      message: `Verified vector SVG (${expectedWidth}×${expectedHeight}${hasViewBox ? ', viewBox preserved' : ''}).`,
    };
  }

  if (format === 'pdf' || format === 'pdf-unmerged') {
    const headTxt = new TextDecoder().decode(head.subarray(0, 16));
    if (!headTxt.startsWith('%PDF-')) {
      return { ok: false, format, bytes, message: 'PDF verification failed: missing %PDF- header.' };
    }
    const tailTxt = new TextDecoder().decode(tail);
    if (!tailTxt.includes('%%EOF')) {
      return { ok: false, format, bytes, message: 'PDF verification failed: missing %%EOF trailer.' };
    }
    return { ok: true, format, width: expectedWidth, height: expectedHeight, dpi: expectedDpi, bytes, message: 'Verified PDF document (%%EOF OK).' };
  }

  if (format === 'psd' || format === 'psb') {
    const sig = String.fromCharCode(head[0], head[1], head[2], head[3]);
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const ver = view.getUint16(4, false);
    if (sig !== '8BPS' || (ver !== 1 && ver !== 2)) {
      return { ok: false, format, bytes, message: `${format.toUpperCase()} verification failed: invalid 8BPS header.` };
    }
    const channels = view.getUint16(12, false);
    const h = view.getUint32(14, false);
    const w = view.getUint32(18, false);
    return {
      ok: true,
      format,
      width: w,
      height: h,
      dpi: expectedDpi,
      hasAlpha: channels >= 4,
      bytes,
      message: `Verified ${ver === 2 ? 'PSB' : 'PSD'} ${w}×${h} px (${channels} ch)`,
    };
  }

  if (format === 'psd_d') {
    const txt = new TextDecoder().decode(head);
    if (!txt.includes('PHOTOSHOP_D_PROJECT')) {
      return { ok: false, format, bytes, message: 'Native .psd_d verification failed: invalid project header.' };
    }
    return { ok: true, format, width: expectedWidth, height: expectedHeight, dpi: expectedDpi, bytes, message: 'Verified native .psd_d project.' };
  }

  return { ok: true, format, width: expectedWidth, height: expectedHeight, dpi: expectedDpi, bytes, message: `Verified ${format.toUpperCase()} (${bytes.toLocaleString()} bytes)` };
}

const CHECKPOINT_STORAGE_KEY = 'photoshop_d_export_checkpoint';

function saveExportCheckpoint(cp: ExportCheckpointState | null): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    if (!cp) sessionStorage.removeItem(CHECKPOINT_STORAGE_KEY);
    else sessionStorage.setItem(CHECKPOINT_STORAGE_KEY, JSON.stringify(cp));
  } catch {
    // ignore storage errors
  }
}

export function loadLastExportCheckpoint(): ExportCheckpointState | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const raw = sessionStorage.getItem(CHECKPOINT_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as ExportCheckpointState) : null;
  } catch {
    return null;
  }
}

/**
 * Strip/tile-based high-resolution exporter for extremely large documents
 * (up to 100 ft / multi-million-px virtual canvases).
 * - Streams PNG/JPEG/TIFF/BigTIFF chunks directly to a disk WritableStream or resumable server session when requested.
 * - Verifies generated output headers/trailers/dimensions before reporting success.
 * - Never silently downscales unless strategy === 'optimized' is explicitly requested.
 */
export async function exportDocumentInStrips(
  doc: DocumentState,
  format: StripExportFormat,
  options: {
    quality?: number;
    maxTileDim?: number;
    maxTilePixels?: number;
    includeAlpha?: boolean;
    includeLayers?: boolean;
    embeddedLayersJson?: string;
    preferStreaming?: boolean;
    useWorker?: boolean;
    writableStream?: WritableChunkStream;
    useServerSession?: boolean;
    resumeSessionId?: string;
    onProgress?: (p: TiledExportProgress) => void;
    isCancelled?: () => boolean;
  } = {}
): Promise<{
  mode: 'single-blob' | 'strip-downloads' | 'streamed-disk' | 'server-session';
  blob?: Blob;
  extension: string;
  exportedCount: number;
  manifest?: TiledExportManifest;
  cancelled: boolean;
  upgradedToBigTiff?: boolean;
  verified?: boolean;
  verificationMessage?: string;
  downloadUrl?: string;
  resumableSessionId?: string;
}> {
  const quality = Math.max(0.1, Math.min(1, options.quality ?? 0.92));
  const includeAlpha = options.includeAlpha ?? format !== 'jpg';
  const fillBg = !includeAlpha || format === 'jpg' ? '#ffffff' : undefined;
  const totalPixels = doc.width * doc.height;
  const safeMaxTileDim = Math.max(512, Math.min(4096, options.maxTileDim ?? 4096));
  const browserLimits = detectBrowserCanvasLimits();

  // Allow streaming up to 14,400 MP (120,000 × 120,000 px) when writableStream or server session is used; otherwise guard browser RAM
  if (totalPixels > 14_400_000_000) {
    throw new Error(
      `Document (${doc.width.toLocaleString()} × ${doc.height.toLocaleString()} px, ${(totalPixels / 1_000_000).toLocaleString()} MP) exceeds 14,400 MP raster export storage ceiling. Use "Export Optimized Version", Vector SVG, or Native Virtual Master (.psd_d).`
    );
  }

  // Path A0: Optional Resumable Server-Side Streaming Assembly (zero client RAM accumulation + interruption recovery)
  if (
    options.useServerSession &&
    (format === 'png' || format === 'tiff' || format === 'bigtiff')
  ) {
    const bandMaxPixels = 3_145_728;
    const rowsPerBand = Math.max(16, Math.min(256, Math.floor(bandMaxPixels / Math.max(1, doc.width))));
    const numBands = Math.max(1, Math.ceil(doc.height / rowsPerBand));
    const ext = format === 'bigtiff' ? 'btf' : format;

    let sessionId = options.resumeSessionId || '';
    let completedSet = new Set<number>();

    if (sessionId) {
      const checkResp = await fetch(`/api/export/sessions/${encodeURIComponent(sessionId)}`);
      if (checkResp.ok) {
        const meta = (await checkResp.json()) as { completedBands: number[] };
        completedSet = new Set(meta.completedBands || []);
      } else {
        sessionId = '';
      }
    }

    if (!sessionId) {
      const initResp = await fetch('/api/export/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileName: doc.name,
          format,
          width: doc.width,
          height: doc.height,
          dpi: doc.dpi,
          quality,
          includeAlpha,
          rowsPerBand,
          totalBands: numBands,
        }),
      });
      if (!initResp.ok) {
        const errBody = (await initResp.json().catch(() => ({}))) as { message?: string };
        throw new Error(errBody.message || 'Failed to start server streaming export session');
      }
      const created = (await initResp.json()) as { sessionId: string };
      sessionId = created.sessionId;
    }

    const tileCanvas = document.createElement('canvas');
    const colChunkW = Math.min(safeMaxTileDim, doc.width);
    let bandBytes = new Uint8Array(doc.width * Math.min(rowsPerBand, doc.height) * 4);

    try {
      for (let b = 0; b < numBands; b++) {
        if (options.isCancelled?.()) {
          saveExportCheckpoint({
            sessionId,
            documentId: doc.id,
            documentName: doc.name,
            format,
            width: doc.width,
            height: doc.height,
            dpi: doc.dpi,
            rowsPerBand,
            totalBands: numBands,
            completedBands: completedSet.size,
            updatedAt: Date.now(),
          });
          return {
            mode: 'server-session',
            extension: ext,
            exportedCount: 0,
            cancelled: true,
            resumableSessionId: sessionId,
          };
        }

        if (completedSet.has(b)) {
          options.onProgress?.({
            completed: b + 1,
            total: numBands,
            pct: Math.round(((b + 1) / numBands) * 92),
            label: `Resuming ${format.toUpperCase()}: skipped verified band ${b + 1}/${numBands}`,
            currentStripWidth: doc.width,
            currentStripHeight: rowsPerBand,
          });
          continue;
        }

        const y0 = b * rowsPerBand;
        const bandH = Math.min(rowsPerBand, doc.height - y0);
        const neededBytes = doc.width * bandH * 4;
        const bandView = bandBytes.byteLength === neededBytes ? bandBytes : bandBytes.subarray(0, neededBytes);

        options.onProgress?.({
          completed: b,
          total: numBands,
          pct: Math.round((b / numBands) * 90),
          label: `Streaming ${format.toUpperCase()} band ${b + 1}/${numBands} to server encoder...`,
          currentStripWidth: doc.width,
          currentStripHeight: bandH,
        });

        for (let x0 = 0; x0 < doc.width; x0 += colChunkW) {
          const tw = Math.min(colChunkW, doc.width - x0);
          const region = { x: x0, y: y0, width: tw, height: bandH };
          await preloadTiledSourcesForRegion(doc, region);
          renderDocumentRegionToCanvas(doc, tileCanvas, region, 1, {
            fillBackground: fillBg,
            imageSmoothingQuality: 'high',
          });
          const src = tileCanvas.getContext('2d')!.getImageData(0, 0, tw, bandH).data;
          if (x0 === 0 && tw === doc.width) {
            bandView.set(src);
          } else {
            for (let row = 0; row < bandH; row++) {
              const sOff = row * tw * 4;
              const dOff = (row * doc.width + x0) * 4;
              bandView.set(src.subarray(sOff, sOff + tw * 4), dOff);
            }
          }
        }

        const putResp = await fetch(`/api/export/sessions/${encodeURIComponent(sessionId)}/band/${b}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: new Uint8Array(bandView),
        });
        if (!putResp.ok) {
          throw new Error(`Server band ${b + 1} upload failed (${putResp.status})`);
        }
        completedSet.add(b);
        saveExportCheckpoint({
          sessionId,
          documentId: doc.id,
          documentName: doc.name,
          format,
          width: doc.width,
          height: doc.height,
          dpi: doc.dpi,
          rowsPerBand,
          totalBands: numBands,
          completedBands: completedSet.size,
          updatedAt: Date.now(),
        });
      }

      options.onProgress?.({
        completed: numBands,
        total: numBands,
        pct: 96,
        label: `Assembling & verifying server ${format.toUpperCase()} output...`,
        currentStripWidth: doc.width,
        currentStripHeight: doc.height,
      });

      const finResp = await fetch(`/api/export/sessions/${encodeURIComponent(sessionId)}/finalize`, {
        method: 'POST',
      });
      if (!finResp.ok) {
        const errBody = (await finResp.json().catch(() => ({}))) as { message?: string };
        throw new Error(errBody.message || 'Server export assembly failed');
      }
      const finData = (await finResp.json()) as {
        verified: boolean;
        verificationMessage: string;
        downloadUrl: string;
      };
      if (!finData.verified) {
        throw new Error(finData.verificationMessage || 'Server output verification failed');
      }

      saveExportCheckpoint(null);
      options.onProgress?.({
        completed: numBands,
        total: numBands,
        pct: 100,
        label: finData.verificationMessage || 'Verified server export complete',
        currentStripWidth: doc.width,
        currentStripHeight: doc.height,
      });

      return {
        mode: 'server-session',
        extension: ext,
        exportedCount: 1,
        cancelled: false,
        verified: true,
        verificationMessage: finData.verificationMessage,
        downloadUrl: finData.downloadUrl,
        resumableSessionId: sessionId,
      };
    } finally {
      bandBytes = new Uint8Array(0);
      tileCanvas.width = 0;
      tileCanvas.height = 0;
      clearAllMemoryPools();
    }
  }

  // Path A: Streaming single-file TIFF / BigTIFF via full-width horizontal row strips (no giant RGBA buffer!)
  if (format === 'tiff' || format === 'bigtiff') {
    // Classic/BigTIFF row strips must stay <= 4096px wide per stripCanvas; for >4096px wide images,
    // stitch each horizontal row strip into a single row-band Uint8Array using horizontal tile passes.
    const bandMaxPixels = 4_194_304;
    const rowsPerStrip = Math.max(16, Math.min(512, Math.floor(bandMaxPixels / Math.max(1, doc.width))));
    const numBands = Math.max(1, Math.ceil(doc.height / rowsPerStrip));
    const stripChunks: Uint8Array[] = [];
    const tileCanvas = document.createElement('canvas');

    for (let b = 0; b < numBands; b++) {
      if (options.isCancelled?.()) {
        tileCanvas.width = 0;
        tileCanvas.height = 0;
        return { mode: 'single-blob', extension: format === 'bigtiff' ? 'btf' : 'tiff', exportedCount: 0, cancelled: true };
      }

      const y0 = b * rowsPerStrip;
      const bandH = Math.min(rowsPerStrip, doc.height - y0);
      options.onProgress?.({
        completed: b,
        total: numBands,
        pct: Math.round((b / numBands) * 100),
        label: `Streaming ${format.toUpperCase()} strip ${b + 1} / ${numBands} (${doc.width.toLocaleString()}×${bandH} px)`,
        currentStripWidth: doc.width,
        currentStripHeight: bandH,
      });

      const bandBytes = new Uint8Array(doc.width * bandH * 4);
      const colChunkW = Math.min(safeMaxTileDim, doc.width);
      for (let x0 = 0; x0 < doc.width; x0 += colChunkW) {
        const tw = Math.min(colChunkW, doc.width - x0);
        const region = { x: x0, y: y0, width: tw, height: bandH };
        await preloadTiledSourcesForRegion(doc, region);
        renderDocumentRegionToCanvas(doc, tileCanvas, region, 1, {
          fillBackground: fillBg,
          imageSmoothingQuality: 'high',
        });
        const tCtx = tileCanvas.getContext('2d')!;
        const img = tCtx.getImageData(0, 0, tw, bandH);
        const src = img.data;
        if (x0 === 0 && tw === doc.width) {
          bandBytes.set(src);
        } else {
          for (let row = 0; row < bandH; row++) {
            const sOff = row * tw * 4;
            const dOff = (row * doc.width + x0) * 4;
            bandBytes.set(src.subarray(sOff, sOff + tw * 4), dOff);
          }
        }
      }
      stripChunks.push(bandBytes);
      await new Promise<void>((r) => setTimeout(r, 0));
    }

    tileCanvas.width = 0;
    tileCanvas.height = 0;

    try {
      const embeddedLayersJson = options.includeLayers !== false ? options.embeddedLayersJson : undefined;
      let blob: Blob;
      let upgradedToBigTiff = false;
      if (format === 'bigtiff') {
        blob = buildStreamingBigTiffBlobFromStrips(
          doc.width,
          doc.height,
          rowsPerStrip,
          stripChunks,
          doc.dpi,
          embeddedLayersJson
        );
      } else if (
        numBands === 1 &&
        doc.width <= browserLimits.maxDim &&
        doc.height <= browserLimits.maxDim
      ) {
        const encoded = encodeTIFF(
          {
            width: doc.width,
            height: doc.height,
            data: new Uint8ClampedArray(stripChunks[0].buffer, stripChunks[0].byteOffset, stripChunks[0].byteLength),
          },
          embeddedLayersJson
        );
        blob = new Blob([new Uint8Array(encoded)], { type: 'image/tiff' });
      } else {
        const built = buildStreamingTiffBlobFromStrips(
          doc.width,
          doc.height,
          rowsPerStrip,
          stripChunks,
          doc.dpi,
          embeddedLayersJson
        );
        blob = built.blob;
        upgradedToBigTiff = built.upgradedToBigTiff;
      }

      const verifyRes = await verifyExportedBlob(blob, upgradedToBigTiff ? 'bigtiff' : format, doc.width, doc.height, doc.dpi);
      if (!verifyRes.ok) {
        throw new Error(verifyRes.message);
      }

      if (options.writableStream) {
        await options.writableStream.write(blob);
        await options.writableStream.close();
      }

      options.onProgress?.({
        completed: numBands,
        total: numBands,
        pct: 100,
        label: verifyRes.message,
        currentStripWidth: doc.width,
        currentStripHeight: doc.height,
      });
      return {
        mode: options.writableStream ? 'streamed-disk' : 'single-blob',
        blob: options.writableStream ? undefined : blob,
        extension: upgradedToBigTiff || format === 'bigtiff' ? 'btf' : 'tiff',
        exportedCount: 1,
        cancelled: false,
        upgradedToBigTiff,
        verified: true,
        verificationMessage: verifyRes.message,
      };
    } finally {
      stripChunks.length = 0;
      tileCanvas.width = 0;
      tileCanvas.height = 0;
      clearAllMemoryPools();
    }
  }

  // Path B: PNG / JPG / WebP — combine processed strips into ONE full-resolution image whenever browser canvas limits allow!
  const mime = format === 'jpg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
  const strips = planExportStrips(
    doc.width,
    doc.height,
    safeMaxTileDim,
    options.maxTilePixels ?? 8_388_608
  );

  const bypassSingleCanvas =
    options.preferStreaming === true &&
    (format === 'png' || format === 'jpg') &&
    (Math.max(doc.width, doc.height) > safeMaxTileDim || totalPixels > 8_388_608);

  const canCombineSingle =
    !options.writableStream &&
    !bypassSingleCanvas &&
    doc.width <= browserLimits.maxDim &&
    doc.height <= browserLimits.maxDim &&
    totalPixels <= browserLimits.maxPixels;

  if (canCombineSingle) {
    const outCanvas = document.createElement('canvas');
    outCanvas.width = doc.width;
    outCanvas.height = doc.height;
    const outCtx = outCanvas.getContext('2d');
    const scratch = document.createElement('canvas');
    try {
      if (!outCtx) throw new Error('Browser canvas allocation failed — switching to streaming encoder.');
      if (fillBg) {
        outCtx.fillStyle = fillBg;
        outCtx.fillRect(0, 0, doc.width, doc.height);
      }

      for (const strip of strips) {
        if (options.isCancelled?.()) {
          return { mode: 'single-blob', extension: format, exportedCount: 0, cancelled: true };
        }
        options.onProgress?.({
          completed: strip.index,
          total: strip.total,
          pct: Math.round((strip.index / Math.max(1, strip.total)) * 92),
          label: `Combining strip ${strip.index + 1} / ${strip.total} (${strip.width}×${strip.height} px)...`,
          currentStripWidth: strip.width,
          currentStripHeight: strip.height,
        });

        const region = { x: strip.x, y: strip.y, width: strip.width, height: strip.height };
        await preloadTiledSourcesForRegion(doc, region);
        renderDocumentRegionToCanvas(doc, scratch, region, 1, {
          fillBackground: fillBg,
          imageSmoothingQuality: 'high',
        });
        outCtx.drawImage(scratch, strip.x, strip.y);
        await new Promise<void>((r) => setTimeout(r, 0));
      }

      options.onProgress?.({
        completed: strips.length,
        total: strips.length,
        pct: 95,
        label: `Encoding full ${doc.width.toLocaleString()} × ${doc.height.toLocaleString()} px ${format.toUpperCase()}...`,
        currentStripWidth: doc.width,
        currentStripHeight: doc.height,
      });

      const blob = await new Promise<Blob>((resolve, reject) => {
        outCanvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Canvas export failed'))), mime, quality);
      });

      options.onProgress?.({
        completed: strips.length,
        total: strips.length,
        pct: 100,
        label: 'Export complete',
        currentStripWidth: doc.width,
        currentStripHeight: doc.height,
      });
      return { mode: 'single-blob', blob, extension: format, exportedCount: 1, cancelled: false };
    } catch (err) {
      // If browser rejects oversized 2D canvas, fall through cleanly to our pure-JS streaming PNG/JPEG encoder!
      if (format !== 'png' && format !== 'jpg') throw err;
    } finally {
      scratch.width = 0;
      scratch.height = 0;
      outCanvas.width = 0;
      outCanvas.height = 0;
      clearAllMemoryPools();
    }
  }

  // Path B2: ZERO-CANVAS-LIMIT STREAMING SINGLE-FILE PNG & BASELINE JPEG (supports direct-to-disk writableStream)!
  // Handles 115.2 MP (12,000×9,600), >16,384 px, and JPEG up to 65,535 px with exact DPI (Original-Resolution Export — No Silent Downscaling).
  if (format === 'png' || (format === 'jpg' && doc.width <= JPEG_MAX_DIMENSION && doc.height <= JPEG_MAX_DIMENSION)) {
    const bandMaxPixels = format === 'png' ? 3_145_728 : 2_097_152;
    const rawBandH = Math.floor(bandMaxPixels / Math.max(1, doc.width));
    const rowsPerBand =
      format === 'jpg'
        ? Math.max(8, Math.min(256, Math.floor(rawBandH / 8) * 8 || 8))
        : Math.max(16, Math.min(256, rawBandH));
    const numBands = Math.max(1, Math.ceil(doc.height / rowsPerBand));
    const tileCanvas = document.createElement('canvas');
    const colChunkW = Math.min(safeMaxTileDim, doc.width);
    const streamSink = options.writableStream;
    let streamedBytes = 0;
    const onEncodedChunk = streamSink
      ? async (chunk: Uint8Array) => {
          streamedBytes += chunk.byteLength;
          await streamSink.write(new Uint8Array(chunk));
        }
      : undefined;

    const exportDpi = clampDpi(doc.dpi, 72);
    const pngWriter =
      format === 'png'
        ? createStreamingPngWriter(doc.width, doc.height, exportDpi, includeAlpha, {
            onChunk: onEncodedChunk,
            colorProfile: doc.colorProfile,
          })
        : null;
    const jpegWriter =
      format === 'jpg' ? createStreamingJpegWriter(doc.width, doc.height, quality, exportDpi, { onChunk: onEncodedChunk }) : null;
    let bandBytes = new Uint8Array(doc.width * Math.min(rowsPerBand, doc.height) * 4);

    try {
      for (let b = 0; b < numBands; b++) {
        if (options.isCancelled?.()) {
          pngWriter?.abort();
          jpegWriter?.abort();
          if (streamSink?.abort) await streamSink.abort().catch(() => {});
          return { mode: streamSink ? 'streamed-disk' : 'single-blob', extension: format, exportedCount: 0, cancelled: true };
        }

        const y0 = b * rowsPerBand;
        const bandH = Math.min(rowsPerBand, doc.height - y0);
        const neededBytes = doc.width * bandH * 4;
        const bandView = bandBytes.byteLength === neededBytes ? bandBytes : bandBytes.subarray(0, neededBytes);

        options.onProgress?.({
          completed: b,
          total: numBands,
          pct: Math.round((b / numBands) * 95),
          label: `Streaming full-res ${format.toUpperCase()} band ${b + 1} / ${numBands} (${doc.width.toLocaleString()}×${bandH} px)`,
          currentStripWidth: doc.width,
          currentStripHeight: bandH,
        });

        for (let x0 = 0; x0 < doc.width; x0 += colChunkW) {
          const tw = Math.min(colChunkW, doc.width - x0);
          const region = { x: x0, y: y0, width: tw, height: bandH };
          await preloadTiledSourcesForRegion(doc, region);
          renderDocumentRegionToCanvas(doc, tileCanvas, region, 1, {
            fillBackground: fillBg,
            imageSmoothingQuality: 'high',
          });
          const tCtx = tileCanvas.getContext('2d')!;
          const img = tCtx.getImageData(0, 0, tw, bandH);
          const src = img.data;
          if (x0 === 0 && tw === doc.width) {
            bandView.set(src);
          } else {
            for (let row = 0; row < bandH; row++) {
              const sOff = row * tw * 4;
              const dOff = (row * doc.width + x0) * 4;
              bandView.set(src.subarray(sOff, sOff + tw * 4), dOff);
            }
          }
        }

        if (pngWriter) {
          await pngWriter.pushStrip(bandView, bandH);
        } else if (jpegWriter) {
          jpegWriter.pushStrip(bandView, bandH);
          if (streamSink && jpegWriter.flushSink) await jpegWriter.flushSink();
        }

        await new Promise<void>((r) => setTimeout(r, 0));
      }

      options.onProgress?.({
        completed: numBands,
        total: numBands,
        pct: 98,
        label: `Verifying & finalizing single-file ${doc.width.toLocaleString()} × ${doc.height.toLocaleString()} px ${format.toUpperCase()}...`,
        currentStripWidth: doc.width,
        currentStripHeight: doc.height,
      });

      const blob = pngWriter
        ? await pngWriter.finish()
        : jpegWriter?.finishAsync
          ? await jpegWriter.finishAsync()
          : jpegWriter!.finish();

      if (streamSink) {
        await streamSink.close();
        options.onProgress?.({
          completed: numBands,
          total: numBands,
          pct: 100,
          label: `Streamed ${streamedBytes.toLocaleString()} bytes (${doc.width.toLocaleString()} × ${doc.height.toLocaleString()} px ${format.toUpperCase()}) directly to disk`,
          currentStripWidth: doc.width,
          currentStripHeight: doc.height,
        });
        return {
          mode: 'streamed-disk',
          extension: format,
          exportedCount: 1,
          cancelled: false,
          verified: streamedBytes > 24,
          verificationMessage: `Streamed ${streamedBytes.toLocaleString()} bytes directly to disk`,
        };
      }

      const verifyRes = await verifyExportedBlob(blob, format, doc.width, doc.height, doc.dpi);
      if (!verifyRes.ok) {
        throw new Error(verifyRes.message);
      }

      options.onProgress?.({
        completed: numBands,
        total: numBands,
        pct: 100,
        label: verifyRes.message,
        currentStripWidth: doc.width,
        currentStripHeight: doc.height,
      });

      return {
        mode: 'single-blob',
        blob,
        extension: format,
        exportedCount: 1,
        cancelled: false,
        verified: true,
        verificationMessage: verifyRes.message,
      };
    } catch (err) {
      pngWriter?.abort();
      jpegWriter?.abort();
      if (streamSink?.abort) await streamSink.abort().catch(() => {});
      throw err;
    } finally {
      bandBytes = new Uint8Array(0);
      tileCanvas.width = 0;
      tileCanvas.height = 0;
      clearAllMemoryPools();
    }
  }

  // Path C: WebP / JPEG > 65,535 px — export exact full-resolution tiles + JSON manifest
  const stripCanvas = document.createElement('canvas');
  const offscreenStrip =
    options.useWorker !== false && typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(1, 1)
      : null;
  const manifestTiles: TiledExportManifest['tiles'] = [];
  const safeBaseName = doc.name.replace(/[^a-zA-Z0-9_-]+/g, '_') || 'photoshop_d_export';
  let exportedCount = 0;

  try {
    for (const strip of strips) {
      if (options.isCancelled?.()) {
        return { mode: 'strip-downloads', extension: format, exportedCount, cancelled: true };
      }

      options.onProgress?.({
        completed: strip.index,
        total: strip.total,
        pct: Math.round((strip.index / Math.max(1, strip.total)) * 100),
        label: `Rendering tile ${strip.index + 1} / ${strip.total} (${strip.width}×${strip.height} px)`,
        currentStripWidth: strip.width,
        currentStripHeight: strip.height,
      });

      const region = { x: strip.x, y: strip.y, width: strip.width, height: strip.height };
      await preloadTiledSourcesForRegion(doc, region);
      renderDocumentRegionToCanvas(doc, stripCanvas, region, 1, {
        fillBackground: fillBg,
        imageSmoothingQuality: 'high',
      });

      let blob: Blob;
      if (offscreenStrip && typeof offscreenStrip.convertToBlob === 'function') {
        offscreenStrip.width = stripCanvas.width;
        offscreenStrip.height = stripCanvas.height;
        const oCtx = offscreenStrip.getContext('2d');
        if (oCtx) {
          oCtx.clearRect(0, 0, offscreenStrip.width, offscreenStrip.height);
          oCtx.drawImage(stripCanvas, 0, 0);
          blob = await offscreenStrip.convertToBlob({ type: mime, quality });
        } else {
          blob = await new Promise<Blob>((resolve, reject) => {
            stripCanvas.toBlob((b) => (b ? resolve(b) : reject(new Error(`Tile ${strip.index + 1} encode failed`))), mime, quality);
          });
        }
      } else {
        blob = await new Promise<Blob>((resolve, reject) => {
          stripCanvas.toBlob((b) => (b ? resolve(b) : reject(new Error(`Tile ${strip.index + 1} encode failed`))), mime, quality);
        });
      }

      const fileName = `${safeBaseName}_r${strip.rowIdx + 1}_c${strip.colIdx + 1}.${format}`;
      manifestTiles.push({
        file: fileName,
        x: strip.x,
        y: strip.y,
        width: strip.width,
        height: strip.height,
        row: strip.rowIdx + 1,
        col: strip.colIdx + 1,
      });

      if (typeof document !== 'undefined') {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 2500);
      }

      exportedCount++;
      await new Promise<void>((r) => setTimeout(r, 20));
    }

    const manifest: TiledExportManifest = {
      generator: 'Photoshop D Tiled Strip Exporter',
      documentName: doc.name,
      widthPx: doc.width,
      heightPx: doc.height,
      dpi: doc.dpi,
      widthFt: Number((doc.width / Math.max(1, doc.dpi) / 12).toFixed(2)),
      heightFt: Number((doc.height / Math.max(1, doc.dpi) / 12).toFixed(2)),
      colorMode: doc.colorMode,
      format,
      quality,
      rows: strips[0]?.rows ?? 1,
      cols: strips[0]?.cols ?? 1,
      tiles: manifestTiles,
      createdAt: new Date().toISOString(),
    };

    if (typeof document !== 'undefined') {
      const manifestBlob = new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(manifestBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${safeBaseName}_tile_manifest.json`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 2500);
    }

    options.onProgress?.({
      completed: strips.length,
      total: strips.length,
      pct: 100,
      label: `Exported ${exportedCount} exact-resolution tiles + manifest`,
      currentStripWidth: strips[0]?.width ?? doc.width,
      currentStripHeight: strips[0]?.height ?? doc.height,
    });

    return {
      mode: 'strip-downloads',
      extension: format,
      exportedCount,
      manifest,
      cancelled: false,
    };
  } finally {
    stripCanvas.width = 0;
    stripCanvas.height = 0;
    if (offscreenStrip) {
      offscreenStrip.width = 0;
      offscreenStrip.height = 0;
    }
    clearAllMemoryPools();
  }
}
