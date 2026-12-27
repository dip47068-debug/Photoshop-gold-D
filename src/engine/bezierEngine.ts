import type { AnchorPoint, AnchorPointType, SelectionMask, VectorPath, VectorSubpath } from './types';

export interface Point2D {
  x: number;
  y: number;
}

export type PathCommandId =
  | 'make-selection'
  | 'fill-path'
  | 'stroke-path'
  | 'close-path'
  | 'new-path'
  | 'create-vector-mask'
  | 'create-layer-mask'
  | 'create-shape-layer'
  | 'selection-to-path'
  | 'edit-vector-mask'
  | 'duplicate-path'
  | 'reverse-path'
  | 'combine-paths'
  | 'separate-path'
  | 'delete-path'
  | 'define-custom-shape'
  | 'clipping-path'
  | 'free-transform-points'
  | 'copy-path'
  | 'copy-complete-stroke'
  | 'paste-path'
  | 'paste-complete-stroke';

export interface CubicSplitResult {
  left: [Point2D, Point2D, Point2D, Point2D];
  right: [Point2D, Point2D, Point2D, Point2D];
  midpoint: Point2D;
}

export interface ClosestCubicResult {
  t: number;
  point: Point2D;
  distance: number;
}

export interface ClosestPathResult extends ClosestCubicResult {
  segmentIndex: number;
  nextIndex: number;
}

export interface MoveHandleOptions {
  /** ALT+Drag: move only the dragged handle, freezing the opposite handle and marking cusp broken. */
  breakHandles?: boolean;
  /** SHIFT: constrain handle angle to 45° increments relative to anchor point. */
  constrain45?: boolean;
  /** Force symmetric length when moving linked handles (used during initial Pen drag). */
  mirrorLength?: boolean;
}

export interface RasterizePathOptions {
  /** Soft edge feather radius in pixels (0 = crisp). */
  feather?: number;
  /** Sub-pixel anti-aliasing (default true). */
  antiAlias?: boolean;
}

const HANDLE_EPS = 0.5;
const COLLINEAR_DOT_THRESHOLD = -0.97; // ~14° tolerance around 180°

export function cloneAnchorPoint(ap: AnchorPoint): AnchorPoint {
  const copy: AnchorPoint = {
    x: ap.x,
    y: ap.y,
    inX: ap.inX,
    inY: ap.inY,
    outX: ap.outX,
    outY: ap.outY,
  };
  if (ap.pointType !== undefined) copy.pointType = ap.pointType;
  if (ap.handlesBroken !== undefined) copy.handlesBroken = ap.handlesBroken;
  return copy;
}

export function cloneVectorPath(path: VectorPath): VectorPath {
  const copy: VectorPath = {
    id: path.id,
    name: path.name,
    points: path.points.map(cloneAnchorPoint),
    closed: path.closed,
  };
  if (path.isClippingPath !== undefined) copy.isClippingPath = path.isClippingPath;
  if (path.subpaths && path.subpaths.length > 0) {
    copy.subpaths = path.subpaths.map((sp) => ({
      points: sp.points.map(cloneAnchorPoint),
      closed: sp.closed,
    }));
  }
  return copy;
}

/** Exact cubic Bézier evaluation: B(t) = (1-t)^3 P0 + 3(1-t)^2 t P1 + 3(1-t) t^2 P2 + t^3 P3 */
export function evalCubicBezier(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number
): Point2D {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  const w0 = mt2 * mt;
  const w1 = 3 * mt2 * t;
  const w2 = 3 * mt * t2;
  const w3 = t2 * t;
  return {
    x: w0 * p0.x + w1 * p1.x + w2 * p2.x + w3 * p3.x,
    y: w0 * p0.y + w1 * p1.y + w2 * p2.y + w3 * p3.y,
  };
}

/** Exact cubic Bézier first derivative (tangent vector) B'(t). */
export function evalCubicTangent(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number
): Point2D {
  const mt = 1 - t;
  const c0 = 3 * mt * mt;
  const c1 = 6 * mt * t;
  const c2 = 3 * t * t;
  return {
    x: c0 * (p1.x - p0.x) + c1 * (p2.x - p1.x) + c2 * (p3.x - p2.x),
    y: c0 * (p1.y - p0.y) + c1 * (p2.y - p1.y) + c2 * (p3.y - p2.y),
  };
}

/** Exact De Casteljau subdivision of a cubic Bézier segment at parameter t in [0, 1]. */
export function splitCubicBezier(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  t: number
): CubicSplitResult {
  const lerp = (a: Point2D, b: Point2D): Point2D => ({
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  });
  const p01 = lerp(p0, p1);
  const p12 = lerp(p1, p2);
  const p23 = lerp(p2, p3);
  const p012 = lerp(p01, p12);
  const p123 = lerp(p12, p23);
  const p0123 = lerp(p012, p123);
  return {
    left: [
      { x: p0.x, y: p0.y },
      p01,
      p012,
      p0123,
    ],
    right: [
      p0123,
      p123,
      p23,
      { x: p3.x, y: p3.y },
    ],
    midpoint: p0123,
  };
}

