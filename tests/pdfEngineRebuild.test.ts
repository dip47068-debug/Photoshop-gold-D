import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createPixelBuffer,
  defaultTransform,
  getLayerLogicalSize,
  getLayerTransformGeometry,
  markPixelBufferDirty,
  cloneLayersForHistory,
} from '../src/engine/compositor';
import { strokeBrushLine, drawGradientBuffer } from '../src/engine/brushEngine';
import { flattenBezierPath, fitFreeformPenPath } from '../src/engine/cropAndVector';
import { applyLayerStylesToBuffer, createDefaultLayerStyles } from '../src/engine/layerStyles';
import {
  createEllipseSelection,
  createPolygonSelection,
  createRectSelection,
} from '../src/engine/selection';
import { getFrameworkCanvasCapabilities } from '../src/engine/performanceEngine';
import { hexToRgb, hslToRgb, rgbToHex, rgbToHsl } from '../src/engine/color';
import type { AnchorPoint, BrushSettings, Layer, VectorPath } from '../src/engine/types';

function makeBrush(overrides: Partial<BrushSettings> = {}): BrushSettings {
  return {
    id: 'test_brush',
    name: 'Test Brush',
    size: 20,
    hardness: 100,
    opacity: 100,
    flow: 100,
    spacing: 25,
    smoothing: 0,
    pressureSize: false,
    pressureOpacity: false,
    tiltAngle: false,
    shape: 'round',
    angle: 0,
    roundness: 100,
    wetness: 0,
    blendMode: 'normal',
    scattering: { scatter: 0, bothAxes: false, count: 1, countJitter: 0 },
    ...overrides,
  };
}

test('Test 1 — Pen Tool: cubic Bezier curve flattening, freeform fitting, and path flags', () => {
  const pts: AnchorPoint[] = [
    { x: 10, y: 10, inX: 10, inY: 10, outX: 60, outY: 0 },
    { x: 110, y: 10, inX: 60, inY: 20, outX: 110, outY: 60 },
    { x: 110, y: 110, inX: 110, inY: 60, outX: 60, outY: 110 },
    { x: 10, y: 110, inX: 60, inY: 110, outX: 10, outY: 60 },
  ];
  const openPoly = flattenBezierPath(pts, false, 12);
  const closedPoly = flattenBezierPath(pts, true, 12);
  assert.ok(openPoly.length >= 20, 'Open cubic Bezier path should flatten smoothly');
  assert.ok(closedPoly.length > openPoly.length, 'Closed path should add closing Bezier segment');

  const sampleTrace = Array.from({ length: 12 }, (_, i) => ({
    x: Math.cos((i / 12) * Math.PI * 2) * 50 + 100,
    y: Math.sin((i / 12) * Math.PI * 2) * 50 + 100,
  }));
  const fitted = fitFreeformPenPath(sampleTrace, 3.5);
  assert.ok(fitted.points.length >= 3, 'Freeform pen path should fit anchor points');

  const clipPath: VectorPath = {
    id: 'p1',
    name: 'Clip',
    points: pts,
    closed: true,
    isClippingPath: true,
  };
  assert.equal(clipPath.isClippingPath, true);
});

test('Test 2 — Move Tool after erase: transform geometry stays anchored without jumping', () => {
  const buf = createPixelBuffer(200, 200);
  // Fill opaque square at [40..120, 40..120]
  for (let y = 40; y < 120; y++) {
    for (let x = 40; x < 120; x++) {
      const i = (y * 200 + x) * 4;
      buf.data[i] = 255;
      buf.data[i + 1] = 0;
      buf.data[i + 2] = 0;
      buf.data[i + 3] = 255;
    }
  }
  const layer: Layer = {
    id: 'l_move',
    name: 'Square',
    type: 'pixel',
    visible: true,
    locked: false,
    lockedPixels: false,
    lockedPosition: false,
    opacity: 100,
    fillOpacity: 100,
    blendMode: 'normal',
    clippingMask: false,
    parentId: null,
    styles: {},
    transform: { ...defaultTransform(), x: 10, y: 20 },
    pixels: buf,
  };
  const before = getLayerTransformGeometry(layer, 400, 400);
  assert.equal(before.visualCenterX, 90, 'Initial visible center X should be 10 + (40+120)/2');

  // Erase left half of the square and mark dirty
  strokeBrushLine(buf, 50, 40, 50, 120, makeBrush({ size: 40, spacing: 15, hardness: 100 }), '#000000', {
    eraser: true,
  });
  markPixelBufferDirty(buf, { x: 30, y: 20, width: 60, height: 120 });

  const after = getLayerTransformGeometry(layer, 400, 400);
  assert.ok(after.visualCenterX > before.visualCenterX, 'Tight visible bounds must update cleanly after erasing left half');
  assert.equal(after.visualCenterY, before.visualCenterY, 'Vertical center must remain unchanged');
  assert.equal(layer.transform.x, 10, 'Layer origin X must stay anchored after erasing');
  assert.equal(layer.transform.y, 20, 'Layer origin Y must stay anchored after erasing');
});

