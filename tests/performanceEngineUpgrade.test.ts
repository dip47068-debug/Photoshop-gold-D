import test from 'node:test';
import assert from 'node:assert/strict';
import {
  byteBufferPool,
  clearAllMemoryPools,
  getMemoryPoolStats,
  rleCompressRgba,
  rleDecompressRgba,
} from '../src/engine/memoryPool';
import {
  computeExclusiveHistoryBytes,
  computeTileDelta,
  getHistoryDeltaStats,
  recordHistoryEntry,
  resolveHistoryNavigation,
} from '../src/engine/historyManager';
import {
  assessFormatExportFeasibility,
  planExportStrips,
  validateLargeFormatDocument,
} from '../src/engine/largeFormatEngine';
import { createDocumentFromDimensions } from '../src/engine/templates';
import {
  DEFAULT_BRUSH_PRESETS,
  drawGradientBuffer,
  floodFillBuffer,
  stampBrushDab,
  strokeBrushLine,
} from '../src/engine/brushEngine';
import { getProfileBudget } from '../src/engine/performanceEngine';
import { DEFAULT_PREFERENCES } from '../src/engine/storage';
import type { HistoryEntry, Layer, PixelBuffer, SelectionMask } from '../src/engine/types';

function makeSolidBuffer(width: number, height: number, r: number, g: number, b: number, a = 255): PixelBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return { width, height, data };
}

function makeLayer(id: string, pixels: PixelBuffer): Layer {
  return {
    id,
    name: id,
    type: 'pixel',
    visible: true,
    locked: false,
    lockedPixels: false,
    opacity: 100,
    fillOpacity: 100,
    blendMode: 'normal',
    parentId: null,
    clippingMask: false,
    transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, skewX: 0, skewY: 0, flipH: false, flipV: false },
    pixels,
    styles: {},
    maskEnabled: false,
  };
}

function cloneBuf(buf: PixelBuffer): PixelBuffer {
  return { width: buf.width, height: buf.height, data: buf.data.slice() };
}

test('RLE RGBA codec is bit-exact lossless on solid, sparse, and noisy tiles', () => {
  // 1. Solid 256×256 white tile (262,144 bytes) should compress by >95%
  const solid = new Uint8Array(256 * 256 * 4);
  solid.fill(255);
  const solidEnc = rleCompressRgba(solid);
  assert.equal(solidEnc.compressed, true);
  assert.ok(solidEnc.data.byteLength < solid.byteLength * 0.05, `Expected >95% savings, got ${solidEnc.data.byteLength}`);
  assert.deepEqual(rleDecompressRgba(solidEnc.data, solid.byteLength), solid);

  // 2. Sparse tile (mostly transparent with a few colored strokes)
  const sparse = new Uint8Array(256 * 256 * 4);
  for (let x = 20; x < 60; x++) {
    const idx = (100 * 256 + x) * 4;
    sparse[idx] = 240;
    sparse[idx + 1] = 40;
    sparse[idx + 2] = 90;
    sparse[idx + 3] = 255;
  }
  const sparseEnc = rleCompressRgba(sparse);
  assert.equal(sparseEnc.compressed, true);
  assert.ok(sparseEnc.data.byteLength < sparse.byteLength * 0.05);
  assert.deepEqual(rleDecompressRgba(sparseEnc.data, sparse.byteLength), sparse);

  // 3. Random noisy tile falls back to raw (+1 byte header max) and round-trips bit-exact
  const noisy = new Uint8Array(128 * 128 * 4);
  let seed = 1337;
  for (let i = 0; i < noisy.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    noisy[i] = seed & 255;
  }
  const noisyEnc = rleCompressRgba(noisy);
  assert.ok(noisyEnc.data.byteLength <= noisy.byteLength + 1);
  assert.deepEqual(rleDecompressRgba(noisyEnc.data, noisy.byteLength), noisy);
});

test('Shared byteBufferPool reuses buffers, enforces caps, and clears cleanly', () => {
  clearAllMemoryPools();
  const a = byteBufferPool.acquireUint8(1024 * 64, true);
  byteBufferPool.releaseUint8(a);
  const b = byteBufferPool.acquireUint8(1024 * 64, true);
  assert.equal(a.buffer, b.buffer, 'Expected pool to reuse released ArrayBuffer');
  byteBufferPool.releaseUint8(b);

  const stats = getMemoryPoolStats();
  assert.ok(stats.bufferPoolHits >= 1);
  assert.ok(stats.totalPooledBytes > 0);

  const freed = clearAllMemoryPools();
  assert.ok(freed > 0);
  assert.equal(getMemoryPoolStats().totalPooledBytes, 0);
});