/** Project a point onto a cubic Bézier curve using uniform sampling + local golden-section refinement. */
export function findClosestPointOnCubic(
  px: number,
  py: number,
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  samples = 32
): ClosestCubicResult {
  let bestT = 0;
  let bestDistSq = Infinity;
  const n = Math.max(8, samples);
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const pt = evalCubicBezier(p0, p1, p2, p3, t);
    const dx = pt.x - px;
    const dy = pt.y - py;
    const dSq = dx * dx + dy * dy;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestT = t;
    }
  }

  // Refine within [bestT - step, bestT + step] via golden-section search
  const step = 1 / n;
  let lo = Math.max(0, bestT - step);
  let hi = Math.min(1, bestT + step);
  const invPhi = (Math.sqrt(5) - 1) / 2;
  for (let iter = 0; iter < 12; iter++) {
    const t1 = hi - invPhi * (hi - lo);
    const t2 = lo + invPhi * (hi - lo);
    const a = evalCubicBezier(p0, p1, p2, p3, t1);
    const b = evalCubicBezier(p0, p1, p2, p3, t2);
    const d1 = (a.x - px) * (a.x - px) + (a.y - py) * (a.y - py);
    const d2 = (b.x - px) * (b.x - px) + (b.y - py) * (b.y - py);
    if (d1 < d2) {
      hi = t2;
      if (d1 < bestDistSq) {
        bestDistSq = d1;
        bestT = t1;
      }
    } else {
      lo = t1;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestT = t2;
      }
    }
  }

  const point = evalCubicBezier(p0, p1, p2, p3, bestT);
  return {
    t: bestT,
    point,
    distance: Math.hypot(point.x - px, point.y - py),
  };
}

/** Find the closest point along any segment of a VectorPath (including closing segment when closed). */
export function findClosestPointOnPath(
  px: number,
  py: number,
  path: Pick<VectorPath, 'points' | 'closed'>,
  samples = 32
): ClosestPathResult | null {
  const pts = path.points;
  if (pts.length < 2) return null;
  const segCount = path.closed && pts.length > 2 ? pts.length : pts.length - 1;
  let best: ClosestPathResult | null = null;
  for (let i = 0; i < segCount; i++) {
    const nextIndex = (i + 1) % pts.length;
    const a = pts[i];
    const b = pts[nextIndex];
    const res = findClosestPointOnCubic(
      px,
      py,
      { x: a.x, y: a.y },
      { x: a.outX, y: a.outY },
      { x: b.inX, y: b.inY },
      { x: b.x, y: b.y },
      samples
    );
    if (!best || res.distance < best.distance) {
      best = {
        ...res,
        segmentIndex: i,
        nextIndex,
      };
    }
  }
  return best;
}

/** Classify an anchor point as 'corner', 'smooth', or 'broken' from its handles and explicit flag. */
export function classifyAnchorPoint(ap: AnchorPoint): AnchorPointType {
  const inDx = ap.inX - ap.x;
  const inDy = ap.inY - ap.y;
  const outDx = ap.outX - ap.x;
  const outDy = ap.outY - ap.y;
  const inLen = Math.hypot(inDx, inDy);
  const outLen = Math.hypot(outDx, outDy);

  if (inLen <= HANDLE_EPS && outLen <= HANDLE_EPS) return 'corner';
  if (ap.handlesBroken) return 'broken';
  if (inLen > HANDLE_EPS && outLen > HANDLE_EPS) {
    const dot = (inDx * outDx + inDy * outDy) / (inLen * outLen);
    if (dot > COLLINEAR_DOT_THRESHOLD) return 'broken';
    return 'smooth';
  }
  // Single handle extended (half-smooth cusp)
  return ap.pointType === 'broken' ? 'broken' : ap.pointType ?? 'broken';
}

/** Constrain target coordinate to nearest 45° increment from origin while preserving radius. */
export function constrainAngle45(originX: number, originY: number, targetX: number, targetY: number): Point2D {
  const dx = targetX - originX;
  const dy = targetY - originY;
  const len = Math.hypot(dx, dy);
  if (len <= 1e-6) return { x: targetX, y: targetY };
  const angle = Math.atan2(dy, dx);
  const snapped = Math.round(angle / (Math.PI / 4)) * (Math.PI / 4);
  return {
    x: originX + Math.cos(snapped) * len,
    y: originY + Math.sin(snapped) * len,
  };
}

/**
 * Insert a new anchor point along an existing cubic Bézier segment using exact De Casteljau split.
 * Preserves exact curve geometry for both straight and curved segments, including closing segment.
 */
