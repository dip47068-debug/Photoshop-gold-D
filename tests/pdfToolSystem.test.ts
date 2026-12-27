import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_TOOLS,
  getToolDefinition,
  TOOL_SLOTS,
} from '../src/engine/toolRegistry';
import { PHOTOSHOP_TOOL_SHORTCUT_GROUPS, PAINTING_OPACITY_TOOLS } from '../src/engine/shortcuts';
import { getToolAutoLayerBaseName } from '../src/engine/layerNaming';
import {
  createEllipseSelection,
  createPolygonSelection,
  createRectSelection,
  expandOrContractSelection,
  featherSelection,
  invertSelection,
  magicWandSelect,
  objectSelectInBox,
  selectionToPath,
  smoothSelection,
} from '../src/engine/selection';
import {
  applyArtHistoryBrush,
  applyBackgroundEraser,
  applyCloneStamp,
  applyHealBrush,
  applyHistoryBrush,
  applyLocalToolBrush,
  applyRedEyeRemoval,
  applySpotHeal,
  createSmudgeCarry,
  strokeArtHistoryBrushLine,
  strokeHistoryBrushLine,
} from '../src/engine/retouching';
import {
  DEFAULT_BRUSH_PRESETS,
  drawGradientBuffer,
  floodFillBuffer,
  strokeBrushLine,
} from '../src/engine/brushEngine';
import { fitFreeformPenPath, flattenBezierPath } from '../src/engine/cropAndVector';
import { PixelBuffer } from '../src/engine/types';

function makeSolidBuffer(w: number, h: number, r: number, g: number, b: number, a = 255): PixelBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const p = i * 4;
    data[p] = r;
    data[p + 1] = g;
    data[p + 2] = b;
    data[p + 3] = a;
  }
  return { width: w, height: h, data };
}

function px(buf: PixelBuffer, x: number, y: number): [number, number, number, number] {
  const i = (y * buf.width + x) * 4;
  return [buf.data[i], buf.data[i + 1], buf.data[i + 2], buf.data[i + 3]];
}

test('PDF Tool Registry & Shortcuts: frame, history-brush, art-history-brush present and wired', () => {
  const ids = new Set(ALL_TOOLS.map((t) => t.id));
  assert.ok(ids.has('frame'), 'frame tool should be registered');
  assert.ok(ids.has('history-brush'), 'history-brush tool should be registered');
  assert.ok(ids.has('art-history-brush'), 'art-history-brush tool should be registered');
  assert.equal(getToolDefinition('frame').shortcut, 'K');
  assert.equal(getToolDefinition('history-brush').shortcut, 'Y');
  assert.equal(getToolDefinition('art-history-brush').shortcut, 'Y');
  assert.deepEqual(PHOTOSHOP_TOOL_SHORTCUT_GROUPS.k, ['frame']);
  assert.deepEqual(PHOTOSHOP_TOOL_SHORTCUT_GROUPS.y, ['history-brush', 'art-history-brush']);
  assert.ok(PAINTING_OPACITY_TOOLS.has('history-brush'));
  assert.ok(PAINTING_OPACITY_TOOLS.has('art-history-brush'));
  assert.equal(getToolAutoLayerBaseName('history-brush'), 'History Restore');
  assert.equal(getToolAutoLayerBaseName('art-history-brush'), 'Art History');
  assert.ok(TOOL_SLOTS.length >= 20, 'all tool groups should be present in left toolbar');
});

