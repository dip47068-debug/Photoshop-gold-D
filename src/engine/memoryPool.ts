import type { DirtyRect } from './types';

/**
 * Shared Memory Pool, RLE Tile Codec & Adaptive Memory-Pressure Guard
 * for Photoshop D's large-document & high-speed brush/eraser pipeline.
 *
 * Strictly bounded by real byte budgets — never claims unlimited RAM.
 */

export interface MemoryPoolStats {
  bufferPoolBytes: number;
  bufferPoolCount: number;
  bufferPoolHits: number;
  bufferPoolMisses: number;
  canvasPoolBytes: number;
  canvasPoolCount: number;
  canvasPoolHits: number;
  canvasPoolMisses: number;
  totalPooledBytes: number;
  maxPoolBytes: number;
}

interface PooledArrayEntry<T extends ArrayBufferView> {
  array: T;
  byteLength: number;
  lastUsedAt: number;
}

const DEFAULT_MAX_BUFFER_POOL_BYTES = 96 * 1024 * 1024; // 96 MB hard cap
const DEFAULT_MAX_CANVAS_POOL_BYTES = 128 * 1024 * 1024; // 128 MB hard cap
const MAX_SINGLE_POOLED_BUFFER_BYTES = 64 * 1024 * 1024; // Avoid hoarding giant one-off buffers

class ByteBufferPool {
  private u8Clamped: Array<PooledArrayEntry<Uint8ClampedArray>> = [];
  private u8: Array<PooledArrayEntry<Uint8Array>> = [];
  private i32: Array<PooledArrayEntry<Int32Array>> = [];
  private currentBytes = 0;
  private maxBytes = DEFAULT_MAX_BUFFER_POOL_BYTES;
  private hits = 0;
  private misses = 0;

  setMaxBytes(bytes: number): void {
    this.maxBytes = Math.max(8 * 1024 * 1024, Math.round(bytes));
    this.evictToBudget();
  }

  acquireUint8Clamped(minLength: number, zeroFill = false): Uint8ClampedArray {
    const idx = this.findBestFit(this.u8Clamped, minLength);
    if (idx >= 0) {
      const entry = this.u8Clamped.splice(idx, 1)[0];
      this.currentBytes -= entry.byteLength;
      this.hits++;
      if (zeroFill) entry.array.fill(0, 0, minLength);
      return entry.array;
    }
    this.misses++;
    return new Uint8ClampedArray(minLength);
  }

  releaseUint8Clamped(arr: Uint8ClampedArray | null | undefined): void {
    if (!arr || arr.byteLength === 0 || arr.byteLength > MAX_SINGLE_POOLED_BUFFER_BYTES) return;
    if (arr.byteLength > this.maxBytes * 0.5) return;
    this.u8Clamped.push({ array: arr, byteLength: arr.byteLength, lastUsedAt: Date.now() });
    this.currentBytes += arr.byteLength;
    this.evictToBudget();
  }

  acquireUint8(minLength: number, zeroFill = true): Uint8Array {
    const idx = this.findBestFit(this.u8, minLength);
    if (idx >= 0) {
      const entry = this.u8.splice(idx, 1)[0];
      this.currentBytes -= entry.byteLength;
      this.hits++;
      if (zeroFill) entry.array.fill(0, 0, minLength);
      return entry.array;
    }
    this.misses++;
    return new Uint8Array(minLength);
  }

  releaseUint8(arr: Uint8Array | null | undefined): void {
    if (!arr || arr.byteLength === 0 || arr.byteLength > MAX_SINGLE_POOLED_BUFFER_BYTES) return;
    if (arr.byteLength > this.maxBytes * 0.5) return;
    this.u8.push({ array: arr, byteLength: arr.byteLength, lastUsedAt: Date.now() });
    this.currentBytes += arr.byteLength;
    this.evictToBudget();
  }

  acquireInt32(minLength: number): Int32Array {
    const idx = this.findBestFit(this.i32, minLength);
    if (idx >= 0) {
      const entry = this.i32.splice(idx, 1)[0];
      this.currentBytes -= entry.byteLength;
      this.hits++;
      return entry.array;
    }
    this.misses++;
    return new Int32Array(minLength);
  }

  releaseInt32(arr: Int32Array | null | undefined): void {
    if (!arr || arr.byteLength === 0 || arr.byteLength > MAX_SINGLE_POOLED_BUFFER_BYTES) return;
    if (arr.byteLength > this.maxBytes * 0.5) return;
    this.i32.push({ array: arr, byteLength: arr.byteLength, lastUsedAt: Date.now() });
    this.currentBytes += arr.byteLength;
    this.evictToBudget();
  }

