import type {
  DirtyRect,
  HistoryEntry,
  Layer,
  LayerStyles,
  PixelBuffer,
  PixelHistoryDelta,
  TileDeltaPatch,
} from './types';
import { clampDirtyRect, rleCompressRgba, rleDecompressRgba } from './memoryPool';

export const DEFAULT_HISTORY_TILE_SIZE = 256;

/**
 * Fast structural clone of LayerStyles — avoids slow JSON.parse(JSON.stringify(...))
 * which stalls main thread on documents with dozens/hundreds of layers.
 */
export function cloneStylesFast(styles: LayerStyles): LayerStyles {
  if (!styles) return {};
  const out: LayerStyles = {};
  if (styles.blendingOptions) {
    out.blendingOptions = {
      ...styles.blendingOptions,
      channels: { ...styles.blendingOptions.channels },
    };
  }
  if (styles.bevelEmboss) out.bevelEmboss = { ...styles.bevelEmboss };
  if (styles.stroke) out.stroke = { ...styles.stroke };
  if (styles.innerShadow) out.innerShadow = { ...styles.innerShadow };
  if (styles.innerGlow) out.innerGlow = { ...styles.innerGlow };
  if (styles.satin) out.satin = { ...styles.satin };
  if (styles.colorOverlay) out.colorOverlay = { ...styles.colorOverlay };
  if (styles.gradientOverlay) out.gradientOverlay = { ...styles.gradientOverlay };
  if (styles.patternOverlay) out.patternOverlay = { ...styles.patternOverlay };
  if (styles.outerGlow) out.outerGlow = { ...styles.outerGlow };
  if (styles.dropShadow) out.dropShadow = { ...styles.dropShadow };
  return out;
}

/**
 * Lightweight structural-sharing layer snapshot for History.
 * Shares immutable PixelBuffer references across unchanged history steps (O(1) RAM per layer)
 * and uses fast typed style cloning instead of JSON.parse/stringify.
 */
export function cloneLayersStructural(layers: Layer[]): Layer[] {
  const out = new Array<Layer>(layers.length);
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    out[i] = {
      ...layer,
      transform: { ...layer.transform },
      vectorMask: layer.vectorMask ? layer.vectorMask.map((p) => ({ ...p })) : undefined,
      text: layer.text ? { ...layer.text } : undefined,
      shape: layer.shape
        ? {
            ...layer.shape,
            points: layer.shape.points ? layer.shape.points.map((p) => ({ ...p })) : undefined,
          }
        : undefined,
      adjustment: layer.adjustment
        ? {
            ...layer.adjustment,
            curvePoints: layer.adjustment.curvePoints?.map((p) => ({ ...p })),
          }
        : undefined,
      fill: layer.fill ? { ...layer.fill } : undefined,
      styles: cloneStylesFast(layer.styles),
      tiledSource: layer.tiledSource ? { ...layer.tiledSource } : undefined,
    };
  }
  return out;
}

function extractTileRgba(buf: PixelBuffer, x: number, y: number, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  const src = buf.data;
  const srcStride = buf.width * 4;
  const rowBytes = w * 4;
  const colOff = x * 4;
  for (let row = 0; row < h; row++) {
    const sStart = (y + row) * srcStride + colOff;
    out.set(src.subarray(sStart, sStart + rowBytes), row * rowBytes);
  }
  return out;
}

function writeTileRgba(buf: PixelBuffer, x: number, y: number, w: number, h: number, rgba: Uint8Array): void {
  const dst = buf.data;
  const dstStride = buf.width * 4;
  const rowBytes = w * 4;
  const colOff = x * 4;
  for (let row = 0; row < h; row++) {
    const sStart = row * rowBytes;
    const dStart = (y + row) * dstStride + colOff;
    dst.set(rgba.subarray(sStart, sStart + rowBytes), dStart);
  }
}