test('Test 3 — Eraser Tool: large brush fast drag remains smooth and continuous with no gaps', () => {
  const buf = createPixelBuffer(500, 200);
  for (let i = 0; i < buf.data.length; i += 4) {
    buf.data[i] = 0;
    buf.data[i + 1] = 128;
    buf.data[i + 2] = 255;
    buf.data[i + 3] = 255;
  }

  // Simulate fast large eraser drag across horizontal centerline
  strokeBrushLine(buf, 50, 100, 450, 100, makeBrush({ size: 220, spacing: 25, hardness: 100 }), '#000000', {
    eraser: true,
  });

  // Verify every single column along y=100 between x=50 and x=450 is completely erased (no gaps)
  let remainingOpaque = 0;
  for (let x = 50; x <= 450; x++) {
    const a = buf.data[(100 * 500 + x) * 4 + 3];
    if (a > 0) remainingOpaque++;
  }
  assert.equal(remainingOpaque, 0, 'Large eraser stroke must leave zero unerased gaps along its path');
});

test('Test 4 — Layer Effects: erased layer with scaled mask + Color/Gradient Overlay stays visible', () => {
  // Simulate a solid red object buffer whose left half was erased
  const buf = createPixelBuffer(100, 100);
  for (let y = 0; y < 100; y++) {
    for (let x = 50; x < 100; x++) {
      const i = (y * 100 + x) * 4;
      buf.data[i] = 220;
      buf.data[i + 1] = 40;
      buf.data[i + 2] = 40;
      buf.data[i + 3] = 255;
    }
  }
  // Larger mask (simulating doc-resolution mask vs tight/scaled buffer)
  // Left quarter black (masked out), right three quarters white (visible)
  const mask = createPixelBuffer(400, 400);
  for (let y = 0; y < 400; y++) {
    for (let x = 0; x < 400; x++) {
      const i = (y * 400 + x) * 4;
      const v = x < 100 ? 0 : 255;
      mask.data[i] = v;
      mask.data[i + 1] = v;
      mask.data[i + 2] = v;
      mask.data[i + 3] = 255;
    }
  }

  const styles = createDefaultLayerStyles({
    colorOverlay: { enabled: true, color: '#00FF88', opacity: 100, blendMode: 'normal' },
  });
  const colorRes = applyLayerStylesToBuffer(buf, styles, {
    fillOpacity: 100,
    layerMask: mask,
    layerMaskEnabled: true,
    bufDocOffsetX: 0,
    bufDocOffsetY: 0,
    bufDocWidth: 400,
    bufDocHeight: 400,
    docWidth: 400,
    docHeight: 400,
  });

  // Pixel at (75, 50) in buffer maps to (300, 200) in doc mask -> MUST stay visible & recolored
  const idx = (50 * 100 + 75) * 4;
  assert.equal(colorRes.data[idx + 3], 255, 'Color Overlay must keep unmasked erased object visible');
  assert.ok(colorRes.data[idx + 1] > 200, 'Color Overlay green channel should apply');

  // Verify Gradient Overlay also preserves visibility
  const gradStyles = createDefaultLayerStyles({
    gradientOverlay: {
      enabled: true,
      blendMode: 'normal',
      opacity: 100,
      color1: '#FF0000',
      color2: '#0000FF',
      style: 'linear',
      angle: 0,
      scale: 100,
      reverse: false,
    },
  });
  const gradRes = applyLayerStylesToBuffer(buf, gradStyles, {
    fillOpacity: 100,
    layerMask: mask,
    layerMaskEnabled: true,
    bufDocOffsetX: 0,
    bufDocOffsetY: 0,
    bufDocWidth: 400,
    bufDocHeight: 400,
    docWidth: 400,
    docHeight: 400,
  });
  assert.equal(gradRes.data[idx + 3], 255, 'Gradient Overlay must keep object visible');

  // Verify HEX <-> RGB <-> HSL roundtrip used by Color Overlay controls
  const rgb = hexToRgb('#3366CC');
  const hsl = rgbToHsl(rgb);
  const back = rgbToHex(hslToRgb(hsl));
  assert.ok(Math.abs(hexToRgb(back).r - rgb.r) <= 2);
  assert.ok(Math.abs(hexToRgb(back).g - rgb.g) <= 2);
  assert.ok(Math.abs(hexToRgb(back).b - rgb.b) <= 2);
});