  private findBestFit<T extends ArrayBufferView & { length: number }>(
    list: Array<PooledArrayEntry<T>>,
    minLength: number
  ): number {
    let bestIdx = -1;
    let bestLen = Infinity;
    const maxAcceptable = Math.max(minLength * 2, minLength + 65536);
    for (let i = 0; i < list.length; i++) {
      const len = list[i].array.length;
      if (len >= minLength && len <= maxAcceptable && len < bestLen) {
        bestLen = len;
        bestIdx = i;
        if (len === minLength) break;
      }
    }
    return bestIdx;
  }

  private evictToBudget(): void {
    while (this.currentBytes > this.maxBytes) {
      // Evict oldest entry across all three buckets
      const candidates: Array<{ list: Array<PooledArrayEntry<ArrayBufferView>>; ts: number }> = [];
      if (this.u8Clamped.length > 0) candidates.push({ list: this.u8Clamped, ts: this.u8Clamped[0].lastUsedAt });
      if (this.u8.length > 0) candidates.push({ list: this.u8, ts: this.u8[0].lastUsedAt });
      if (this.i32.length > 0) candidates.push({ list: this.i32, ts: this.i32[0].lastUsedAt });
      if (candidates.length === 0) break;
      candidates.sort((a, b) => a.ts - b.ts);
      const removed = candidates[0].list.shift();
      if (removed) this.currentBytes -= removed.byteLength;
    }
  }

  clear(): number {
    const freed = this.currentBytes;
    this.u8Clamped = [];
    this.u8 = [];
    this.i32 = [];
    this.currentBytes = 0;
    return freed;
  }

  getStats() {
    return {
      bytes: this.currentBytes,
      count: this.u8Clamped.length + this.u8.length + this.i32.length,
      hits: this.hits,
      misses: this.misses,
      maxBytes: this.maxBytes,
    };
  }
}

export interface PooledStrokeSurface {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  imageData: ImageData | null;
  width: number;
  height: number;
  byteLength: number;
  lastUsedAt: number;
}

/**
 * Reusable canvas + ImageData pool for brush/eraser strokes and fast-blit previews.
 * Prevents allocating & leaking full-layer GPU textures on every pointerdown/pointerup.
 */
class StrokeCanvasPool {
  private surfaces: PooledStrokeSurface[] = [];
  private currentBytes = 0;
  private maxBytes = DEFAULT_MAX_CANVAS_POOL_BYTES;
  private hits = 0;
  private misses = 0;

  setMaxBytes(bytes: number): void {
    this.maxBytes = Math.max(16 * 1024 * 1024, Math.round(bytes));
    this.evictToBudget();
  }

  acquire(width: number, height: number, needImageData = true): PooledStrokeSurface | null {
    if (typeof document === 'undefined') return null;
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));

    // Exact match first (zero GPU reallocation!)
    let idx = this.surfaces.findIndex((s) => s.width === w && s.height === h);
    if (idx >= 0) {
      const s = this.surfaces.splice(idx, 1)[0];
      this.currentBytes -= s.byteLength;
      this.hits++;
      if (needImageData && !s.imageData) {
        s.imageData = s.ctx.createImageData(w, h);
        s.byteLength = w * h * 4 * 2;
      }
      s.lastUsedAt = Date.now();
      return s;
    }

    // Reuse any pooled canvas by resizing it (if within pool)
    if (this.surfaces.length > 0) {
      idx = this.surfaces.length - 1;
      const s = this.surfaces.splice(idx, 1)[0];
      this.currentBytes -= s.byteLength;
      s.canvas.width = w;
      s.canvas.height = h;
      s.width = w;
      s.height = h;
      const ctx = s.canvas.getContext('2d', { willReadFrequently: needImageData });
      if (!ctx) {
        this.disposeSurface(s);
      } else {
        s.ctx = ctx;
        s.imageData = needImageData ? ctx.createImageData(w, h) : null;
        s.byteLength = w * h * 4 * (s.imageData ? 2 : 1);
        s.lastUsedAt = Date.now();
        this.misses++;
        return s;
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: needImageData });
    if (!ctx) {
      canvas.width = 0;
      canvas.height = 0;
      return null;
    }
    const imageData = needImageData ? ctx.createImageData(w, h) : null;
    this.misses++;
    return {
      canvas,
      ctx,
      imageData,
      width: w,
      height: h,
      byteLength: w * h * 4 * (imageData ? 2 : 1),
      lastUsedAt: Date.now(),
    };
  }

  release(surface: PooledStrokeSurface | null | undefined): void {
    if (!surface) return;
    // Never keep single surfaces larger than 64 MB of backing memory in the idle pool
    if (surface.byteLength > this.maxBytes * 0.6 || surface.byteLength > 64 * 1024 * 1024) {
      this.disposeSurface(surface);
      return;
    }
    surface.lastUsedAt = Date.now();
    this.surfaces.push(surface);
    this.currentBytes += surface.byteLength;
    this.evictToBudget();
  }

  private disposeSurface(surface: PooledStrokeSurface): void {
    try {
      surface.canvas.width = 0;
      surface.canvas.height = 0;
    } catch {
      // ignore
    }
    surface.imageData = null;
  }

  private evictToBudget(): void {
    // Keep at most 4 idle surfaces to avoid hoarding GPU texture slots
    while (this.currentBytes > this.maxBytes || this.surfaces.length > 4) {
      this.surfaces.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      const oldest = this.surfaces.shift();
      if (!oldest) break;
      this.currentBytes -= oldest.byteLength;
      this.disposeSurface(oldest);
    }
  }

  clear(): number {
    const freed = this.currentBytes;
    for (const s of this.surfaces) {
      this.disposeSurface(s);
    }
    this.surfaces = [];
    this.currentBytes = 0;
    return freed;
  }

  getStats() {
    return {
      bytes: this.currentBytes,
      count: this.surfaces.length,
      hits: this.hits,
      misses: this.misses,
      maxBytes: this.maxBytes,
    };
  }
}