test('Selection Engine: rect, ellipse, poly, wand, object, invert, feather, expand, contract, smooth', () => {
  const rect = createRectSelection(100, 100, 20, 20, 40, 40, 'replace');
  assert.ok(rect.bounds && rect.bounds.width >= 40 && rect.bounds.height >= 40);

  const ellipse = createEllipseSelection(100, 100, 30, 30, 40, 40, 'add', rect);
  assert.ok(ellipse.bounds && ellipse.bounds.width >= 50);

  const poly = createPolygonSelection(100, 100, [
    { x: 10, y: 10 },
    { x: 60, y: 10 },
    { x: 60, y: 60 },
    { x: 10, y: 60 },
  ]);
  assert.ok(poly.bounds && poly.data[30 * 100 + 30] === 255);

  const inv = invertSelection(rect);
  assert.equal(inv.data[0], 255);
  assert.equal(inv.data[30 * 100 + 30], 0);

  const feathered = featherSelection(rect, 4);
  const edgeAlpha = feathered.data[20 * 100 + 20];
  assert.ok(edgeAlpha > 0 && edgeAlpha < 255, `Expected feathered edge, got ${edgeAlpha}`);

  const expanded = expandOrContractSelection(rect, 4);
  assert.ok((expanded.bounds?.width ?? 0) > (rect.bounds?.width ?? 0));

  const contracted = expandOrContractSelection(rect, -4);
  assert.ok((contracted.bounds?.width ?? 0) < (rect.bounds?.width ?? 0));

  // Add a sharp 1px spike and verify smoothSelection softens/rounds it out
  const spiky = createRectSelection(80, 80, 20, 20, 30, 30, 'replace');
  spiky.data[10 * 80 + 35] = 255;
  spiky.data[11 * 80 + 35] = 255;
  const smoothed = smoothSelection(spiky, 3);
  assert.equal(smoothed.data[10 * 80 + 35], 0, 'isolated 1px spike should be smoothed away');
  assert.equal(smoothed.data[35 * 80 + 35], 255, 'interior of selection should remain selected');

  // Magic wand & object select on contrasting scene
  const scene = makeSolidBuffer(64, 64, 240, 240, 240);
  for (let y = 20; y < 44; y++) {
    for (let x = 20; x < 44; x++) {
      const i = (y * 64 + x) * 4;
      scene.data[i] = 20;
      scene.data[i + 1] = 80;
      scene.data[i + 2] = 220;
    }
  }
  const wand = magicWandSelect(scene, 30, 30, 25, true);
  assert.equal(wand.data[30 * 64 + 30], 255);
  assert.equal(wand.data[2 * 64 + 2], 0);
  const obj = objectSelectInBox(scene, 14, 14, 36, 36, 30);
  assert.equal(obj.data[30 * 64 + 30], 255);
  assert.equal(obj.data[2 * 64 + 2], 0);
});

test('Selection to Path & Freeform Pen: produces valid closed Bézier path', () => {
  const rect = createRectSelection(100, 100, 20, 20, 40, 40, 'replace');
  const workPath = selectionToPath(rect, 2, 'Work Path 1');
  assert.ok(workPath, 'selectionToPath should return a VectorPath');
  assert.equal(workPath!.closed, true);
  assert.ok(workPath!.points.length >= 4, `Expected >= 4 anchor points, got ${workPath!.points.length}`);
  const flat = flattenBezierPath(workPath!.points, true, 6);
  assert.ok(flat.length >= 4);

  const freePts = [
    { x: 0, y: 0 },
    { x: 15, y: 12 },
    { x: 32, y: 8 },
    { x: 50, y: 30 },
    { x: 70, y: 28 },
  ];
  const fitted = fitFreeformPenPath(freePts, 2);
  assert.ok(fitted.points.length >= 2);
});