test('Tile-difference history compresses 50 continuous brush/eraser strokes and round-trips bit-exact', () => {
  const W = 2048;
  const H = 1536; // 12 MB per uncompressed full snapshot -> 50 strokes = 600 MB naive!
  const initialBuf = makeSolidBuffer(W, H, 245, 245, 245, 255);
  const layer0 = makeLayer('layer_bg', initialBuf);
  const baseLayers = [layer0];

  let history: HistoryEntry[] = [
    {
      id: 'h0',
      label: 'Initial',
      timestamp: 1,
      layers: baseLayers,
      activeLayerId: layer0.id,
      canvasWidth: W,
      canvasHeight: H,
    },
  ];
  let historyIndex = 0;
  let liveLayers = baseLayers;
  const expectedSnapshots: PixelBuffer[] = [cloneBuf(initialBuf)];

  const brush = { ...DEFAULT_BRUSH_PRESETS[1], size: 42, hardness: 80, opacity: 95, flow: 100 };
  const eraser = { ...DEFAULT_BRUSH_PRESETS[1], size: 32, hardness: 90, opacity: 100, flow: 100 };

  const TOTAL_STROKES = 50;
  for (let i = 1; i <= TOTAL_STROKES; i++) {
    const prevBuf = liveLayers[0].pixels!;
    const nextBuf = cloneBuf(prevBuf);
    const x0 = 60 + ((i * 73) % (W - 200));
    const y0 = 60 + ((i * 59) % (H - 200));
    const x1 = x0 + 35;
    const y1 = y0 + 25;

    if (i % 5 === 0) {
      strokeBrushLine(nextBuf, x0, y0, x1, y1, eraser, '#000000', { eraser: true });
    } else {
      strokeBrushLine(nextBuf, x0, y0, x1, y1, brush, '#e11d48');
    }

    const dirtyRect = {
      x: Math.max(0, Math.min(x0, x1) - 60),
      y: Math.max(0, Math.min(y0, y1) - 60),
      width: Math.abs(x1 - x0) + 120,
      height: Math.abs(y1 - y0) + 120,
    };
    const delta = computeTileDelta({
      before: prevBuf,
      after: nextBuf,
      layerId: layer0.id,
      isMask: false,
      dirtyRect,
      tileSize: 256,
    });
    assert.ok(delta && delta.patches.length > 0, `Stroke ${i} should yield compact tile delta`);

    liveLayers = [{ ...liveLayers[0], pixels: nextBuf }];
    const rec = recordHistoryEntry({
      liveLayers,
      history,
      historyIndex,
      label: i % 5 === 0 ? 'eraser stroke' : 'brush stroke',
      activeLayerId: layer0.id,
      canvasWidth: W,
      canvasHeight: H,
      maxStates: 60,
      ramBudgetBytes: 512 * 1024 * 1024,
      pixelDelta: delta,
    });
    history = rec.history;
    historyIndex = rec.historyIndex;
    expectedSnapshots.push(cloneBuf(nextBuf));
  }

  // Assert dramatic RAM savings vs naive full-buffer snapshots (51 * 12 MB = 612 MB)
  const naiveBytes = expectedSnapshots.length * W * H * 4;
  const exclusiveHistoryBytes = computeExclusiveHistoryBytes(liveLayers, history);
  const deltaStats = getHistoryDeltaStats(history);
  assert.equal(deltaStats.deltaEntryCount, TOTAL_STROKES);
  assert.ok(
    exclusiveHistoryBytes < naiveBytes * 0.12,
    `Expected tile-delta history (<12% of naive ${naiveBytes}), got ${exclusiveHistoryBytes} (${((exclusiveHistoryBytes / naiveBytes) * 100).toFixed(1)}%)`
  );
  assert.ok(deltaStats.savingsPct >= 95, `Expected >=95% delta savings, got ${deltaStats.savingsPct}%`);

  // Verify bit-exact Undo back through ALL 50 strokes
  for (let i = TOTAL_STROKES - 1; i >= 0; i--) {
    const res = resolveHistoryNavigation({
      currentLayers: liveLayers,
      history,
      fromIndex: historyIndex,
      toIndex: i,
    });
    assert.ok(res, `Undo to ${i} must succeed`);
    liveLayers = res.layers;
    historyIndex = i;
    assert.deepEqual(liveLayers[0].pixels!.data, expectedSnapshots[i].data, `Undo mismatch at step ${i}`);
  }

  // Verify bit-exact Redo forward through ALL 50 strokes
  for (let i = 1; i <= TOTAL_STROKES; i++) {
    const res = resolveHistoryNavigation({
      currentLayers: liveLayers,
      history,
      fromIndex: historyIndex,
      toIndex: i,
    });
    assert.ok(res, `Redo to ${i} must succeed`);
    liveLayers = res.layers;
    historyIndex = i;
    assert.deepEqual(liveLayers[0].pixels!.data, expectedSnapshots[i].data, `Redo mismatch at step ${i}`);
  }

  // Verify multi-step arbitrary jump backward then forward
  const jumpBack = resolveHistoryNavigation({
    currentLayers: liveLayers,
    history,
    fromIndex: historyIndex,
    toIndex: 12,
  });
  assert.ok(jumpBack);
  assert.deepEqual(jumpBack.layers[0].pixels!.data, expectedSnapshots[12].data);

  const jumpFwd = resolveHistoryNavigation({
    currentLayers: jumpBack.layers,
    history,
    fromIndex: 12,
    toIndex: 47,
  });
  assert.ok(jumpFwd);
  assert.deepEqual(jumpFwd.layers[0].pixels!.data, expectedSnapshots[47].data);
});