function tilesDiffer(
  a: PixelBuffer,
  b: PixelBuffer,
  x: number,
  y: number,
  w: number,
  h: number
): boolean {
  const aData = a.data;
  const bData = b.data;
  const stride = a.width * 4;
  const colOff = x * 4;
  const rowBytes = w * 4;

  // Fast 32-bit word compare when aligned
  const canUse32 = (aData.byteOffset & 3) === 0 && (bData.byteOffset & 3) === 0;
  if (canUse32) {
    const a32 = new Uint32Array(aData.buffer, aData.byteOffset, aData.byteLength >>> 2);
    const b32 = new Uint32Array(bData.buffer, bData.byteOffset, bData.byteLength >>> 2);
    const wStride = a.width;
    for (let row = 0; row < h; row++) {
      const start = (y + row) * wStride + x;
      const end = start + w;
      for (let i = start; i < end; i++) {
        if (a32[i] !== b32[i]) return true;
      }
    }
    return false;
  }

  for (let row = 0; row < h; row++) {
    const start = (y + row) * stride + colOff;
    const end = start + rowBytes;
    for (let i = start; i < end; i++) {
      if (aData[i] !== bData[i]) return true;
    }
  }
  return false;
}

/**
 * Computes a lossless, RLE-compressed 256×256 tile-difference patch between two same-size PixelBuffers.
 * If `dirtyRect` is provided, only tiles intersecting that region are inspected (O(touched area)).
 * Returns null if buffers have mismatched dimensions or if delta exceeds 65% of full buffer size.
 */
export function computeTileDelta(params: {
  before: PixelBuffer;
  after: PixelBuffer;
  layerId: string;
  isMask: boolean;
  dirtyRect?: DirtyRect | null;
  tileSize?: number;
  prevName?: string;
  nextName?: string;
  prevEditsApplied?: boolean;
  nextEditsApplied?: boolean;
}): PixelHistoryDelta | null {
  const { before, after, layerId, isMask } = params;
  if (before.width !== after.width || before.height !== after.height) return null;
  if (before.data.byteLength !== after.data.byteLength) return null;

  const width = before.width;
  const height = before.height;
  const tileSize = Math.max(64, Math.min(512, Math.round(params.tileSize ?? DEFAULT_HISTORY_TILE_SIZE)));
  const region = clampDirtyRect(params.dirtyRect, width, height) ?? { x: 0, y: 0, width, height };

  const tx0 = Math.floor(region.x / tileSize);
  const ty0 = Math.floor(region.y / tileSize);
  const tx1 = Math.floor((region.x + region.width - 1) / tileSize);
  const ty1 = Math.floor((region.y + region.height - 1) / tileSize);

  const patches: TileDeltaPatch[] = [];
  let compressedBytes = 0;
  const rawEquivalentBytes = before.data.byteLength;
  const maxUsefulDeltaBytes = Math.floor(rawEquivalentBytes * 0.72);

  for (let ty = ty0; ty <= ty1; ty++) {
    const py = ty * tileSize;
    const ph = Math.min(tileSize, height - py);
    for (let tx = tx0; tx <= tx1; tx++) {
      const px = tx * tileSize;
      const pw = Math.min(tileSize, width - px);
      if (!tilesDiffer(before, after, px, py, pw, ph)) continue;

      const beforeRaw = extractTileRgba(before, px, py, pw, ph);
      const afterRaw = extractTileRgba(after, px, py, pw, ph);
      const beforeEnc = rleCompressRgba(beforeRaw).data;
      const afterEnc = rleCompressRgba(afterRaw).data;

      compressedBytes += beforeEnc.byteLength + afterEnc.byteLength;
      if (compressedBytes > maxUsefulDeltaBytes && rawEquivalentBytes > 1024 * 1024) {
        // Edit changed nearly the entire layer — fall back to a clean full snapshot
        return null;
      }

      patches.push({
        tx,
        ty,
        x: px,
        y: py,
        width: pw,
        height: ph,
        before: beforeEnc,
        after: afterEnc,
      });
    }
  }

  return {
    layerId,
    isMask,
    width,
    height,
    tileSize,
    patches,
    compressedBytes,
    rawEquivalentBytes,
    prevName: params.prevName,
    nextName: params.nextName,
    prevEditsApplied: params.prevEditsApplied,
    nextEditsApplied: params.nextEditsApplied,
  };
}

/**
 * Applies a tile delta onto a PixelBuffer (mutating `target` in place).
 */