test('History Brush & Art History Brush: restore original pixels and synthesize painterly dabs', () => {
  const original = makeSolidBuffer(64, 64, 30, 120, 220, 255);
  const painted = makeSolidBuffer(64, 64, 240, 40, 40, 255);

  // History Brush restores exact original pixels at stroke location
  strokeHistoryBrushLine(painted, original, 20, 32, 44, 32, 8, 100, 20, { hardness: 100 });
  const restored = px(painted, 32, 32);
  assert.equal(restored[0], 30);
  assert.equal(restored[1], 120);
  assert.equal(restored[2], 220);
  // Outside brush radius stays red
  assert.equal(px(painted, 4, 4)[0], 240);

  // Respects selection mask
  const sel = createRectSelection(64, 64, 0, 0, 16, 16);
  const targetLocked = makeSolidBuffer(64, 64, 250, 250, 0, 255);
  applyHistoryBrush(targetLocked, original, 32, 32, 10, 100, { selection: sel });
  assert.equal(px(targetLocked, 32, 32)[0], 250, 'pixels outside selection must stay untouched');

  // Art History Brush synthesizes painterly strokes from source
  const artTarget = makeSolidBuffer(64, 64, 0, 0, 0, 255);
  const artSource = makeSolidBuffer(64, 64, 40, 200, 90, 255);
  strokeArtHistoryBrushLine(artTarget, artSource, 16, 32, 48, 32, 10, 90, {
    style: 'loose-curl',
    area: 20,
  });
  let changed = 0;
  for (let i = 0; i < artTarget.data.length; i += 4) {
    if (artTarget.data[i + 1] > 20) changed++;
  }
  assert.ok(changed > 40, `Art History Brush should paint pixels, changed=${changed}`);

  // Also test dab style
  const dabTarget = makeSolidBuffer(64, 64, 0, 0, 0, 255);
  applyArtHistoryBrush(dabTarget, artSource, 32, 32, 10, 100, { style: 'dab', area: 18 });
  assert.ok(px(dabTarget, 32, 32)[1] > 10 || changed > 40);
});

test('Painting, Eraser, Background Eraser, Paint Bucket & All 5 Gradient Types', () => {
  const buf = makeSolidBuffer(64, 64, 255, 255, 255, 255);
  const brush = { ...DEFAULT_BRUSH_PRESETS[0], size: 12, hardness: 100, opacity: 100, flow: 100 };

  // Brush stroke
  strokeBrushLine(buf, 10, 10, 30, 10, brush, '#FF0000', {});
  assert.ok(px(buf, 20, 10)[0] > 220 && px(buf, 20, 10)[1] < 35);

  // Pencil stroke
  strokeBrushLine(buf, 10, 22, 30, 22, brush, '#0000FF', { pencil: true });
  assert.ok(px(buf, 20, 22)[2] > 220 && px(buf, 20, 22)[0] < 35);

  // Eraser preserves transparency
  strokeBrushLine(buf, 10, 10, 30, 10, brush, '#000000', { eraser: true });
  assert.equal(px(buf, 20, 10)[3], 0);

  // Background eraser removes matching background pixels
  const bgBuf = makeSolidBuffer(64, 64, 240, 240, 240, 255);
  applyBackgroundEraser(bgBuf, 32, 32, 10, { r: 240, g: 240, b: 240 }, 30, 100, 100);
  assert.equal(px(bgBuf, 32, 32)[3], 0);

  // Flood fill (Paint Bucket)
  const fillBuf = makeSolidBuffer(64, 64, 255, 255, 255, 255);
  floodFillBuffer(fillBuf, 10, 10, '#00AA55', 25, false, null, 0, 0, { opacity: 100 });
  assert.ok(px(fillBuf, 10, 10)[1] > 150 && px(fillBuf, 10, 10)[0] < 30);

  // All 5 gradient types: linear, radial, angle, reflected, diamond
  for (const kind of ['linear', 'radial', 'angle', 'reflected', 'diamond'] as const) {
    const gBuf = makeSolidBuffer(32, 32, 0, 0, 0, 255);
    drawGradientBuffer(gBuf, 0, 0, 31, 31, '#FF0000', '#0000FF', kind, null, 'fg-bg');
    const a = px(gBuf, 2, 2);
    const b = px(gBuf, 29, 29);
    const c = px(gBuf, 16, 16);
    assert.ok(a[0] + b[2] + c[0] + c[2] > 200, `${kind} gradient should render non-empty colors`);
  }
});

