/**
 * Streaming, zero-canvas-limit single-file PNG and Baseline JPEG encoders
 * for Photoshop D large-format documents (115.2 MP, >16,384 px, multi-strip banners).
 *
 * Neither encoder ever allocates a full-resolution HTMLCanvasElement or a full-document RGBA buffer.
 * Both preserve exact pixel dimensions, physical DPI metadata (PNG pHYs / JPEG JFIF APP0),
 * and clean image quality using horizontal row strips.
 */

import { clampDpi } from './units';

// ---------- Fast IEEE CRC32 (shared with PNG chunks) ----------

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32Update(crc: number, bytes: Uint8Array): number {
  let c = crc >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

function adler32Update(adler: number, bytes: Uint8Array): number {
  let s1 = adler & 0xffff;
  let s2 = (adler >>> 16) & 0xffff;
  const MOD = 65521;
  let i = 0;
  const len = bytes.length;
  while (i < len) {
    const chunkEnd = Math.min(len, i + 5552);
    while (i < chunkEnd) {
      s1 += bytes[i++];
      s2 += s1;
    }
    s1 %= MOD;
    s2 %= MOD;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(data, 8);
  let crc = 0xffffffff;
  crc = crc32Update(crc, chunk.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, (crc ^ 0xffffffff) >>> 0, false);
  return chunk;
}

/**
 * Applies fast lossless PNG Sub filter (filter type 1) to a single RGBA or RGB scanline.
 * Significantly improves deflate compression on banners, UI, typography, and solid fills.
 */
function filterPngRowSub(srcRow: Uint8Array, bpp: 3 | 4, outRow: Uint8Array): void {
  outRow[0] = 1; // Sub filter
  const len = srcRow.length;
  for (let i = 0; i < bpp; i++) {
    outRow[1 + i] = srcRow[i];
  }
  for (let i = bpp; i < len; i++) {
    outRow[1 + i] = (srcRow[i] - srcRow[i - bpp]) & 0xff;
  }
}

/**
 * Compresses filtered scanlines incrementally into zlib-wrapped IDAT chunks using the
 * native browser/Node `CompressionStream('deflate')` when available, with a lossless
 * pure-JS zlib stored-block fallback so encoding always succeeds even in restricted runtimes.
 */
export interface StreamingEncoderOptions {
  onChunk?: (chunk: Uint8Array) => void | Promise<void>;
  colorProfile?: string;
}

export interface StreamingPngWriter {
  pushStrip(rgba: Uint8Array, rows: number): Promise<void>;
  finish(): Promise<Blob>;
  abort(): void;
}

export function createStreamingPngWriter(
  width: number,
  height: number,
  dpi = 72,
  includeAlpha = true,
  options?: StreamingEncoderOptions
): StreamingPngWriter {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const safeDpi = Math.round(clampDpi(dpi, 72));
  const bpp: 3 | 4 = includeAlpha ? 4 : 3;
  const colorType = includeAlpha ? 6 : 2;
  const rowBytes = safeW * bpp;
  const filteredRowLen = rowBytes + 1;

  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, safeW, false);
  ihdrView.setUint32(4, safeH, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter: adaptive
  ihdr[12] = 0; // interlace: none

  // pHYs chunk preserves exact physical print dimensions (pixels per meter)
  const ppm = Math.round(safeDpi / 0.0254);
  const phys = new Uint8Array(9);
  const physView = new DataView(phys.buffer);
  physView.setUint32(0, ppm, false);
  physView.setUint32(4, ppm, false);
  phys[8] = 1; // meters

  const onChunk = options?.onChunk;
  const chunks: Uint8Array[] = [];
  let sinkChain: Promise<void> = Promise.resolve();
  let totalWrittenBytes = 0;

  const emitBytes = (bytes: Uint8Array) => {
    totalWrittenBytes += bytes.byteLength;
    if (onChunk) {
      sinkChain = sinkChain.then(() => onChunk(bytes));
    } else {
      chunks.push(bytes);
    }
  };

  emitBytes(signature);
  emitBytes(makePngChunk('IHDR', ihdr));
  if (!options?.colorProfile || options.colorProfile.toLowerCase().includes('srgb')) {
    // sRGB chunk (Perceptual rendering intent = 0) preserves color profile metadata in PNG
    emitBytes(makePngChunk('sRGB', new Uint8Array([0])));
  }
  emitBytes(makePngChunk('pHYs', phys));

  // Check native CompressionStream('deflate') support (Chrome/Edge/Firefox/Safari/Node 18+)
  const hasCompressionStream = typeof CompressionStream === 'function';
  let streamWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
  let readerDone: Promise<void> | null = null;
  let fallbackAdler = 1;
  let useNativeStream = false;

  if (hasCompressionStream) {
    try {
      const cs = new CompressionStream('deflate');
      streamWriter = cs.writable.getWriter() as WritableStreamDefaultWriter<Uint8Array>;
      const reader = cs.readable.getReader();
      useNativeStream = true;

      readerDone = (async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            emitBytes(makePngChunk('IDAT', value));
          }
        }
      })();
    } catch {
      useNativeStream = false;
      streamWriter = null;
      readerDone = null;
    }
  }

  if (!useNativeStream) {
    // Pure-JS zlib header (CMF=0x78, FLG=0x01 for uncompressed deflate blocks)
    emitBytes(makePngChunk('IDAT', new Uint8Array([0x78, 0x01])));
  }

  const rgbScratch = bpp === 3 ? new Uint8Array(rowBytes) : null;
  const filteredScratch = new Uint8Array(filteredRowLen);
  let aborted = false;

  const writeFallbackDeflateBlocks = (rawBytes: Uint8Array, isFinal: boolean) => {
    const MAX_BLOCK = 65535;
    let offset = 0;
    while (offset < rawBytes.length || (isFinal && offset === 0 && rawBytes.length === 0)) {
      const size = Math.min(MAX_BLOCK, rawBytes.length - offset);
      const lastBlock = isFinal && offset + size >= rawBytes.length;
      const block = new Uint8Array(5 + size);
      block[0] = lastBlock ? 1 : 0;
      block[1] = size & 0xff;
      block[2] = (size >>> 8) & 0xff;
      const nlen = (~size) & 0xffff;
      block[3] = nlen & 0xff;
      block[4] = (nlen >>> 8) & 0xff;
      if (size > 0) {
        block.set(rawBytes.subarray(offset, offset + size), 5);
      }
      emitBytes(makePngChunk('IDAT', block));
      offset += size;
      if (size === 0) break;
    }
  };

  return {
    async pushStrip(rgba: Uint8Array, rows: number): Promise<void> {
      if (aborted) return;
      const stripFiltered = new Uint8Array(rows * filteredRowLen);
      for (let r = 0; r < rows; r++) {
        const srcStart = r * safeW * 4;
        let rowView: Uint8Array;
        if (bpp === 4) {
          rowView = rgba.subarray(srcStart, srcStart + rowBytes);
        } else {
          const out = rgbScratch!;
          let sp = srcStart;
          let dp = 0;
          for (let x = 0; x < safeW; x++) {
            out[dp++] = rgba[sp++];
            out[dp++] = rgba[sp++];
            out[dp++] = rgba[sp++];
            sp++;
          }
          rowView = out;
        }
        filterPngRowSub(rowView, bpp, filteredScratch);
        stripFiltered.set(filteredScratch, r * filteredRowLen);
      }

      if (useNativeStream && streamWriter) {
        await streamWriter.write(stripFiltered);
      } else {
        fallbackAdler = adler32Update(fallbackAdler, stripFiltered);
        writeFallbackDeflateBlocks(stripFiltered, false);
      }
      if (onChunk) await sinkChain;
    },

    async finish(): Promise<Blob> {
      if (aborted) throw new Error('PNG export cancelled');
      if (useNativeStream && streamWriter && readerDone) {
        await streamWriter.close();
        await readerDone;
      } else {
        writeFallbackDeflateBlocks(new Uint8Array(0), true);
        const trailer = new Uint8Array(4);
        new DataView(trailer.buffer).setUint32(0, fallbackAdler >>> 0, false);
        emitBytes(makePngChunk('IDAT', trailer));
      }
      emitBytes(makePngChunk('IEND', new Uint8Array(0)));
      await sinkChain;
      if (onChunk) {
        return new Blob([], { type: 'image/png' });
      }
      const blob = new Blob(chunks as unknown as BlobPart[], { type: 'image/png' });
      chunks.length = 0;
      void totalWrittenBytes;
      return blob;
    },

    abort(): void {
      aborted = true;
      chunks.length = 0;
      if (streamWriter) {
        try {
          void streamWriter.abort();
        } catch {
          // ignore
        }
      }
    },
  };
}