export function insertAnchorOnPath(
  path: VectorPath,
  x: number,
  y: number,
  maxDist = Infinity
): { path: VectorPath; insertedIndex: number; t: number } | null {
  if (path.points.length < 2) return null;
  const hit = findClosestPointOnPath(x, y, path, 32);
  if (!hit || hit.distance > maxDist) return null;
  // Avoid inserting right on top of an existing endpoint
  const t = Math.max(0.02, Math.min(0.98, hit.t));
  const a = path.points[hit.segmentIndex];
  const b = path.points[hit.nextIndex];
  const split = splitCubicBezier(
    { x: a.x, y: a.y },
    { x: a.outX, y: a.outY },
    { x: b.inX, y: b.inY },
    { x: b.x, y: b.y },
    t
  );

  const isStraight =
    Math.hypot(a.outX - a.x, a.outY - a.y) <= HANDLE_EPS &&
    Math.hypot(b.inX - b.x, b.inY - b.y) <= HANDLE_EPS;

  const nextPts = path.points.map(cloneAnchorPoint);
  nextPts[hit.segmentIndex] = {
    ...nextPts[hit.segmentIndex],
    outX: split.left[1].x,
    outY: split.left[1].y,
  };
  nextPts[hit.nextIndex] = {
    ...nextPts[hit.nextIndex],
    inX: split.right[2].x,
    inY: split.right[2].y,
  };

  const inserted: AnchorPoint = isStraight
    ? {
        x: split.midpoint.x,
        y: split.midpoint.y,
        inX: split.midpoint.x,
        inY: split.midpoint.y,
        outX: split.midpoint.x,
        outY: split.midpoint.y,
        pointType: 'corner',
        handlesBroken: false,
      }
    : {
        x: split.midpoint.x,
        y: split.midpoint.y,
        inX: split.left[2].x,
        inY: split.left[2].y,
        outX: split.right[1].x,
        outY: split.right[1].y,
        pointType: 'smooth',
        handlesBroken: false,
      };

  const insertedIndex = hit.segmentIndex + 1;
  nextPts.splice(insertedIndex, 0, inserted);

  return {
    path: {
      ...path,
      points: nextPts,
    },
    insertedIndex,
    t,
  };
}

/**
 * Delete an anchor point without destroying the remaining path.
 * Optionally recalculates neighboring smooth handles so the surrounding curve transitions smoothly.
 */
export function deleteAnchorFromPath(
  path: VectorPath,
  idx: number,
  smoothNeighbors = true
): VectorPath {
  if (idx < 0 || idx >= path.points.length || path.points.length <= 1) return path;
  const removed = path.points[idx];
  const wasClosed = path.closed;
  const nextPts = path.points.filter((_, i) => i !== idx).map(cloneAnchorPoint);
  const nextClosed = wasClosed && nextPts.length >= 3;

  if (smoothNeighbors && nextPts.length >= 2) {
    const removedType = classifyAnchorPoint(removed);
    const hasPrev = wasClosed || idx > 0;
    const hasNext = wasClosed || idx < nextPts.length;
    if (removedType === 'smooth' && hasPrev && hasNext) {
      const prevIdx = (idx - 1 + nextPts.length) % nextPts.length;
      const nextIdx = idx % nextPts.length;
      const prev = nextPts[prevIdx];
      const next = nextPts[nextIdx];
      const chordDx = next.x - prev.x;
      const chordDy = next.y - prev.y;
      const chordLen = Math.hypot(chordDx, chordDy);
      if (chordLen > 1) {
        const nx = chordDx / chordLen;
        const ny = chordDy / chordLen;
        const prevOutLen = Math.hypot(prev.outX - prev.x, prev.outY - prev.y);
        const nextInLen = Math.hypot(next.inX - next.x, next.inY - next.y);
        const blendLen = Math.min(chordLen * 0.35, Math.max(prevOutLen, nextInLen, chordLen * 0.2));
        if (prevOutLen > HANDLE_EPS) {
          const prevTx = prev.outX - prev.x;
          const prevTy = prev.outY - prev.y;
          const prevLen = Math.hypot(prevTx, prevTy) || 1;
          const bx = (prevTx / prevLen) * 0.55 + nx * 0.45;
          const by = (prevTy / prevLen) * 0.55 + ny * 0.45;
          const bl = Math.hypot(bx, by) || 1;
          prev.outX = prev.x + (bx / bl) * blendLen;
          prev.outY = prev.y + (by / bl) * blendLen;
        }
        if (nextInLen > HANDLE_EPS) {
          const nextTx = next.inX - next.x;
          const nextTy = next.inY - next.y;
          const nextLen = Math.hypot(nextTx, nextTy) || 1;
          const bx = (nextTx / nextLen) * 0.55 - nx * 0.45;
          const by = (nextTy / nextLen) * 0.55 - ny * 0.45;
          const bl = Math.hypot(bx, by) || 1;
          next.inX = next.x + (bx / bl) * blendLen;
          next.inY = next.y + (by / bl) * blendLen;
        }
      }
    }
  }

  return {
    ...path,
    points: nextPts,
    closed: nextClosed,
  };
}

/**
 * Compute natural tangent vector at anchor index `idx` from neighboring anchors.
 */