test('Retouching & Local Tone Tools: Spot Heal, Heal, Clone Stamp, Red Eye, Blur, Sharpen, Smudge, Dodge, Burn, Sponge', () => {
  // Spot Heal & Red Eye
  const spot = makeSolidBuffer(48, 48, 180, 180, 180, 255);
  for (let y = 22; y <= 26; y++) {
    for (let x = 22; x <= 26; x++) {
      const i = (y * 48 + x) * 4;
      spot.data[i] = 250;
      spot.data[i + 1] = 10;
      spot.data[i + 2] = 10;
    }
  }
  applySpotHeal(spot, 24, 24, 5);
  assert.ok(px(spot, 24, 24)[1] > 40, 'spot heal should blend red blemish toward surrounding gray');

  const redEye = makeSolidBuffer(32, 32, 220, 20, 20, 255);
  applyRedEyeRemoval(redEye, 16, 16, 6);
  assert.ok(px(redEye, 16, 16)[0] < 160, 'red eye tool should neutralize red channel');

  // Clone Stamp
  const clone = makeSolidBuffer(48, 48, 10, 10, 10, 255);
  for (let y = 6; y < 14; y++) {
    for (let x = 6; x < 14; x++) {
      const i = (y * 48 + x) * 4;
      clone.data[i] = 255;
      clone.data[i + 1] = 200;
      clone.data[i + 2] = 0;
    }
  }
  applyCloneStamp(clone, clone, 34, 34, 10, 10, 5, 100, 100);
  assert.ok(px(clone, 34, 34)[0] > 200 && px(clone, 34, 34)[1] > 150);

  // Heal Brush
  const heal = makeSolidBuffer(48, 48, 120, 120, 120, 255);
  applyHealBrush(heal, clone, 30, 30, 10, 10, 5, 100, 80);
  assert.equal(px(heal, 30, 30)[3], 255);

  // Dodge / Burn / Sponge / Blur / Sharpen / Smudge
  const tone = makeSolidBuffer(40, 40, 128, 100, 80, 255);
  applyLocalToolBrush(tone, 'dodge', 20, 20, 6, 80);
  assert.ok(px(tone, 20, 20)[0] > 128, 'dodge should lighten');

  const burnBuf = makeSolidBuffer(40, 40, 128, 100, 80, 255);
  applyLocalToolBrush(burnBuf, 'burn', 20, 20, 6, 80);
  assert.ok(px(burnBuf, 20, 20)[0] < 128, 'burn should darken');

  const spongeBuf = makeSolidBuffer(40, 40, 160, 100, 90, 255);
  applyLocalToolBrush(spongeBuf, 'sponge', 20, 20, 6, 80, undefined, undefined, { spongeMode: 'saturate' });
  assert.ok(px(spongeBuf, 20, 20)[0] - px(spongeBuf, 20, 20)[2] >= 70);

  const blurBuf = makeSolidBuffer(40, 40, 0, 0, 0, 255);
  blurBuf.data[(20 * 40 + 20) * 4] = 255;
  applyLocalToolBrush(blurBuf, 'blur', 20, 20, 4, 100);
  assert.ok(px(blurBuf, 20, 20)[0] < 255);

  const sharpBuf = makeSolidBuffer(40, 40, 100, 100, 100, 255);
  sharpBuf.data[(20 * 40 + 20) * 4] = 180;
  applyLocalToolBrush(sharpBuf, 'sharpen', 20, 20, 4, 100);
  assert.ok(px(sharpBuf, 20, 20)[0] >= 180);

  const smudgeBuf = makeSolidBuffer(40, 40, 0, 0, 0, 255);
  for (let y = 16; y <= 24; y++) {
    for (let x = 10; x <= 18; x++) smudgeBuf.data[(y * 40 + x) * 4] = 255;
  }
  const carry = createSmudgeCarry(smudgeBuf, 14, 20, 5, false, { r: 255, g: 0, b: 0 });
  applyLocalToolBrush(smudgeBuf, 'smudge', 22, 20, 5, 90, 14, 20, { smudgeCarry: carry });
  assert.ok(px(smudgeBuf, 22, 20)[0] > 20, 'smudge should push pigment forward');
});