/**
 * Convenience helper to assemble a single full-resolution PNG Blob directly from RGBA row-strip arrays.
 */
export async function buildStreamingPngBlobFromStrips(
  width: number,
  height: number,
  stripChunks: Array<{ data: Uint8Array; rows: number }>,
  dpi = 72,
  includeAlpha = true,
  options?: { colorProfile?: string }
): Promise<Blob> {
  const writer = createStreamingPngWriter(width, height, dpi, includeAlpha, options);
  for (const strip of stripChunks) {
    await writer.pushStrip(strip.data, strip.rows);
  }
  return writer.finish();
}

// ---------- Streaming Baseline JPEG Encoder (ITU-T T.81, 4:4:4, JFIF APP0 DPI) ----------

const STD_DC_LUM_NRCODES = [0, 0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const STD_DC_LUM_VALUES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const STD_AC_LUM_NRCODES = [0, 0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
const STD_AC_LUM_VALUES = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
  0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
  0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
  0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
  0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
  0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
  0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
];

const STD_DC_CHR_NRCODES = [0, 0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
const STD_DC_CHR_VALUES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const STD_AC_CHR_NRCODES = [0, 0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77];
const STD_AC_CHR_VALUES = [
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
  0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
  0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
  0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
  0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
  0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
  0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
  0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
  0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
  0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
];

const ZIGZAG = [
  0, 1, 5, 6, 14, 15, 27, 28,
  2, 4, 7, 13, 16, 26, 29, 42,
  3, 8, 12, 17, 25, 30, 41, 43,
  9, 11, 18, 24, 31, 40, 44, 53,
  10, 19, 23, 32, 39, 45, 52, 54,
  20, 22, 33, 38, 46, 51, 55, 60,
  21, 34, 37, 47, 50, 56, 59, 61,
  35, 36, 48, 49, 57, 58, 62, 63,
];

const BASE_LUM_QUANT = [
  16, 11, 10, 16, 24, 40, 51, 61,
  12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77,
  24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99,
];

const BASE_CHR_QUANT = [
  17, 18, 24, 47, 99, 99, 99, 99,
  18, 21, 26, 66, 99, 99, 99, 99,
  24, 26, 56, 99, 99, 99, 99, 99,
  47, 66, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
];

const AAN_SCALE = [
  1.0, 1.387039845, 1.306562965, 1.175875602,
  1.0, 0.785694958, 0.541196100, 0.275899379,
];

function computeHuffmanTable(nrcodes: number[], values: number[]): Array<[number, number]> {
  const table: Array<[number, number]> = [];
  let code = 0;
  let pos = 0;
  for (let len = 1; len <= 16; len++) {
    for (let j = 0; j < nrcodes[len]; j++) {
      table[values[pos++]] = [code, len];
      code++;
    }
    code <<= 1;
  }
  return table;
}

const YDC_HT = computeHuffmanTable(STD_DC_LUM_NRCODES, STD_DC_LUM_VALUES);
const UVDC_HT = computeHuffmanTable(STD_DC_CHR_NRCODES, STD_DC_CHR_VALUES);
const YAC_HT = computeHuffmanTable(STD_AC_LUM_NRCODES, STD_AC_LUM_VALUES);
const UVAC_HT = computeHuffmanTable(STD_AC_CHR_NRCODES, STD_AC_CHR_VALUES);

const CAT_CODE = new Int16Array(65535);
const CAT_LEN = new Uint8Array(65535);
{
  let nrLower = 1;
  let nrUpper = 2;
  for (let cat = 1; cat <= 15; cat++) {
    for (let nr = nrLower; nr < nrUpper; nr++) {
      CAT_LEN[32767 + nr] = cat;
      CAT_CODE[32767 + nr] = nr;
      CAT_LEN[32767 - nr] = cat;
      CAT_CODE[32767 - nr] = nrUpper - 1 - nr;
    }
    nrLower <<= 1;
    nrUpper <<= 1;
  }
}

function forwardDctBlock(data: Float64Array, fdtbl: Float64Array, outZigzag: Int32Array): void {
  let off = 0;
  // Pass 1: rows
  for (let i = 0; i < 8; i++) {
    const tmp0 = data[off] + data[off + 7];
    const tmp7 = data[off] - data[off + 7];
    const tmp1 = data[off + 1] + data[off + 6];
    const tmp6 = data[off + 1] - data[off + 6];
    const tmp2 = data[off + 2] + data[off + 5];
    const tmp5 = data[off + 2] - data[off + 5];
    const tmp3 = data[off + 3] + data[off + 4];
    const tmp4 = data[off + 3] - data[off + 4];

    const tmp10 = tmp0 + tmp3;
    const tmp13 = tmp0 - tmp3;
    const tmp11 = tmp1 + tmp2;
    const tmp12 = tmp1 - tmp2;

    data[off] = tmp10 + tmp11;
    data[off + 4] = tmp10 - tmp11;

    const z1 = (tmp12 + tmp13) * 0.707106781;
    data[off + 2] = tmp13 + z1;
    data[off + 6] = tmp13 - z1;

    const t10 = tmp4 + tmp5;
    const t11 = tmp5 + tmp6;
    const t12 = tmp6 + tmp7;

    const z5 = (t10 - t12) * 0.382683433;
    const z2 = 0.541196100 * t10 + z5;
    const z4 = 1.306562965 * t12 + z5;
    const z3 = t11 * 0.707106781;

    const z11 = tmp7 + z3;
    const z13 = tmp7 - z3;

    data[off + 5] = z13 + z2;
    data[off + 3] = z13 - z2;
    data[off + 1] = z11 + z4;
    data[off + 7] = z11 - z4;
    off += 8;
  }

  // Pass 2: columns
  for (let i = 0; i < 8; i++) {
    const tmp0 = data[i] + data[i + 56];
    const tmp7 = data[i] - data[i + 56];
    const tmp1 = data[i + 8] + data[i + 48];
    const tmp6 = data[i + 8] - data[i + 48];
    const tmp2 = data[i + 16] + data[i + 40];
    const tmp5 = data[i + 16] - data[i + 40];
    const tmp3 = data[i + 24] + data[i + 32];
    const tmp4 = data[i + 24] - data[i + 32];

    const tmp10 = tmp0 + tmp3;
    const tmp13 = tmp0 - tmp3;
    const tmp11 = tmp1 + tmp2;
    const tmp12 = tmp1 - tmp2;

    data[i] = tmp10 + tmp11;
    data[i + 32] = tmp10 - tmp11;

    const z1 = (tmp12 + tmp13) * 0.707106781;
    data[i + 16] = tmp13 + z1;
    data[i + 48] = tmp13 - z1;

    const t10 = tmp4 + tmp5;
    const t11 = tmp5 + tmp6;
    const t12 = tmp6 + tmp7;

    const z5 = (t10 - t12) * 0.382683433;
    const z2 = 0.541196100 * t10 + z5;
    const z4 = 1.306562965 * t12 + z5;
    const z3 = t11 * 0.707106781;

    const z11 = tmp7 + z3;
    const z13 = tmp7 - z3;

    data[i + 40] = z13 + z2;
    data[i + 24] = z13 - z2;
    data[i + 8] = z11 + z4;
    data[i + 56] = z11 - z4;
  }

  for (let i = 0; i < 64; i++) {
    const val = data[i] * fdtbl[i];
    outZigzag[ZIGZAG[i]] = val > 0 ? (val + 0.5) | 0 : (val - 0.5) | 0;
  }
}

export interface StreamingJpegWriter {
  pushStrip(rgba: Uint8Array, rows: number): void;
  flushSink?: () => Promise<void>;
  finish(): Blob;
  finishAsync?: () => Promise<Blob>;
  abort(): void;
}

/**
 * Maximum dimensions permitted by the JPEG (SOF0) specification (16-bit unsigned width/height).
 */
export const JPEG_MAX_DIMENSION = 65_535;

/**
 * Creates a streaming Baseline JPEG writer (4:4:4 YCbCr for razor-sharp typography & graphics,
 * JFIF APP0 DPI density preserved, zero full-document canvas or buffer allocation).
 */
export function createStreamingJpegWriter(
  width: number,
  height: number,
  quality = 0.92,
  dpi = 72,
  options?: StreamingEncoderOptions
): StreamingJpegWriter {
  const safeW = Math.max(1, Math.min(JPEG_MAX_DIMENSION, Math.round(width)));
  const safeH = Math.max(1, Math.min(JPEG_MAX_DIMENSION, Math.round(height)));
  const safeDpi = Math.max(1, Math.min(65535, Math.round(dpi)));
  const qPct = Math.max(1, Math.min(100, Math.round(quality <= 1 ? quality * 100 : quality)));
  const scaleFactor = qPct < 50 ? Math.floor(5000 / qPct) : 200 - qPct * 2;

  const yTable = new Uint8Array(64);
  const uvTable = new Uint8Array(64);
  const fdtblY = new Float64Array(64);
  const fdtblUV = new Float64Array(64);

  for (let i = 0; i < 64; i++) {
    const yq = Math.max(1, Math.min(255, Math.floor((BASE_LUM_QUANT[i] * scaleFactor + 50) / 100)));
    const cq = Math.max(1, Math.min(255, Math.floor((BASE_CHR_QUANT[i] * scaleFactor + 50) / 100)));
    yTable[ZIGZAG[i]] = yq;
    uvTable[ZIGZAG[i]] = cq;
  }
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const i = r * 8 + c;
      const s = 1 / (AAN_SCALE[r] * AAN_SCALE[c] * 8);
      fdtblY[i] = s / yTable[ZIGZAG[i]];
      fdtblUV[i] = s / uvTable[ZIGZAG[i]];
    }
  }

  const onChunk = options?.onChunk;
  const outChunks: Uint8Array[] = [];
  let sinkChain: Promise<void> = Promise.resolve();
  const FLUSH_SIZE = 256 * 1024;
  let byteBuf = new Uint8Array(FLUSH_SIZE);
  let bufPos = 0;
  let bitAcc = 0;
  let bitCount = 0;
  let aborted = false;

  const flushBuf = (force = false) => {
    if (bufPos === 0) return;
    if (force || bufPos >= FLUSH_SIZE - 4096) {
      const slice = byteBuf.slice(0, bufPos);
      if (onChunk) {
        sinkChain = sinkChain.then(() => onChunk(slice));
      } else {
        outChunks.push(slice);
      }
      bufPos = 0;
    }
  };

  const writeByte = (b: number) => {
    if (bufPos >= FLUSH_SIZE) flushBuf(true);
    byteBuf[bufPos++] = b & 0xff;
  };

  const writeWord = (w: number) => {
    writeByte((w >>> 8) & 0xff);
    writeByte(w & 0xff);
  };

  const writeBits = (code: number, length: number) => {
    let pos = bitCount;
    let acc = bitAcc;
    for (let i = length - 1; i >= 0; i--) {
      acc = (acc << 1) | ((code >>> i) & 1);
      pos++;
      if (pos === 8) {
        writeByte(acc);
        if (acc === 0xff) writeByte(0x00); // JPEG byte stuffing
        pos = 0;
        acc = 0;
      }
    }
    bitCount = pos;
    bitAcc = acc;
  };

  const writeHeader = () => {
    // SOI
    writeWord(0xffd8);
    // JFIF APP0 (density unit = 1 -> dots per inch)
    writeWord(0xffe0);
    writeWord(16);
    writeByte(0x4a); writeByte(0x46); writeByte(0x49); writeByte(0x46); writeByte(0x00); // "JFIF\0"
    writeByte(1); writeByte(1);
    writeByte(1); // units = DPI
    writeWord(safeDpi);
    writeWord(safeDpi);
    writeByte(0); writeByte(0);

    // DQT (Y & UV)
    writeWord(0xffdb);
    writeWord(132);
    writeByte(0);
    for (let i = 0; i < 64; i++) writeByte(yTable[i]);
    writeByte(1);
    for (let i = 0; i < 64; i++) writeByte(uvTable[i]);

    // SOF0 (Baseline DCT, 3 components, 4:4:4 sampling 0x11)
    writeWord(0xffc0);
    writeWord(17);
    writeByte(8);
    writeWord(safeH);
    writeWord(safeW);
    writeByte(3);
    writeByte(1); writeByte(0x11); writeByte(0);
    writeByte(2); writeByte(0x11); writeByte(1);
    writeByte(3); writeByte(0x11); writeByte(1);

    // DHT
    const writeDht = (tc: number, nrcodes: number[], vals: number[]) => {
      writeWord(0xffc4);
      writeWord(2 + 1 + 16 + vals.length);
      writeByte(tc);
      for (let i = 1; i <= 16; i++) writeByte(nrcodes[i]);
      for (let i = 0; i < vals.length; i++) writeByte(vals[i]);
    };
    writeDht(0x00, STD_DC_LUM_NRCODES, STD_DC_LUM_VALUES);
    writeDht(0x10, STD_AC_LUM_NRCODES, STD_AC_LUM_VALUES);
    writeDht(0x01, STD_DC_CHR_NRCODES, STD_DC_CHR_VALUES);
    writeDht(0x11, STD_AC_CHR_NRCODES, STD_AC_CHR_VALUES);

    // SOS
    writeWord(0xffda);
    writeWord(12);
    writeByte(3);
    writeByte(1); writeByte(0x00);
    writeByte(2); writeByte(0x11);
    writeByte(3); writeByte(0x11);
    writeByte(0); writeByte(63); writeByte(0);
  };

  writeHeader();

  const yBlock = new Float64Array(64);
  const uBlock = new Float64Array(64);
  const vBlock = new Float64Array(64);
  const zz = new Int32Array(64);

  let dcY = 0;
  let dcU = 0;
  let dcV = 0;

  const encodeBlock = (
    block: Float64Array,
    fdtbl: Float64Array,
    prevDc: number,
    dcHt: Array<[number, number]>,
    acHt: Array<[number, number]>
  ): number => {
    forwardDctBlock(block, fdtbl, zz);
    const diff = zz[0] - prevDc;
    if (diff === 0) {
      writeBits(dcHt[0][0], dcHt[0][1]);
    } else {
      const idx = 32767 + Math.max(-32767, Math.min(32767, diff));
      const cat = CAT_LEN[idx];
      writeBits(dcHt[cat][0], dcHt[cat][1]);
      writeBits(CAT_CODE[idx], cat);
    }
    let endPos = 63;
    while (endPos > 0 && zz[endPos] === 0) endPos--;
    if (endPos === 0) {
      writeBits(acHt[0x00][0], acHt[0x00][1]); // EOB
      return zz[0];
    }
    let i = 1;
    while (i <= endPos) {
      const start = i;
      while (zz[i] === 0 && i <= endPos) i++;
      let nrZero = i - start;
      if (nrZero >= 16) {
        const lng = nrZero >>> 4;
        for (let m = 0; m < lng; m++) writeBits(acHt[0xf0][0], acHt[0xf0][1]);
        nrZero &= 0x0f;
      }
      const idx = 32767 + Math.max(-32767, Math.min(32767, zz[i]));
      const cat = CAT_LEN[idx];
      writeBits(acHt[(nrZero << 4) + cat][0], acHt[(nrZero << 4) + cat][1]);
      writeBits(CAT_CODE[idx], cat);
      i++;
    }
    if (endPos !== 63) writeBits(acHt[0x00][0], acHt[0x00][1]);
    return zz[0];
  };

  // Pending partial band (< 8 rows) carried across pushStrip calls so arbitrary strip heights work seamlessly!
  const rowByteLen = safeW * 4;
  let pending = new Uint8Array(8 * rowByteLen);
  let pendingRows = 0;
  let writtenRows = 0;

  const encodeEightRowBand = (band: Uint8Array, validRows: number) => {
    const blocksX = Math.ceil(safeW / 8);
    for (let bx = 0; bx < blocksX; bx++) {
      const px0 = bx * 8;
      let k = 0;
      for (let ry = 0; ry < 8; ry++) {
        const srcY = ry < validRows ? ry : Math.max(0, validRows - 1);
        const rowOff = srcY * rowByteLen;
        for (let rx = 0; rx < 8; rx++) {
          const srcX = px0 + rx < safeW ? px0 + rx : safeW - 1;
          const p = rowOff + srcX * 4;
          const r = band[p];
          const g = band[p + 1];
          const b = band[p + 2];
          const a = band[p + 3];
          // Composite alpha cleanly over white background for JPEG
          const cr = a === 255 ? r : Math.round((r * a + 255 * (255 - a)) / 255);
          const cg = a === 255 ? g : Math.round((g * a + 255 * (255 - a)) / 255);
          const cb = a === 255 ? b : Math.round((b * a + 255 * (255 - a)) / 255);

          yBlock[k] = 0.299 * cr + 0.587 * cg + 0.114 * cb - 128;
          uBlock[k] = -0.168736 * cr - 0.331264 * cg + 0.5 * cb;
          vBlock[k] = 0.5 * cr - 0.418688 * cg - 0.081312 * cb;
          k++;
        }
      }
      dcY = encodeBlock(yBlock, fdtblY, dcY, YDC_HT, YAC_HT);
      dcU = encodeBlock(uBlock, fdtblUV, dcU, UVDC_HT, UVAC_HT);
      dcV = encodeBlock(vBlock, fdtblUV, dcV, UVDC_HT, UVAC_HT);
    }
    flushBuf(false);
  };

  return {
    pushStrip(rgba: Uint8Array, rows: number): void {
      if (aborted || rows <= 0) return;
      let rowOffset = 0;
      let remaining = rows;

      while (remaining > 0 && writtenRows < safeH) {
        if (pendingRows > 0) {
          const take = Math.min(8 - pendingRows, remaining);
          pending.set(rgba.subarray(rowOffset * rowByteLen, (rowOffset + take) * rowByteLen), pendingRows * rowByteLen);
          pendingRows += take;
          rowOffset += take;
          remaining -= take;
          writtenRows += take;
          if (pendingRows === 8) {
            encodeEightRowBand(pending, 8);
            pendingRows = 0;
          }
        } else if (remaining >= 8) {
          const band = rgba.subarray(rowOffset * rowByteLen, (rowOffset + 8) * rowByteLen);
          encodeEightRowBand(band, 8);
          rowOffset += 8;
          remaining -= 8;
          writtenRows += 8;
        } else {
          pending.set(rgba.subarray(rowOffset * rowByteLen, (rowOffset + remaining) * rowByteLen), 0);
          pendingRows = remaining;
          rowOffset += remaining;
          writtenRows += remaining;
          remaining = 0;
        }
      }
    },

    async flushSink(): Promise<void> {
      await sinkChain;
    },

    finish(): Blob {
      if (aborted) throw new Error('JPEG export cancelled');
      if (pendingRows > 0) {
        encodeEightRowBand(pending, pendingRows);
        pendingRows = 0;
      }
      // Pad final byte with 1-bits per JPEG spec
      if (bitCount > 0) {
        const padBits = 8 - bitCount;
        const padded = ((bitAcc << padBits) | ((1 << padBits) - 1)) & 0xff;
        writeByte(padded);
        if (padded === 0xff) writeByte(0x00);
        bitCount = 0;
        bitAcc = 0;
      }
      // EOI
      writeWord(0xffd9);
      flushBuf(true);
      const blob = new Blob(outChunks as unknown as BlobPart[], { type: 'image/jpeg' });
      outChunks.length = 0;
      pending = new Uint8Array(0);
      return blob;
    },

    async finishAsync(): Promise<Blob> {
      const blob = this.finish();
      await sinkChain;
      return blob;
    },

    abort(): void {
      aborted = true;
      outChunks.length = 0;
      pending = new Uint8Array(0);
    },
  };
}

export function buildStreamingJpegBlobFromStrips(
  width: number,
  height: number,
  stripChunks: Array<{ data: Uint8Array; rows: number }>,
  quality = 0.92,
  dpi = 72
): Blob {
  const writer = createStreamingJpegWriter(width, height, quality, dpi);
  for (const strip of stripChunks) {
    writer.pushStrip(strip.data, strip.rows);
  }
  return writer.finish();
}