function computeNeighborTangent(points: AnchorPoint[], idx: number, closed: boolean): { tx: number; ty: number; mag: number } {
  const n = points.length;
  const curr = points[idx];
  const prev = idx > 0 ? points[idx - 1] : closed ? points[n - 1] : null;
  const next = idx < n - 1 ? points[idx + 1] : closed ? points[0] : null;

  let dx = 1;
  let dy = 0;
  let mag = 32;
  if (prev && next) {
    dx = next.x - prev.x;
    dy = next.y - prev.y;
    const dist = Math.hypot(dx, dy);
    mag = Math.max(12, Math.min(80, dist * 0.18));
  } else if (next) {
    dx = next.x - curr.x;
    dy = next.y - curr.y;
    mag = Math.max(12, Math.min(80, Math.hypot(dx, dy) * 0.28));
  } else if (prev) {
    dx = curr.x - prev.x;
    dy = curr.y - prev.y;
    mag = Math.max(12, Math.min(80, Math.hypot(dx, dy) * 0.28));
  }
  const len = Math.hypot(dx, dy);
  if (len <= 1e-4) return { tx: 1, ty: 0, mag: 32 };
  return { tx: dx / len, ty: dy / len, mag };
}

/**
 * Convert an anchor point between corner, smooth, or broken states.
 * - `'toggle'`: smooth/broken → corner, corner → smooth along neighbor tangent
 * - `'alt-click'`: Photoshop ALT+Click conversion (smooth/broken → corner, corner → smooth tangent)
 * - `'corner'`: collapse both direction handles to the anchor
 * - `'smooth'`: generate symmetric tangent handles aligned to neighbors
 * - `'break'`: preserve handle coordinates while marking cusp broken for independent handle editing
 */
export function convertAnchorPoint(
  path: VectorPath,
  idx: number,
  mode: 'toggle' | 'alt-click' | 'corner' | 'smooth' | 'break' = 'toggle'
): VectorPath {
  if (idx < 0 || idx >= path.points.length) return path;
  const nextPts = path.points.map(cloneAnchorPoint);
  const ap = nextPts[idx];
  const currentType = classifyAnchorPoint(ap);

  if (mode === 'break') {
    nextPts[idx] = {
      ...ap,
      pointType: currentType === 'corner' ? 'corner' : 'broken',
      handlesBroken: currentType !== 'corner',
    };
    return { ...path, points: nextPts };
  }

  const targetMode: 'corner' | 'smooth' =
    mode === 'corner' || mode === 'smooth'
      ? mode
      : currentType === 'corner'
      ? 'smooth'
      : 'corner';

  if (targetMode === 'corner') {
    nextPts[idx] = {
      ...ap,
      inX: ap.x,
      inY: ap.y,
      outX: ap.x,
      outY: ap.y,
      pointType: 'corner',
      handlesBroken: false,
    };
  } else {
    const { tx, ty, mag } = computeNeighborTangent(nextPts, idx, path.closed);
    nextPts[idx] = {
      ...ap,
      inX: ap.x - tx * mag,
      inY: ap.y - ty * mag,
      outX: ap.x + tx * mag,
      outY: ap.y + ty * mag,
      pointType: 'smooth',
      handlesBroken: false,
    };
  }

  return { ...path, points: nextPts };
}

/** Reconnect broken handles on an anchor point so they become collinear and smooth again. */
export function reconnectAnchorHandles(
  path: VectorPath,
  idx: number,
  primary: 'in' | 'out' = 'out'
): VectorPath {
  if (idx < 0 || idx >= path.points.length) return path;
  const nextPts = path.points.map(cloneAnchorPoint);
  const ap = nextPts[idx];
  const vx = (primary === 'out' ? ap.outX : ap.inX) - ap.x;
  const vy = (primary === 'out' ? ap.outY : ap.inY) - ap.y;
  const vLen = Math.hypot(vx, vy);
  if (vLen <= HANDLE_EPS) {
    return convertAnchorPoint(path, idx, 'smooth');
  }
  const ux = vx / vLen;
  const uy = vy / vLen;
  const otherLen =
    primary === 'out'
      ? Math.max(vLen, Math.hypot(ap.inX - ap.x, ap.inY - ap.y))
      : Math.max(vLen, Math.hypot(ap.outX - ap.x, ap.outY - ap.y));
  if (primary === 'out') {
    nextPts[idx] = {
      ...ap,
      inX: ap.x - ux * otherLen,
      inY: ap.y - uy * otherLen,
      pointType: 'smooth',
      handlesBroken: false,
    };
  } else {
    nextPts[idx] = {
      ...ap,
      outX: ap.x - ux * otherLen,
      outY: ap.y - uy * otherLen,
      pointType: 'smooth',
      handlesBroken: false,
    };
  }
  return { ...path, points: nextPts };
}

/** Translate a single anchor point (and both of its direction handles) by (dx, dy). */
export function moveAnchorPoint(path: VectorPath, idx: number, dx: number, dy: number): VectorPath {
  if (idx < 0 || idx >= path.points.length) return path;
  return {
    ...path,
    points: path.points.map((ap, i) =>
      i === idx
        ? {
            ...ap,
            x: ap.x + dx,
            y: ap.y + dy,
            inX: ap.inX + dx,
            inY: ap.inY + dy,
            outX: ap.outX + dx,
            outY: ap.outY + dy,
          }
        : cloneAnchorPoint(ap)
    ),
  };
}