export const byteBufferPool = new ByteBufferPool();
export const strokeCanvasPool = new StrokeCanvasPool();

export function getMemoryPoolStats(): MemoryPoolStats {
  const buf = byteBufferPool.getStats();
  const cnv = strokeCanvasPool.getStats();
  return {
    bufferPoolBytes: buf.bytes,
    bufferPoolCount: buf.count,
    bufferPoolHits: buf.hits,
    bufferPoolMisses: buf.misses,
    canvasPoolBytes: cnv.bytes,
    canvasPoolCount: cnv.count,
    canvasPoolHits: cnv.hits,
    canvasPoolMisses: cnv.misses,
    totalPooledBytes: buf.bytes + cnv.bytes,
    maxPoolBytes: buf.maxBytes + cnv.maxBytes,
  };
}

export function clearAllMemoryPools(): number {
  return byteBufferPool.clear() + strokeCanvasPool.clear();
}

// ---------- Fast Lossless RGBA Tile RLE Codec (PackBits-style) ----------

/**
 * Compresses an RGBA byte slice using fast 4-byte-pixel PackBits RLE.
 * Uniform/transparent tiles compress by >98%; noisy photo tiles fall back to raw bytes
 * (so output is NEVER larger than input + 1 byte header).
 *
 * Format:
 * - byte[0] === 0: raw uncompressed RGBA payload follows (`rawLength = input.length`)
 * - byte[0] === 1: 4-byte-pixel RLE stream:
 *     control byte `c`:
 *       if `c & 0x80`: repeat next 4-byte pixel `(c & 0x7f) + 1` times (1..128)
 *       else: literal `(c + 1)` pixels follow (`(c + 1) * 4` bytes)
 */