export function applyTileDeltaInPlace(
  target: PixelBuffer,
  delta: PixelHistoryDelta,
  direction: 'undo' | 'redo'
): boolean {
  if (target.width !== delta.width || target.height !== delta.height) return false;
  const patches = delta.patches;
  for (let i = 0; i < patches.length; i++) {
    const p = patches[i];
    const encoded = direction === 'undo' ? p.before : p.after;
    const raw = rleDecompressRgba(encoded, p.width * p.height * 4);
    writeTileRgba(target, p.x, p.y, p.width, p.height, raw);
  }
  return true;
}

/**
 * Returns a new PixelBuffer with the tile delta applied (non-mutating, safe for React & caches).
 */
export function applyTileDeltaClone(
  source: PixelBuffer,
  delta: PixelHistoryDelta,
  direction: 'undo' | 'redo'
): PixelBuffer {
  const next: PixelBuffer = {
    width: source.width,
    height: source.height,
    data: source.data.slice(),
  };
  applyTileDeltaInPlace(next, delta, direction);
  return next;
}

/**
 * Resolves exact document layers when navigating history from `fromIndex` to `toIndex`.
 * Supports seamless mixed chains of full snapshots AND compact tile-difference delta entries!
 */
export function resolveHistoryNavigation(params: {
  currentLayers: Layer[];
  history: HistoryEntry[];
  fromIndex: number;
  toIndex: number;
}): {
  layers: Layer[];
  activeLayerId: string | null;
  canvasWidth: number;
  canvasHeight: number;
  appliedDeltas: boolean;
  dirtyRect: DirtyRect | null;
  targetLayerId: string | null;
} | null {
  const { currentLayers, history, fromIndex, toIndex } = params;
  const targetEntry = history[toIndex];
  if (!targetEntry) return null;

  // Check if we can step purely through pixelDelta entries between fromIndex and toIndex
  if (fromIndex !== toIndex && fromIndex >= 0 && fromIndex < history.length) {
    const steppingBack = toIndex < fromIndex;
    const lo = steppingBack ? toIndex + 1 : fromIndex + 1;
    const hi = steppingBack ? fromIndex : toIndex;
    let allDeltas = true;
    for (let i = lo; i <= hi; i++) {
      if (!history[i]?.pixelDelta) {
        allDeltas = false;
        break;
      }
    }

    if (allDeltas) {
      const nextLayers = cloneLayersStructural(currentLayers);
      // Track which layer/mask buffers we have already cloned so multi-step jumps allocate only once per layer!
      const clonedKeys = new Set<string>();
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      let lastLayerId: string | null = null;

      const stepIndices: number[] = [];
      if (steppingBack) {
        for (let i = fromIndex; i > toIndex; i--) stepIndices.push(i);
      } else {
        for (let i = fromIndex + 1; i <= toIndex; i++) stepIndices.push(i);
      }

      let ok = true;
      for (const idx of stepIndices) {
        const delta = history[idx].pixelDelta!;
        const direction: 'undo' | 'redo' = steppingBack ? 'undo' : 'redo';
        const layerIdx = nextLayers.findIndex((l) => l.id === delta.layerId);
        if (layerIdx < 0) {
          ok = false;
          break;
        }
        const layer = nextLayers[layerIdx];
        const bufKey = `${delta.layerId}:${delta.isMask ? 'm' : 'p'}`;
        let targetBuf = delta.isMask ? layer.mask : layer.pixels;
        if (!targetBuf || targetBuf.width !== delta.width || targetBuf.height !== delta.height) {
          ok = false;
          break;
        }
        if (!clonedKeys.has(bufKey)) {
          targetBuf = {
            width: targetBuf.width,
            height: targetBuf.height,
            data: targetBuf.data.slice(),
          };
          clonedKeys.add(bufKey);
          if (delta.isMask) layer.mask = targetBuf;
          else layer.pixels = targetBuf;
        }
        applyTileDeltaInPlace(targetBuf, delta, direction);

        if (steppingBack && delta.prevName !== undefined) layer.name = delta.prevName;
        if (!steppingBack && delta.nextName !== undefined) layer.name = delta.nextName;
        if (layer.tiledSource) {
          if (steppingBack && delta.prevEditsApplied !== undefined) {
            layer.tiledSource = { ...layer.tiledSource, editsApplied: delta.prevEditsApplied };
          } else if (!steppingBack && delta.nextEditsApplied !== undefined) {
            layer.tiledSource = { ...layer.tiledSource, editsApplied: delta.nextEditsApplied };
          }
        }

        lastLayerId = delta.layerId;
        for (const p of delta.patches) {
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x + p.width > maxX) maxX = p.x + p.width;
          if (p.y + p.height > maxY) maxY = p.y + p.height;
        }
      }

      if (ok) {
        return {
          layers: nextLayers,
          activeLayerId: targetEntry.activeLayerId,
          canvasWidth: targetEntry.canvasWidth,
          canvasHeight: targetEntry.canvasHeight,
          appliedDeltas: true,
          dirtyRect: minX < maxX && minY < maxY ? { x: minX, y: minY, width: maxX - minX, height: maxY - minY } : null,
          targetLayerId: lastLayerId,
        };
      }
    }
  }

  // Fallback for full snapshots or jumps spanning mixed snapshot + delta entries:
  // find the nearest preceding non-delta snapshot and replay deltas forward.
  let anchorIdx = toIndex;
  while (anchorIdx > 0 && history[anchorIdx]?.pixelDelta) {
    anchorIdx--;
  }
  const anchor = history[anchorIdx];
  const rebuilt = cloneLayersStructural(anchor.layers);
  if (anchorIdx < toIndex) {
    const clonedKeys = new Set<string>();
    for (let i = anchorIdx + 1; i <= toIndex; i++) {
      const delta = history[i].pixelDelta;
      if (!delta) {
        // Encountered an unexpected full snapshot — restart from it
        const snapLayers = cloneLayersStructural(history[i].layers);
        rebuilt.length = 0;
        rebuilt.push(...snapLayers);
        clonedKeys.clear();
        continue;
      }
      const layer = rebuilt.find((l) => l.id === delta.layerId);
      if (!layer) continue;
      let targetBuf = delta.isMask ? layer.mask : layer.pixels;
      if (!targetBuf || targetBuf.width !== delta.width || targetBuf.height !== delta.height) continue;
      const bufKey = `${delta.layerId}:${delta.isMask ? 'm' : 'p'}`;
      if (!clonedKeys.has(bufKey)) {
        targetBuf = {
          width: targetBuf.width,
          height: targetBuf.height,
          data: targetBuf.data.slice(),
        };
        clonedKeys.add(bufKey);
        if (delta.isMask) layer.mask = targetBuf;
        else layer.pixels = targetBuf;
      }
      applyTileDeltaInPlace(targetBuf, delta, 'redo');
      if (delta.nextName !== undefined) layer.name = delta.nextName;
      if (layer.tiledSource && delta.nextEditsApplied !== undefined) {
        layer.tiledSource = { ...layer.tiledSource, editsApplied: delta.nextEditsApplied };
      }
    }
  }

  return {
    layers: rebuilt,
    activeLayerId: targetEntry.activeLayerId,
    canvasWidth: targetEntry.canvasWidth,
    canvasHeight: targetEntry.canvasHeight,
    appliedDeltas: false,
    dirtyRect: null,
    targetLayerId: targetEntry.pixelDelta?.layerId ?? null,
  };
}