/** Translate an entire VectorPath (including any combined subpaths) by (dx, dy). */
export function translateVectorPath(path: VectorPath, dx: number, dy: number): VectorPath {
  const shiftPt = (ap: AnchorPoint): AnchorPoint => ({
    ...ap,
    x: ap.x + dx,
    y: ap.y + dy,
    inX: ap.inX + dx,
    inY: ap.inY + dy,
    outX: ap.outX + dx,
    outY: ap.outY + dy,
  });
  return {
    ...path,
    points: path.points.map(shiftPt),
    subpaths: path.subpaths?.map((sp) => ({
      closed: sp.closed,
      points: sp.points.map(shiftPt),
    })),
  };
}

/**
 * Move an anchor's incoming or outgoing direction handle.
 * - With `breakHandles: true` (ALT+Drag): only the dragged handle moves; opposite handle stays frozen and anchor is marked broken.
 * - With `breakHandles: false`: smooth linked rotation (preserves opposite handle length unless `mirrorLength: true`).
 * - With `constrain45: true` (SHIFT): snaps angle to 45° increments.
 */
export function moveAnchorHandle(
  path: VectorPath,
  idx: number,
  which: 'in' | 'out',
  hx: number,
  hy: number,
  options: MoveHandleOptions = {}
): VectorPath {
  if (idx < 0 || idx >= path.points.length) return path;
  const breakHandles = Boolean(options.breakHandles);
  const mirrorLength = Boolean(options.mirrorLength);

  return {
    ...path,
    points: path.points.map((ap, i) => {
      if (i !== idx) return cloneAnchorPoint(ap);
      const target = options.constrain45 ? constrainAngle45(ap.x, ap.y, hx, hy) : { x: hx, y: hy };
      const vx = target.x - ap.x;
      const vy = target.y - ap.y;
      const len = Math.hypot(vx, vy);

      if (which === 'in') {
        if (breakHandles || ap.handlesBroken) {
          return {
            ...ap,
            inX: target.x,
            inY: target.y,
            handlesBroken: true,
            pointType: 'broken',
          };
        }
        if (len <= 1e-4) {
          return {
            ...ap,
            inX: ap.x,
            inY: ap.y,
            outX: mirrorLength ? ap.x : ap.outX,
            outY: mirrorLength ? ap.y : ap.outY,
            pointType: mirrorLength ? 'corner' : classifyAnchorPoint({ ...ap, inX: ap.x, inY: ap.y }),
            handlesBroken: false,
          };
        }
        const outLen = Math.hypot(ap.outX - ap.x, ap.outY - ap.y);
        const oppLen = mirrorLength ? len : outLen > HANDLE_EPS ? outLen : len;
        const scale = oppLen / len;
        return {
          ...ap,
          inX: target.x,
          inY: target.y,
          outX: ap.x - vx * scale,
          outY: ap.y - vy * scale,
          pointType: 'smooth',
          handlesBroken: false,
        };
      }

      // which === 'out'
      if (breakHandles || ap.handlesBroken) {
        return {
          ...ap,
          outX: target.x,
          outY: target.y,
          handlesBroken: true,
          pointType: 'broken',
        };
      }
      if (len <= 1e-4) {
        return {
          ...ap,
          outX: ap.x,
          outY: ap.y,
          inX: mirrorLength ? ap.x : ap.inX,
          inY: mirrorLength ? ap.y : ap.inY,
          pointType: mirrorLength ? 'corner' : classifyAnchorPoint({ ...ap, outX: ap.x, outY: ap.y }),
          handlesBroken: false,
        };
      }
      const inLen = Math.hypot(ap.inX - ap.x, ap.inY - ap.y);
      const oppLen = mirrorLength ? len : inLen > HANDLE_EPS ? inLen : len;
      const scale = oppLen / len;
      return {
        ...ap,
        outX: target.x,
        outY: target.y,
        inX: ap.x - vx * scale,
        inY: ap.y - vy * scale,
        pointType: 'smooth',
        handlesBroken: false,
      };
    }),
  };
}

/** Auto-compute smooth Catmull-Rom–derived cubic handles for Curvature Pen Tool paths. */
export function recomputeCurvatureHandles(points: AnchorPoint[], closed: boolean): AnchorPoint[] {
  const n = points.length;
  if (n === 0) return [];
  if (n === 1) {
    const p = points[0];
    return [{ ...cloneAnchorPoint(p), inX: p.x, inY: p.y, outX: p.x, outY: p.y, pointType: 'smooth', handlesBroken: false }];
  }
  const tension = 1 / 6;
  return points.map((p, i) => {
    if (p.pointType === 'corner' && !p.handlesBroken && p.inX === p.x && p.inY === p.y && p.outX === p.x && p.outY === p.y && n > 2) {
      // Preserve explicitly double-clicked/converted corners
      return cloneAnchorPoint(p);
    }
    const prev = i > 0 ? points[i - 1] : closed ? points[n - 1] : p;
    const next = i < n - 1 ? points[i + 1] : closed ? points[0] : p;
    const tx = (next.x - prev.x) * tension;
    const ty = (next.y - prev.y) * tension;
    return {
      ...cloneAnchorPoint(p),
      inX: p.x - tx,
      inY: p.y - ty,
      outX: p.x + tx,
      outY: p.y + ty,
      pointType: 'smooth',
      handlesBroken: false,
    };
  });
}