test('History pruning safely rebases tile-delta head without losing Undo/Redo integrity', () => {
  const W = 512;
  const H = 512;
  const baseBuf = makeSolidBuffer(W, H, 100, 150, 200, 255);
  let liveLayers = [makeLayer('l1', baseBuf)];
  let history: HistoryEntry[] = [
    {
      id: 'h0',
      label: 'Initial',
      timestamp: 0,
      layers: liveLayers,
      activeLayerId: 'l1',
      canvasWidth: W,
      canvasHeight: H,
    },
  ];
  let historyIndex = 0;
  const saved: PixelBuffer[] = [cloneBuf(baseBuf)];
  const brush = { ...DEFAULT_BRUSH_PRESETS[1], size: 24, hardness: 100, opacity: 100, flow: 100 };

  for (let i = 1; i <= 10; i++) {
    const prev = liveLayers[0].pixels!;
    const next = cloneBuf(prev);
    stampBrushDab(next, 40 + i * 35, 256, brush, '#000000');
    const delta = computeTileDelta({ before: prev, after: next, layerId: 'l1', isMask: false });
    liveLayers = [{ ...liveLayers[0], pixels: next }];
    const rec = recordHistoryEntry({
      liveLayers,
      history,
      historyIndex,
      label: `stroke ${i}`,
      activeLayerId: 'l1',
      canvasWidth: W,
      canvasHeight: H,
      maxStates: 4, // Forces aggressive head rebasing!
      ramBudgetBytes: 64 * 1024 * 1024,
      pixelDelta: delta,
    });
    history = rec.history;
    historyIndex = rec.historyIndex;
    saved.push(cloneBuf(next));
  }

  assert.equal(history.length, 4);
  assert.equal(history[0].pixelDelta, undefined, 'Rebased head snapshot must be a self-contained full buffer');

  // Undo back to oldest retained state (index 0 -> original step 7)
  const backToHead = resolveHistoryNavigation({
    currentLayers: liveLayers,
    history,
    fromIndex: historyIndex,
    toIndex: 0,
  });
  assert.ok(backToHead);
  assert.deepEqual(backToHead.layers[0].pixels!.data, saved[7].data, 'Rebased head must match step 7 bit-exact');

  // Redo forward to latest (step 10)
  const forwardToEnd = resolveHistoryNavigation({
    currentLayers: backToHead.layers,
    history,
    fromIndex: 0,
    toIndex: 3,
  });
  assert.ok(forwardToEnd);
  assert.deepEqual(forwardToEnd.layers[0].pixels!.data, saved[10].data, 'Redo after rebase must match step 10 bit-exact');
});