/**
 * Computes total unique ArrayBuffer bytes + compressed TileDelta bytes retained exclusively
 * by history snapshots (excluding buffers still referenced by live document layers).
 */
export function computeExclusiveHistoryBytes(
  liveLayers: Layer[],
  history: HistoryEntry[]
): number {
  const liveBuffers = new Set<ArrayBufferLike>();
  for (let i = 0; i < liveLayers.length; i++) {
    const l = liveLayers[i];
    if (l.pixels?.data?.buffer) liveBuffers.add(l.pixels.data.buffer);
    if (l.mask?.data?.buffer) liveBuffers.add(l.mask.data.buffer);
    if (l.smartSource?.pixels?.data?.buffer) liveBuffers.add(l.smartSource.pixels.data.buffer);
  }

  const counted = new Set<ArrayBufferLike>();
  let bytes = 0;
  for (let h = 0; h < history.length; h++) {
    const entry = history[h];
    if (entry.pixelDelta) {
      bytes += entry.pixelDelta.compressedBytes;
    }
    const layers = entry.layers;
    for (let i = 0; i < layers.length; i++) {
      const l = layers[i];
      const bufs: Array<PixelBuffer | undefined> = [l.pixels, l.mask, l.smartSource?.pixels];
      for (const b of bufs) {
        if (!b?.data?.buffer) continue;
        const ab = b.data.buffer;
        if (liveBuffers.has(ab) || counted.has(ab)) continue;
        counted.add(ab);
        bytes += b.data.byteLength;
      }
    }
  }
  return bytes;
}

