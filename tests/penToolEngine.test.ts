import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVectorPathSvgD,
  classifyAnchorPoint,
  combineVectorPaths,
  constrainAngle45,
  convertAnchorPoint,
  convertSelectionToPath,
  deleteAnchorFromPath,
  duplicateVectorPath,
  evalCubicBezier,
  insertAnchorOnPath,
  moveAnchorHandle,
  moveAnchorPoint,
  rasterizeVectorPathToMask,
  recomputeCurvatureHandles,
  reverseVectorPath,
  separateVectorPathComponents,
  splitCubicBezier,
} from '../src/engine/bezierEngine';
import { VectorPath } from '../src/engine/types';

function makeCurvedPath(): VectorPath {
  return {
    id: 'path_test',
    name: 'Curve Path',
    closed: false,
    points: [
      { x: 0, y: 0, inX: 0, inY: 0, outX: 40, outY: 80, pointType: 'broken' },
      { x: 120, y: 0, inX: 80, inY: 80, outX: 120, outY: 0, pointType: 'broken' },
    ],
  };
}

test('splitCubicBezier preserves exact sub-curve geometry across De Casteljau split', () => {
  const p0 = { x: 0, y: 0 };
  const p1 = { x: 30, y: 90 };
  const p2 = { x: 90, y: 90 };
  const p3 = { x: 120, y: 0 };

  const expectedMid = evalCubicBezier(p0, p1, p2, p3, 0.5);
  const split = splitCubicBezier(p0, p1, p2, p3, 0.5);

  assert.ok(Math.hypot(split.midpoint.x - expectedMid.x, split.midpoint.y - expectedMid.y) < 1e-6);

  // Left half at u=0.5 should match original curve at t=0.25
  const origQuarter = evalCubicBezier(p0, p1, p2, p3, 0.25);
  const leftHalfMid = evalCubicBezier(split.left[0], split.left[1], split.left[2], split.left[3], 0.5);
  assert.ok(Math.hypot(origQuarter.x - leftHalfMid.x, origQuarter.y - leftHalfMid.y) < 1e-6);

  // Right half at u=0.5 should match original curve at t=0.75
  const origThreeQuarter = evalCubicBezier(p0, p1, p2, p3, 0.75);
  const rightHalfMid = evalCubicBezier(split.right[0], split.right[1], split.right[2], split.right[3], 0.5);
  assert.ok(Math.hypot(origThreeQuarter.x - rightHalfMid.x, origThreeQuarter.y - rightHalfMid.y) < 1e-6);
});

test('insertAnchorOnPath splits Bezier curve cleanly and deleteAnchorFromPath preserves continuity', () => {
  const path = makeCurvedPath();
  const inserted = insertAnchorOnPath(path, 60, 60, 50);
  assert.ok(inserted);
  assert.equal(inserted!.path.points.length, 3);
  assert.equal(inserted!.insertedIndex, 1);
  assert.equal(classifyAnchorPoint(inserted!.path.points[1]), 'smooth');

  const afterDelete = deleteAnchorFromPath(inserted!.path, 1, true);
  assert.equal(afterDelete.points.length, 2);
});

test('moveAnchorHandle supports smooth linked rotation, ALT breakHandles cusp, and SHIFT 45-deg snap', () => {
  const path: VectorPath = {
    id: 'p_handles',
    name: 'Handles',
    closed: false,
    points: [{ x: 100, y: 100, inX: 70, inY: 100, outX: 130, outY: 100, pointType: 'smooth' }],
  };

  // Linked smooth rotation moves opposite handle symmetrically opposite
  const linked = moveAnchorHandle(path, 0, 'out', 100, 140, { breakHandles: false });
  assert.equal(classifyAnchorPoint(linked.points[0]), 'smooth');
  assert.ok(Math.abs(linked.points[0].inX - 100) < 1e-4);
  assert.ok(linked.points[0].inY < 100);

  // ALT+Drag breaks handles while freezing opposite handle
  const broken = moveAnchorHandle(path, 0, 'out', 140, 140, { breakHandles: true });
  assert.equal(classifyAnchorPoint(broken.points[0]), 'broken');
  assert.equal(broken.points[0].inX, 70);
  assert.equal(broken.points[0].inY, 100);

  // SHIFT 45-degree constrain
  const snapped = constrainAngle45(100, 100, 140, 108);
  assert.ok(Math.abs(snapped.y - 100) < 1e-6);

  // Convert corner <-> smooth
  const corner = convertAnchorPoint(linked, 0, 'corner');
  assert.equal(classifyAnchorPoint(corner.points[0]), 'corner');
  assert.equal(corner.points[0].outX, 100);

  // Move anchor point translates anchor + both handles together
  const moved = moveAnchorPoint(linked, 0, 15, -10);
  assert.equal(moved.points[0].x, 115);
  assert.equal(moved.points[0].y, 90);
});

test('curvature, duplicate, reverse, combine, separate, rasterize, and selection-to-path work end-to-end', () => {
  const square: VectorPath = {
    id: 'sq',
    name: 'Square',
    closed: true,
    points: [
      { x: 10, y: 10, inX: 10, inY: 10, outX: 10, outY: 10 },
      { x: 50, y: 10, inX: 50, inY: 10, outX: 50, outY: 10 },
      { x: 50, y: 50, inX: 50, inY: 50, outX: 50, outY: 50 },
      { x: 10, y: 50, inX: 10, inY: 50, outX: 10, outY: 50 },
    ],
  };

  const curved = recomputeCurvatureHandles(square.points, true);
  assert.equal(curved.length, 4);
  assert.equal(classifyAnchorPoint(curved[0]), 'smooth');

  const reversed = reverseVectorPath(square);
  assert.equal(reversed.points[0].x, 10);
  assert.equal(reversed.points[0].y, 50);

  const dup = duplicateVectorPath(square, 12, 8, 'sq_copy');
  assert.equal(dup.id, 'sq_copy');
  assert.equal(dup.points[0].x, 22);
  assert.equal(dup.points[0].y, 18);

  const combined = combineVectorPaths([square, dup], 'Combo');
  assert.ok(combined && combined.subpaths && combined.subpaths.length === 1);
  assert.ok(buildVectorPathSvgD(combined!).includes('M 22 18'));

  const separated = separateVectorPathComponents(combined!);
  assert.equal(separated.length, 2);

  const mask = rasterizeVectorPathToMask(square, 64, 64);
  assert.ok(mask.data[30 * 64 + 30] > 200, 'Interior pixel must be opaque');
  assert.equal(mask.data[2 * 64 + 2], 0, 'Exterior pixel must be 0');

  const convertedPath = convertSelectionToPath(mask, 'From Mask');
  assert.ok(convertedPath && convertedPath.points.length >= 3);
  assert.equal(convertedPath!.closed, true);
});