/** Reverse path winding direction (reverses anchor order AND swaps in/out handles). */
export function reverseVectorPath(path: VectorPath): VectorPath {
  const revSub = (pts: AnchorPoint[]): AnchorPoint[] =>
    [...pts].reverse().map((ap) => ({
      ...cloneAnchorPoint(ap),
      inX: ap.outX,
      inY: ap.outY,
      outX: ap.inX,
      outY: ap.inY,
    }));
  return {
    ...path,
    points: revSub(path.points),
    subpaths: path.subpaths?.map((sp) => ({
      closed: sp.closed,
      points: revSub(sp.points),
    })),
  };
}

/** Duplicate a VectorPath with an optional coordinate offset. */
export function duplicateVectorPath(
  path: VectorPath,
  offsetX = 16,
  offsetY = 16,
  newId?: string
): VectorPath {
  const shifted = translateVectorPath(path, offsetX, offsetY);
  return {
    ...shifted,
    id: newId ?? `path_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: `${path.name} Copy`,
    isClippingPath: false,
  };
}

/** Combine multiple VectorPaths into a single compound path with `subpaths`. */
export function combineVectorPaths(paths: VectorPath[], name = 'Combined Path'): VectorPath | null {
  const valid = paths.filter((p) => p.points.length > 0);
  if (valid.length === 0) return null;
  const allSubs: VectorSubpath[] = [];
  for (const p of valid) {
    allSubs.push({ points: p.points.map(cloneAnchorPoint), closed: p.closed });
    if (p.subpaths && p.subpaths.length > 0) {
      for (const sp of p.subpaths) {
        if (sp.points.length > 0) {
          allSubs.push({ points: sp.points.map(cloneAnchorPoint), closed: sp.closed });
        }
      }
    }
  }
  const [primary, ...rest] = allSubs;
  return {
    id: `path_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    points: primary.points,
    closed: primary.closed,
    subpaths: rest.length > 0 ? rest : undefined,
  };
}

/** Separate a compound VectorPath into independent VectorPath components. */
export function separateVectorPathComponents(path: VectorPath): VectorPath[] {
  const components: VectorSubpath[] = [{ points: path.points, closed: path.closed }];
  if (path.subpaths && path.subpaths.length > 0) {
    components.push(...path.subpaths);
  }
  if (components.length <= 1) return [cloneVectorPath(path)];
  return components.map((comp, i) => ({
    id: `path_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 5)}`,
    name: `${path.name} (${i + 1})`,
    points: comp.points.map(cloneAnchorPoint),
    closed: comp.closed,
  }));
}

/** Build SVG path `d` attribute for a single anchor sequence. */
export function buildSvgPathD(points: AnchorPoint[], closed: boolean): string {
  if (points.length === 0) return '';
  let d = `M ${points[0].x} ${points[0].y}`;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    d += ` C ${prev.outX} ${prev.outY}, ${curr.inX} ${curr.inY}, ${curr.x} ${curr.y}`;
  }
  if (closed && points.length > 2) {
    const last = points[points.length - 1];
    const first = points[0];
    d += ` C ${last.outX} ${last.outY}, ${first.inX} ${first.inY}, ${first.x} ${first.y} Z`;
  }
  return d;
}

/** Build SVG path `d` attribute for a VectorPath including any combined subpaths. */
export function buildVectorPathSvgD(path: Pick<VectorPath, 'points' | 'closed' | 'subpaths'>): string {
  const parts: string[] = [];
  if (path.points.length > 0) parts.push(buildSvgPathD(path.points, path.closed));
  if (path.subpaths) {
    for (const sp of path.subpaths) {
      if (sp.points.length > 0) parts.push(buildSvgPathD(sp.points, sp.closed));
    }
  }
  return parts.join(' ');
}

/** Flatten a cubic Bézier anchor sequence to a polyline for hit-testing or scanline rasterization. */
export function flattenCubicPath(
  points: AnchorPoint[],
  closed: boolean,
  stepsPerSegment = 16
): Point2D[] {
  if (points.length === 0) return [];
  const out: Point2D[] = [{ x: points[0].x, y: points[0].y }];
  const segCount = closed && points.length > 2 ? points.length : points.length - 1;
  const steps = Math.max(4, stepsPerSegment);
  for (let i = 0; i < segCount; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      out.push(
        evalCubicBezier(
          { x: a.x, y: a.y },
          { x: a.outX, y: a.outY },
          { x: b.inX, y: b.inY },
          { x: b.x, y: b.y },
          t
        )
      );
    }
  }
  return out;
}