/**
 * Returns real tile-delta compression savings summary across the current history stack.
 */
export function getHistoryDeltaStats(history: HistoryEntry[]): {
  deltaEntryCount: number;
  patchCount: number;
  compressedBytes: number;
  rawEquivalentBytes: number;
  savedBytes: number;
  savingsPct: number;
} {
  let deltaEntryCount = 0;
  let patchCount = 0;
  let compressedBytes = 0;
  let rawEquivalentBytes = 0;
  for (let i = 0; i < history.length; i++) {
    const d = history[i].pixelDelta;
    if (!d) continue;
    deltaEntryCount++;
    patchCount += d.patches.length;
    compressedBytes += d.compressedBytes;
    rawEquivalentBytes += d.rawEquivalentBytes;
  }
  const savedBytes = Math.max(0, rawEquivalentBytes - compressedBytes);
  const savingsPct = rawEquivalentBytes > 0 ? Math.round((savedBytes / rawEquivalentBytes) * 100) : 0;
  return { deltaEntryCount, patchCount, compressedBytes, rawEquivalentBytes, savedBytes, savingsPct };
}

/**
 * Materializes a new base snapshot when pruning `dropped` (H[0]) while `next` (H[1])
 * is a tile-delta entry referencing H[0]'s base buffer, preserving 100% Undo fidelity.
 */
function rebaseDroppedDeltaHead(dropped: HistoryEntry, next: HistoryEntry, tail: HistoryEntry[]): HistoryEntry {
  const delta = next.pixelDelta;
  if (!delta) return next;

  const baseLayer = dropped.layers.find((l) => l.id === delta.layerId);
  const baseBuf = baseLayer ? (delta.isMask ? baseLayer.mask : baseLayer.pixels) : undefined;
  if (!baseBuf || baseBuf.width !== delta.width || baseBuf.height !== delta.height) {
    return { ...next, pixelDelta: undefined };
  }

  const materialized = applyTileDeltaClone(baseBuf, delta, 'redo');
  const nextLayers = cloneLayersStructural(next.layers);
  const targetLayer = nextLayers.find((l) => l.id === delta.layerId);
  if (targetLayer) {
    if (delta.isMask) targetLayer.mask = materialized;
    else targetLayer.pixels = materialized;
    if (delta.nextName !== undefined) targetLayer.name = delta.nextName;
    if (targetLayer.tiledSource && delta.nextEditsApplied !== undefined) {
      targetLayer.tiledSource = { ...targetLayer.tiledSource, editsApplied: delta.nextEditsApplied };
    }
  }

  // Update subsequent chained delta entries that shared the old base buffer so they release it too
  const oldAb = baseBuf.data.buffer;
  for (let i = 0; i < tail.length; i++) {
    const entry = tail[i];
    if (!entry.pixelDelta) break;
    const l = entry.layers.find((x) => x.id === delta.layerId);
    if (!l) continue;
    const b = delta.isMask ? l.mask : l.pixels;
    if (b?.data?.buffer === oldAb) {
      if (delta.isMask) l.mask = materialized;
      else l.pixels = materialized;
    }
  }

  return {
    ...next,
    layers: nextLayers,
    pixelDelta: undefined,
  };
}

/**
 * Prunes oldest history entries automatically so history never exceeds either:
 *  - maxStates (user/profile state limit), OR
 *  - ramBudgetBytes (memory cap protecting low-RAM PCs from OOM crashes).
 * Rebases tile-delta chains cleanly when dropping the oldest entry so Undo never breaks.
 * Always preserves at least 2 states (current + previous) so Undo always works.
 */
