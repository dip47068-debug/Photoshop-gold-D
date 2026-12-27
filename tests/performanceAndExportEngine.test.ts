import test from 'node:test';
import assert from 'node:assert/strict';
import {
  antiFreezeWatchdog,
  computeAdaptivePreviewScale,
  getPerformanceModeSpec,
} from '../src/engine/performanceEngine';
import {
  decodeTIFF,
  decodeTIFFWithLayers,
  encodeTIFF,
  exportDocumentToSvg,
  serializeAutosaveProject,
} from '../src/engine/fileFormats';
import { createPixelBuffer, defaultTransform } from '../src/engine/compositor';
import { DocumentState } from '../src/engine/types';
import { DEFAULT_PREFERENCES } from '../src/engine/storage';

function makeVectorDoc(): DocumentState {
  const now = Date.now();
  return {
    id: 'doc_perf_export',
    name: 'Vector & TIFF Doc',
    width: 120,
    height: 90,
    dpi: 300,
    colorMode: 'RGB',
    colorProfile: 'sRGB IEC61966-2.1',
    softProofing: false,
    layers: [
      {
        id: 'bg',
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
        pixels: createPixelBuffer(120, 90, '#0f172a'),
        styles: {},
      },
    ],
    activeLayerId: 'bg',
    selection: null,
    lastSelection: null,
    savedSelections: [],
    paths: [
      {
        id: 'curve1',
        name: 'Bezier Curve',
        closed: true,
        points: [
          { x: 10, y: 10, inX: 0, inY: 20, outX: 30, outY: 0 },
          { x: 110, y: 10, inX: 90, inY: 0, outX: 110, outY: 40 },
          { x: 60, y: 80, inX: 90, inY: 80, outX: 30, outY: 80 },
        ],
      },
    ],
    activePathId: 'curve1',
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
  };
}

test('performanceMode specs and adaptive preview scaling differentiate low-end, balanced, and pro quality modes', () => {
  const low = getPerformanceModeSpec('low-end');
  const bal = getPerformanceModeSpec('balanced');
  const pro = getPerformanceModeSpec('high-quality');

  assert.equal(low.useFastLivePreview, true);
  assert.equal(pro.useFastLivePreview, false);
  assert.ok(low.maxCacheBytesMb < bal.maxCacheBytesMb && bal.maxCacheBytesMb < pro.maxCacheBytesMb);

  const lowScale = computeAdaptivePreviewScale(10000, 8000, {
    ...DEFAULT_PREFERENCES,
    performance: { ...DEFAULT_PREFERENCES.performance, performanceMode: 'low-end' },
  });
  const proScale = computeAdaptivePreviewScale(10000, 8000, {
    ...DEFAULT_PREFERENCES,
    performance: { ...DEFAULT_PREFERENCES.performance, performanceMode: 'high-quality', previewQuality: 'high' },
  });
  assert.ok(lowScale < 1 && proScale >= lowScale);

  antiFreezeWatchdog.recordRenderDuration(250);
  const stats = antiFreezeWatchdog.getStats();
  assert.ok(stats.stallCount >= 1);
});

test('TIFF PackBits lossless encoding + DPI IFD tags + Tag 37724 layered round-trip & 16-bit decode', () => {
  const doc = makeVectorDoc();
  const buf = createPixelBuffer(32, 24, '#ffffff');
  buf.data[0] = 255;
  buf.data[1] = 128;
  buf.data[2] = 64;
  buf.data[3] = 255;

  const serialized = serializeAutosaveProject(doc);
  const uncompBytes = encodeTIFF(buf, serialized, { dpi: 300, compression: 'none' });
  const packBytes = encodeTIFF(buf, serialized, { dpi: 300, compression: 'packbits' });
  assert.ok(packBytes.length < uncompBytes.length, 'PackBits TIFF should compress uniform regions losslessly');

  const flat = decodeTIFF(packBytes);
  assert.equal(flat.width, 32);
  assert.equal(flat.height, 24);
  assert.equal(flat.data[0], 255);
  assert.equal(flat.data[1], 128);
  assert.equal(flat.data[2], 64);

  const layered = decodeTIFFWithLayers(packBytes, 'pack_test.tif');
  assert.ok(layered.document);
  assert.equal(layered.document!.paths.length, 1);

  // Verify XResolution (Tag 282) Rational numerator = 300 is present in IFD
  const view = new DataView(packBytes.buffer, packBytes.byteOffset, packBytes.byteLength);
  const ifdOff = view.getUint32(4, true);
  const tagCount = view.getUint16(ifdOff, true);
  let xRes = 0;
  for (let i = 0; i < tagCount; i++) {
    const entry = ifdOff + 2 + i * 12;
    if (view.getUint16(entry, true) === 282) {
      const valOff = view.getUint32(entry + 8, true);
      xRes = view.getUint32(valOff, true) / view.getUint32(valOff + 4, true);
    }
  }
  assert.equal(xRes, 300);

  // Decode 16-bit Little-Endian RGB TIFF sample (high byte quantized to 8-bit)
  const tiff16 = new Uint8Array(8 + 6 + 2 + 7 * 12 + 4);
  const dv16 = new DataView(tiff16.buffer);
  tiff16[0] = 0x49;
  tiff16[1] = 0x49;
  dv16.setUint16(2, 42, true);
  dv16.setUint32(4, 14, true);
  // 1x1 16-bit pixel: R=0xAB00, G=0xCD00, B=0xEF00
  dv16.setUint16(8, 0xab00, true);
  dv16.setUint16(10, 0xcd00, true);
  dv16.setUint16(12, 0xef00, true);
  dv16.setUint16(14, 7, true);
  const wTag = (idx: number, tag: number, type: number, cnt: number, val: number) => {
    const o = 16 + idx * 12;
    dv16.setUint16(o, tag, true);
    dv16.setUint16(o + 2, type, true);
    dv16.setUint32(o + 4, cnt, true);
    dv16.setUint32(o + 8, val, true);
  };
  wTag(0, 256, 4, 1, 1);
  wTag(1, 257, 4, 1, 1);
  wTag(2, 258, 3, 1, 16);
  wTag(3, 259, 3, 1, 1);
  wTag(4, 273, 4, 1, 8);
  wTag(5, 277, 3, 1, 3);
  wTag(6, 279, 4, 1, 6);
  const decoded16 = decodeTIFF(tiff16);
  assert.equal(decoded16.data[0], 0xab);
  assert.equal(decoded16.data[1], 0xcd);
  assert.equal(decoded16.data[2], 0xef);
});

test('exportDocumentToSvg serializes cubic Bezier curves accurately using C commands', () => {
  const doc = makeVectorDoc();
  const svg = exportDocumentToSvg({ ...doc, layers: [] });
  assert.ok(svg.includes('data-dpi="300"'));
  assert.ok(svg.includes('C 30 0, 90 0, 110 10'), 'SVG vector path must preserve cubic Bezier control handles');
});