export function rleCompressRgba(src: Uint8Array): { data: Uint8Array; compressed: boolean } {
  const len = src.length;
  if (len < 16 || (len & 3) !== 0) {
    const raw = new Uint8Array(len + 1);
    raw[0] = 0;
    raw.set(src, 1);
    return { data: raw, compressed: false };
  }

  const pixelCount = len >>> 2;
  const maxOut = len; // Bail out early if compression exceeds raw size
  const out = new Uint8Array(maxOut);
  let outPos = 1;
  out[0] = 1;

  const src32 = new Uint32Array(src.buffer, src.byteOffset, pixelCount);
  let i = 0;

  while (i < pixelCount) {
    const px = src32[i];
    // Count run of identical 32-bit RGBA pixels
    let run = 1;
    while (i + run < pixelCount && run < 128 && src32[i + run] === px) {
      run++;
    }

    if (run >= 3) {
      if (outPos + 5 >= maxOut) {
        const raw = new Uint8Array(len + 1);
        raw[0] = 0;
        raw.set(src, 1);
        return { data: raw, compressed: false };
      }
      out[outPos++] = 0x80 | (run - 1);
      const bOff = i << 2;
      out[outPos++] = src[bOff];
      out[outPos++] = src[bOff + 1];
      out[outPos++] = src[bOff + 2];
      out[outPos++] = src[bOff + 3];
      i += run;
    } else {
      // Gather literal pixels until a run of >= 3 starts
      const litStart = i;
      i += run;
      while (i < pixelCount && i - litStart < 128) {
        const cur = src32[i];
        let nextRun = 1;
        while (i + nextRun < pixelCount && nextRun < 3 && src32[i + nextRun] === cur) {
          nextRun++;
        }
        if (nextRun >= 3) break;
        i += 1;
      }
      const litCount = i - litStart;
      const byteLen = litCount << 2;
      if (outPos + 1 + byteLen >= maxOut) {
        const raw = new Uint8Array(len + 1);
        raw[0] = 0;
        raw.set(src, 1);
        return { data: raw, compressed: false };
      }
      out[outPos++] = litCount - 1;
      out.set(src.subarray(litStart << 2, (litStart + litCount) << 2), outPos);
      outPos += byteLen;
    }
  }

  return { data: out.subarray(0, outPos).slice(), compressed: true };
}

export function rleDecompressRgba(encoded: Uint8Array, expectedByteLength: number): Uint8Array {
  if (encoded.length === 0) return new Uint8Array(expectedByteLength);
  const mode = encoded[0];
  if (mode === 0) {
    return encoded.subarray(1, 1 + expectedByteLength);
  }
  const out = new Uint8Array(expectedByteLength);
  const out32 = new Uint32Array(out.buffer, out.byteOffset, expectedByteLength >>> 2);
  let inPos = 1;
  let outPx = 0;
  const maxPx = expectedByteLength >>> 2;

  while (inPos < encoded.length && outPx < maxPx) {
    const ctrl = encoded[inPos++];
    if ((ctrl & 0x80) !== 0) {
      const count = (ctrl & 0x7f) + 1;
      const r = encoded[inPos++];
      const g = encoded[inPos++];
      const b = encoded[inPos++];
      const a = encoded[inPos++];
      const packed = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
      const end = Math.min(maxPx, outPx + count);
      out32.fill(packed, outPx, end);
      outPx = end;
    } else {
      const count = ctrl + 1;
      const byteCount = count << 2;
      const safeBytes = Math.min(byteCount, (maxPx - outPx) << 2, encoded.length - inPos);
      out.set(encoded.subarray(inPos, inPos + safeBytes), outPx << 2);
      inPos += byteCount;
      outPx += count;
    }
  }
  return out;
}

/**
 * Normalizes and clamps a DirtyRect to buffer bounds.
 */
export function clampDirtyRect(rect: DirtyRect | null | undefined, width: number, height: number): DirtyRect | null {
  if (!rect) return null;
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(height, Math.ceil(rect.y + rect.height));
  if (x0 >= x1 || y0 >= y1) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/**
 * Computes the union of two DirtyRects.
 */
export function unionDirtyRect(a: DirtyRect | null, b: DirtyRect | null): DirtyRect | null {
  if (!a) return b;
  if (!b) return a;
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.width, b.x + b.width);
  const y1 = Math.max(a.y + a.height, b.y + b.height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/**
 * Checks real browser JS heap pressure (when exposed by Chromium) and invokes cleanup callback
 * before allocations trigger GC stalls or OOM crashes. Never fakes unlimited RAM.
 */
export function checkHeapPressureAndRecover(
  onPressure: () => void,
  thresholdPct = 82
): { usedMb: number | null; limitMb: number | null; pct: number | null; triggered: boolean } {
  const perfMem =
    typeof performance !== 'undefined'
      ? (performance as { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory
      : undefined;
  if (!perfMem?.usedJSHeapSize || !perfMem?.jsHeapSizeLimit) {
    return { usedMb: null, limitMb: null, pct: null, triggered: false };
  }
  const usedMb = perfMem.usedJSHeapSize / (1024 * 1024);
  const limitMb = perfMem.jsHeapSizeLimit / (1024 * 1024);
  const pct = (usedMb / Math.max(1, limitMb)) * 100;
  if (pct >= thresholdPct) {
    onPressure();
    return { usedMb: Math.round(usedMb), limitMb: Math.round(limitMb), pct: Math.round(pct), triggered: true };
  }
  return { usedMb: Math.round(usedMb), limitMb: Math.round(limitMb), pct: Math.round(pct), triggered: false };
}