test('100 MP, 115.2 MP (10x8 ft @ 100 DPI), and 300 MP virtual canvases initialize lazily with zero giant bitmaps', () => {
  const cases = [
    { name: '100MP', w: 10000, h: 10000, dpi: 100, expectedMp: 100 },
    { name: '10x8ft@100DPI (115.2MP)', w: 12000, h: 9600, dpi: 100, expectedMp: 115.2 },
    { name: '300MP', w: 20000, h: 15000, dpi: 150, expectedMp: 300 },
  ];

  for (const c of cases) {
    const doc = createDocumentFromDimensions(c.name, c.w, c.h, c.dpi, '#ffffff', undefined, 'RGB');
    assert.equal(doc.width, c.w);
    assert.equal(doc.height, c.h);
    assert.ok(doc.layers.length >= 1, `${c.name} must create visible background layer`);
    assert.equal(doc.layers[0].visible, true);
    assert.equal(doc.layers[0].pixels, undefined, `${c.name} background must stay lazy/procedural (no giant RAM bitmap)`);

    const v = validateLargeFormatDocument(c.w, c.h, 'px', c.dpi, 'RGB');
    assert.equal(v.isVirtualCanvas, true, `${c.name} should engage virtual canvas engine`);
    assert.equal(v.virtualBgBytes, 0, `${c.name} procedural background must use 0 raster bytes`);
    assert.ok(Math.abs(v.megapixels - c.expectedMp) < 0.2);

    const strips = planExportStrips(c.w, c.h, 4096, 4_194_304);
    assert.ok(strips.length >= 1);
    const totalArea = strips.reduce((acc, s) => acc + s.width * s.height, 0);
    assert.equal(totalArea, c.w * c.h, `${c.name} strips must cover exact full pixel area with zero gaps/overlaps`);
  }

  // Verify 115.2 MP (10x8 ft @ 100 DPI) export feasibility across formats
  assert.equal(assessFormatExportFeasibility(12000, 9600, 100, 'png').mode, 'strip-tiles');
  assert.equal(assessFormatExportFeasibility(12000, 9600, 100, 'tiff').mode, 'virtual-master');
  assert.equal(assessFormatExportFeasibility(12000, 9600, 100, 'bigtiff').mode, 'virtual-master');
});

test('Brush, eraser, flood fill, and gradient respect dirty bounds and pool scratch memory', () => {
  const buf = makeSolidBuffer(1024, 1024, 255, 255, 255, 255);
  const before = buf.data.slice();

  // Large 400px brush stamp in top-left corner should NOT touch bottom-right quadrant
  const brush = { ...DEFAULT_BRUSH_PRESETS[1], size: 400, hardness: 100, opacity: 100, flow: 100 };
  stampBrushDab(buf, 220, 220, brush, '#2563eb');
  assert.notEqual(buf.data[(220 * 1024 + 220) * 4], 255);
  assert.equal(buf.data[(950 * 1024 + 950) * 4], before[(950 * 1024 + 950) * 4]);

  // Pooled flood fill mutates connected region without corrupting outside
  clearAllMemoryPools();
  floodFillBuffer(buf, 950, 950, '#10b981', 12, false);
  assert.equal(buf.data[(950 * 1024 + 950) * 4], 16);
  assert.equal(buf.data[(950 * 1024 + 950) * 4 + 1], 185);
  assert.ok(getMemoryPoolStats().bufferPoolCount >= 2, 'Flood fill should return scratch buffers to pool');

  // Selection-clipped gradient modifies ONLY selected bounding box
  const selData = new Uint8ClampedArray(1024 * 1024);
  for (let y = 500; y < 560; y++) {
    for (let x = 500; x < 560; x++) {
      selData[y * 1024 + x] = 255;
    }
  }
  const sel: SelectionMask = { width: 1024, height: 1024, data: selData, bounds: { x: 500, y: 500, width: 60, height: 60 } };
  drawGradientBuffer(buf, 500, 500, 560, 560, '#000000', '#ffffff', 'linear', sel);
  assert.equal(buf.data[(505 * 1024 + 505) * 4] < 40, true, 'Selected corner should receive gradient');
  assert.equal(buf.data[(400 * 1024 + 400) * 4], 16, 'Outside selection must remain untouched');
});

test('Performance budget honors user historyRamBudgetMb override cleanly', () => {
  const customPrefs = {
    ...DEFAULT_PREFERENCES,
    performance: {
      ...DEFAULT_PREFERENCES.performance,
      performanceMode: 'high-quality' as const,
      historyRamBudgetMb: 512,
    },
  };
  const budget = getProfileBudget('high-quality', customPrefs);
  assert.equal(budget.historyRamBudgetMb, 512);
});