/** Fast hit test checking stroke distance and (for closed paths) interior point-in-polygon. */
export function hitTestPathInteriorOrStroke(
  px: number,
  py: number,
  points: AnchorPoint[],
  closed: boolean,
  threshold: number
): boolean {
  if (points.length === 0) return false;
  if (points.length === 1) return Math.hypot(px - points[0].x, py - points[0].y) <= threshold;
  const hit = findClosestPointOnPath(px, py, { points, closed }, 16);
  if (hit && hit.distance <= threshold) return true;
  if (closed && points.length >= 3) {
    const poly = flattenCubicPath(points, true, 10);
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i].x;
      const yi = poly[i].y;
      const xj = poly[j].x;
      const yj = poly[j].y;
      const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-9) + xi;
      if (intersect) inside = !inside;
    }
    if (inside) return true;
  }
  return false;
}

function pointInPolygonsEvenOdd(px: number, py: number, polys: Point2D[][]): boolean {
  let inside = false;
  for (const poly of polys) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i].x;
      const yi = poly[i].y;
      const xj = poly[j].x;
      const yj = poly[j].y;
      if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-9) + xi) {
        inside = !inside;
      }
    }
  }
  return inside;
}

function boxBlurMask1D(src: Float32Array, dst: Float32Array, w: number, h: number, radius: number, horizontal: boolean): void {
  const r = Math.max(1, Math.round(radius));
  const inv = 1 / (r * 2 + 1);
  if (horizontal) {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let sum = src[row] * (r + 1);
      for (let i = 1; i <= r; i++) sum += src[row + Math.min(w - 1, i)];
      for (let x = 0; x < w; x++) {
        dst[row + x] = sum * inv;
        const removeIdx = Math.max(0, x - r);
        const addIdx = Math.min(w - 1, x + r + 1);
        sum += src[row + addIdx] - src[row + removeIdx];
      }
    }
  } else {
    for (let x = 0; x < w; x++) {
      let sum = src[x] * (r + 1);
      for (let i = 1; i <= r; i++) sum += src[Math.min(h - 1, i) * w + x];
      for (let y = 0; y < h; y++) {
        dst[y * w + x] = sum * inv;
        const removeIdx = Math.max(0, y - r);
        const addIdx = Math.min(h - 1, y + r + 1);
        sum += src[addIdx * w + x] - src[removeIdx * w + x];
      }
    }
  }
}

/**
 * Pure TypeScript rasterization of a VectorPath (including subpaths) to a SelectionMask.
 * Supports sub-pixel anti-aliasing and separable Gaussian-approximated feathering.
 */