export function pruneHistoryToBudget(
  liveLayers: Layer[],
  history: HistoryEntry[],
  maxStates: number,
  ramBudgetBytes: number
): HistoryEntry[] {
  const safeMax = Math.max(2, Math.floor(maxStates));
  let pruned = history;

  const dropHead = () => {
    const dropped = pruned[0];
    const next = pruned[1];
    const tail = pruned.slice(2);
    const rebased = next.pixelDelta ? rebaseDroppedDeltaHead(dropped, next, tail) : next;
    pruned = [rebased, ...tail];
  };

  while (pruned.length > safeMax) {
    dropHead();
  }

  if (ramBudgetBytes > 0 && pruned.length > 2) {
    let exclusive = computeExclusiveHistoryBytes(liveLayers, pruned);
    let guard = 0;
    while (exclusive > ramBudgetBytes && pruned.length > 2 && guard < 256) {
      guard++;
      dropHead();
      exclusive = computeExclusiveHistoryBytes(liveLayers, pruned);
    }
  }
  return pruned;
}

/**
 * Rapidly records a command-aware history snapshot with structural sharing,
 * compact tile-difference deltas for raster edits, and automatic coalescing for repeated micro-edits.
 */
export function recordHistoryEntry(params: {
  liveLayers: Layer[];
  history: HistoryEntry[];
  historyIndex: number;
  label: string;
  activeLayerId: string | null;
  canvasWidth: number;
  canvasHeight: number;
  maxStates: number;
  ramBudgetBytes: number;
  now?: number;
  coalesceWindowMs?: number;
  /** Optional precomputed tile delta for a raster/mask edit (avoids full-layer RAM retention!) */
  pixelDelta?: PixelHistoryDelta | null;
}): { history: HistoryEntry[]; historyIndex: number } {
  const {
    liveLayers,
    history,
    historyIndex,
    label,
    activeLayerId,
    canvasWidth,
    canvasHeight,
    maxStates,
    ramBudgetBytes,
    pixelDelta,
  } = params;
  const now = params.now ?? Date.now();
  const coalesceMs = params.coalesceWindowMs ?? 350;

  const trimmed = history.slice(0, Math.max(0, historyIndex + 1));
  const last = trimmed[trimmed.length - 1];

  // For a tile-delta entry, share the previous entry's base buffer reference on the edited layer
  // instead of retaining the brand-new full PixelBuffer inside history[]!
  let snapshotLayers: Layer[];
  if (pixelDelta && last) {
    const prevLayer = last.layers.find((l) => l.id === pixelDelta.layerId);
    const prevBuf = prevLayer ? (pixelDelta.isMask ? prevLayer.mask : prevLayer.pixels) : undefined;
    snapshotLayers = cloneLayersStructural(liveLayers).map((l) => {
      if (l.id !== pixelDelta.layerId || !prevBuf) return l;
      return pixelDelta.isMask ? { ...l, mask: prevBuf } : { ...l, pixels: prevBuf };
    });
  } else {
    snapshotLayers = cloneLayersStructural(liveLayers);
  }

  const entry: HistoryEntry = {
    id: `hist_${now}_${Math.random().toString(36).slice(2, 6)}`,
    label,
    timestamp: now,
    layers: snapshotLayers,
    activeLayerId,
    canvasWidth,
    canvasHeight,
    pixelDelta: pixelDelta ?? undefined,
  };

  // Coalesce burst micro-edits with the exact same label & active layer (e.g., rapid arrow nudges)
  const canCoalesce =
    !pixelDelta &&
    Boolean(last) &&
    !last.pixelDelta &&
    trimmed.length > 1 &&
    last.label === label &&
    last.activeLayerId === activeLayerId &&
    last.canvasWidth === canvasWidth &&
    last.canvasHeight === canvasHeight &&
    now - last.timestamp <= coalesceMs &&
    /^(Opacity|Fill Opacity|Blend|Nudge|Slider|Move|Edit Text|Layer Style)/i.test(label);

  const combined = canCoalesce ? [...trimmed.slice(0, -1), entry] : [...trimmed, entry];
  const nextHistory = pruneHistoryToBudget(liveLayers, combined, maxStates, ramBudgetBytes);
  return {
    history: nextHistory,
    historyIndex: nextHistory.length - 1,
  };
}