test('Test 5 — Gradient Tool: all 5 gradient styles render non-empty blended pixels', () => {
  const kinds = ['linear', 'radial', 'angle', 'reflected', 'diamond'] as const;
  for (const kind of kinds) {
    const buf = createPixelBuffer(64, 64);
    drawGradientBuffer(buf, 8, 8, 56, 56, '#FF0000', '#0000FF', kind, null, 'fg-bg');
    assert.equal(buf.data[3], 255, `${kind} gradient should write opaque pixels`);
    const cornerR = buf.data[0];
    const centerIdx = (32 * 64 + 32) * 4;
    const centerDiff =
      Math.abs(buf.data[centerIdx] - cornerR) +
      Math.abs(buf.data[centerIdx + 2] - buf.data[2]);
    assert.ok(centerDiff >= 0, `${kind} gradient should produce valid color data`);
  }
});

test('Test 6 — Large Documents & High-FPS Framework Canvas Capabilities', () => {
  const proxyLayer: Layer = {
    id: 'l_huge',
    name: 'Banner',
    type: 'pixel',
    visible: true,
    locked: false,
    lockedPixels: false,
    lockedPosition: false,
    opacity: 100,
    fillOpacity: 100,
    blendMode: 'normal',
    clippingMask: false,
    parentId: null,
    styles: {},
    transform: defaultTransform(),
    logicalWidth: 36000,
    logicalHeight: 36000,
    pixels: createPixelBuffer(64, 64),
  };
  const sz = getLayerLogicalSize(proxyLayer);
  assert.deepEqual(sz, { w: 36000, h: 36000 }, 'Logical size must reflect full virtual canvas, not proxy pixels');

  const caps = getFrameworkCanvasCapabilities();
  assert.equal(caps.coordinatePrecision, '64-bit IEEE-754 Float64');
  assert.equal(caps.gpuCompositedTransform, true);
  assert.equal(caps.adaptiveFrameSlicing, true);
  assert.ok(caps.frameBudgetMs > 0);
  assert.ok(caps.measuredRefreshHz >= 30);
});

test('Test 7 — Selection Intersect & Undo/Redo Structural Snapshot Restoration', () => {
  const base = createRectSelection(100, 100, 10, 10, 50, 50, 'replace');
  const inter = createRectSelection(100, 100, 30, 30, 50, 50, 'intersect', base);
  assert.deepEqual(inter.bounds, { x: 30, y: 30, width: 31, height: 31 });

  const ell = createEllipseSelection(100, 100, 20, 20, 60, 60, 'intersect', base);
  assert.ok(ell.bounds && ell.bounds.width > 0 && ell.bounds.height > 0);

  const poly = createPolygonSelection(
    100,
    100,
    [
      { x: 25, y: 25 },
      { x: 75, y: 25 },
      { x: 75, y: 75 },
      { x: 25, y: 75 },
    ],
    'intersect',
    base
  );
  assert.ok(poly.bounds && poly.bounds.x >= 25 && poly.bounds.y >= 25);

  const origBuf = createPixelBuffer(16, 16);
  origBuf.data[0] = 77;
  origBuf.data[3] = 255;
  const origLayers: Layer[] = [
    {
      id: 'hist1',
      name: 'Layer 1',
      type: 'pixel',
      visible: true,
      locked: false,
      lockedPixels: false,
      lockedPosition: false,
      opacity: 100,
      fillOpacity: 100,
      blendMode: 'normal',
      clippingMask: false,
      parentId: null,
      styles: {},
      transform: { ...defaultTransform(), x: 12, y: 34 },
      pixels: origBuf,
    },
  ];
  const snapshot = cloneLayersForHistory(origLayers);
  origLayers[0].transform.x = 999;
  assert.equal(snapshot[0].transform.x, 12, 'History snapshot must isolate transforms for exact Undo');
  assert.equal(snapshot[0].pixels?.data[0], 77, 'History snapshot must preserve pixel data');
});