export function rasterizeVectorPathToMask(
  path: VectorPath,
  width: number,
  height: number,
  options: RasterizePathOptions = {}
): SelectionMask {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const antiAlias = options.antiAlias !== false;
  const feather = Math.max(0, Number(options.feather ?? 0));

  const polys: Point2D[][] = [];
  if (path.points.length >= 3) polys.push(flattenCubicPath(path.points, true, 16));
  if (path.subpaths) {
    for (const sp of path.subpaths) {
      if (sp.points.length >= 3) polys.push(flattenCubicPath(sp.points, true, 16));
    }
  }

  const data = new Uint8ClampedArray(w * h);
  if (polys.length === 0) {
    return { width: w, height: h, data, bounds: null };
  }

  let minX = w;
  let minY = h;
  let maxX = 0;
  let maxY = 0;
  for (const poly of polys) {
    for (const p of poly) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  const pad = Math.ceil(feather * 2 + 2);
  const startX = Math.max(0, Math.floor(minX) - pad);
  const endX = Math.min(w - 1, Math.ceil(maxX) + pad);
  const startY = Math.max(0, Math.floor(minY) - pad);
  const endY = Math.min(h - 1, Math.ceil(maxY) + pad);

  const subSamples: Array<[number, number]> = antiAlias
    ? [
        [0.25, 0.25],
        [0.75, 0.25],
        [0.25, 0.75],
        [0.75, 0.75],
      ]
    : [[0.5, 0.5]];

  for (let y = startY; y <= endY; y++) {
    const row = y * w;
    for (let x = startX; x <= endX; x++) {
      let hits = 0;
      for (const [ox, oy] of subSamples) {
        if (pointInPolygonsEvenOdd(x + ox, y + oy, polys)) hits++;
      }
      data[row + x] = Math.round((hits / subSamples.length) * 255);
    }
  }

  if (feather >= 0.5) {
    const r = Math.min(120, Math.max(1, Math.round(feather)));
    const a = new Float32Array(w * h);
    const b = new Float32Array(w * h);
    for (let i = 0; i < data.length; i++) a[i] = data[i];
    // 2-pass separable box blur approximates smooth Gaussian feather
    for (let p = 0; p < 2; p++) {
      boxBlurMask1D(a, b, w, h, r, true);
      boxBlurMask1D(b, a, w, h, r, false);
    }
    for (let i = 0; i < data.length; i++) {
      data[i] = Math.max(0, Math.min(255, Math.round(a[i])));
    }
  }

  let bx0 = w;
  let by0 = h;
  let bx1 = -1;
  let by1 = -1;
  for (let y = startY; y <= endY; y++) {
    const row = y * w;
    for (let x = startX; x <= endX; x++) {
      if (data[row + x] > 0) {
        if (x < bx0) bx0 = x;
        if (y < by0) by0 = y;
        if (x > bx1) bx1 = x;
        if (y > by1) by1 = y;
      }
    }
  }

  return {
    width: w,
    height: h,
    data,
    bounds: bx1 >= bx0 && by1 >= by0 ? { x: bx0, y: by0, width: bx1 - bx0 + 1, height: by1 - by0 + 1 } : null,
  };
}

function perpDist(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function rdpSimplify(pts: Point2D[], epsilon: number): Point2D[] {
  if (pts.length <= 2) return pts;
  let maxD = 0;
  let maxIdx = 0;
  const first = pts[0];
  const last = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = perpDist(pts[i], first, last);
    if (d > maxD) {
      maxD = d;
      maxIdx = i;
    }
  }
  if (maxD > epsilon) {
    const left = rdpSimplify(pts.slice(0, maxIdx + 1), epsilon);
    const right = rdpSimplify(pts.slice(maxIdx), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [first, last];
}

/**
 * Convert a SelectionMask boundary into an editable smooth VectorPath.
 * Traces the outer contour via scanline hull sampling + RDP simplification + Catmull-Rom handles.
 */
export function convertSelectionToPath(
  selection: SelectionMask,
  name = 'Work Path',
  simplifyEpsilon = 2.0
): VectorPath | null {
  const { width: w, height: h, data } = selection;
  const scaleX = selection.logicalWidth ? selection.logicalWidth / Math.max(1, w) : 1;
  const scaleY = selection.logicalHeight ? selection.logicalHeight / Math.max(1, h) : 1;
  const isOn = (x: number, y: number): boolean => x >= 0 && y >= 0 && x < w && y < h && data[y * w + x] >= 128;

  const step = Math.max(1, Math.floor(Math.max(w, h) / 220));
  const leftEdge: Point2D[] = [];
  const rightEdge: Point2D[] = [];
  for (let y = 0; y < h; y += step) {
    let lx = -1;
    let rx = -1;
    for (let x = 0; x < w; x++) {
      if (isOn(x, y)) {
        lx = x;
        break;
      }
    }
    if (lx >= 0) {
      for (let x = w - 1; x >= lx; x--) {
        if (isOn(x, y)) {
          rx = x;
          break;
        }
      }
      leftEdge.push({ x: lx * scaleX, y: y * scaleY });
      if (rx !== lx) rightEdge.push({ x: (rx + 1) * scaleX, y: y * scaleY });
    }
  }
  if (leftEdge.length === 0) return null;

  const loop = [...rightEdge, ...leftEdge.reverse()];
  if (loop.length < 3) return null;
  const simplified = rdpSimplify(loop, Math.max(0.5, simplifyEpsilon));
  const rawAnchors: AnchorPoint[] = simplified.map((p) => ({
    x: p.x,
    y: p.y,
    inX: p.x,
    inY: p.y,
    outX: p.x,
    outY: p.y,
    pointType: 'smooth',
    handlesBroken: false,
  }));

  if (rawAnchors.length < 3) return null;
  return {
    id: `path_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    points: recomputeCurvatureHandles(rawAnchors, true),
    closed: true,
  };
}

/** Safe JSON serialization of a VectorPath preserving all optional fields. */
export function serializeVectorPath(path: VectorPath): string {
  return JSON.stringify(cloneVectorPath(path));
}

/** Safe JSON deserialization of a VectorPath (backward compatible with legacy records). */
export function deserializeVectorPath(json: string): VectorPath {
  const raw = JSON.parse(json) as Partial<VectorPath>;
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.points)) {
    throw new Error('Invalid serialized VectorPath');
  }
  const normPoint = (p: Partial<AnchorPoint>): AnchorPoint => {
    const x = Number(p.x ?? 0);
    const y = Number(p.y ?? 0);
    const ap: AnchorPoint = {
      x,
      y,
      inX: Number(p.inX ?? x),
      inY: Number(p.inY ?? y),
      outX: Number(p.outX ?? x),
      outY: Number(p.outY ?? y),
    };
    if (p.pointType === 'corner' || p.pointType === 'smooth' || p.pointType === 'broken') {
      ap.pointType = p.pointType;
    }
    if (typeof p.handlesBroken === 'boolean') {
      ap.handlesBroken = p.handlesBroken;
    }
    return ap;
  };
  const path: VectorPath = {
    id: String(raw.id ?? `path_${Date.now()}`),
    name: String(raw.name ?? 'Path'),
    points: raw.points.map(normPoint),
    closed: Boolean(raw.closed),
  };
  if (typeof raw.isClippingPath === 'boolean') path.isClippingPath = raw.isClippingPath;
  if (Array.isArray(raw.subpaths) && raw.subpaths.length > 0) {
    path.subpaths = raw.subpaths
      .filter((sp) => sp && Array.isArray(sp.points) && sp.points.length > 0)
      .map((sp) => ({
        points: sp.points.map(normPoint),
        closed: Boolean(sp.closed),
      }));
  }
  return path;
}
