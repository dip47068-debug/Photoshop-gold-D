import { AnchorPoint, PixelBuffer, SelectionMask, VectorPath } from './types';
import { clampByte, hexToRgb } from './color';

export const MAX_SELECTION_MASK_DIM = 4096;
export const MAX_SELECTION_MASK_PIXELS = 4096 * 4096;

export interface MaskStorageLayout {
  logicalWidth: number;
  logicalHeight: number;
  maskWidth: number;
  maskHeight: number;
  scaleX: number;
  scaleY: number;
  isProxy: boolean;
}

export function computeMaskStorageLayout(logicalWidth: number, logicalHeight: number): MaskStorageLayout {
  const lw = Math.max(1, Math.round(logicalWidth));
  const lh = Math.max(1, Math.round(logicalHeight));
  const total = lw * lh;
  if (lw <= MAX_SELECTION_MASK_DIM && lh <= MAX_SELECTION_MASK_DIM && total <= MAX_SELECTION_MASK_PIXELS) {
    return { logicalWidth: lw, logicalHeight: lh, maskWidth: lw, maskHeight: lh, scaleX: 1, scaleY: 1, isProxy: false };
  }
  const scale = Math.min(
    MAX_SELECTION_MASK_DIM / Math.max(lw, lh),
    Math.sqrt(MAX_SELECTION_MASK_PIXELS / Math.max(1, total))
  );
  const mw = Math.max(1, Math.min(MAX_SELECTION_MASK_DIM, Math.round(lw * scale)));
  const mh = Math.max(1, Math.min(MAX_SELECTION_MASK_DIM, Math.round(lh * scale)));
  return {
    logicalWidth: lw,
    logicalHeight: lh,
    maskWidth: mw,
    maskHeight: mh,
    scaleX: mw / lw,
    scaleY: mh / lh,
    isProxy: true,
  };
}

export function getSelectionLogicalSize(sel: SelectionMask): {
  logicalWidth: number;
  logicalHeight: number;
  scaleX: number;
  scaleY: number;
} {
  const logicalWidth = sel.logicalWidth ?? sel.width;
  const logicalHeight = sel.logicalHeight ?? sel.height;
  return {
    logicalWidth,
    logicalHeight,
    scaleX: sel.width / Math.max(1, logicalWidth),
    scaleY: sel.height / Math.max(1, logicalHeight),
  };
}

export function sampleSelectionMaskAtDoc(
  selection: SelectionMask | null | undefined,
  docX: number,
  docY: number
): number {
  if (!selection) return 1;
  const lw = selection.logicalWidth ?? selection.width;
  const lh = selection.logicalHeight ?? selection.height;
  if (docX < 0 || docX >= lw || docY < 0 || docY >= lh) return 0;
  const mx = selection.logicalWidth
    ? Math.min(selection.width - 1, Math.max(0, Math.floor((docX / lw) * selection.width)))
    : Math.floor(docX);
  const my = selection.logicalHeight
    ? Math.min(selection.height - 1, Math.max(0, Math.floor((docY / lh) * selection.height)))
    : Math.floor(docY);
  return selection.data[my * selection.width + mx] / 255;
}

function buildMaskMeta(layout: MaskStorageLayout): Pick<SelectionMask, 'width' | 'height' | 'logicalWidth' | 'logicalHeight' | 'maskScale'> {
  if (!layout.isProxy) {
    return { width: layout.maskWidth, height: layout.maskHeight };
  }
  return {
    width: layout.maskWidth,
    height: layout.maskHeight,
    logicalWidth: layout.logicalWidth,
    logicalHeight: layout.logicalHeight,
    maskScale: layout.scaleX,
  };
}

function toLogicalBounds(
  maskBounds: SelectionMask['bounds'],
  layout: MaskStorageLayout
): SelectionMask['bounds'] {
  if (!maskBounds) return null;
  if (!layout.isProxy) return maskBounds;
  const x = Math.max(0, Math.floor(maskBounds.x / layout.scaleX));
  const y = Math.max(0, Math.floor(maskBounds.y / layout.scaleY));
  const right = Math.min(layout.logicalWidth, Math.ceil((maskBounds.x + maskBounds.width) / layout.scaleX));
  const bottom = Math.min(layout.logicalHeight, Math.ceil((maskBounds.y + maskBounds.height) / layout.scaleY));
  return { x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) };
}

function prepareMaskData(
  layout: MaskStorageLayout,
  mode: 'replace' | 'add' | 'subtract' | 'intersect',
  existing?: SelectionMask | null
): Uint8ClampedArray {
  if (
    existing &&
    mode !== 'replace' &&
    mode !== 'intersect' &&
    existing.width === layout.maskWidth &&
    existing.height === layout.maskHeight
  ) {
    return new Uint8ClampedArray(existing.data);
  }
  return new Uint8ClampedArray(layout.maskWidth * layout.maskHeight);
}

export function computeSelectionBounds(
  data: Uint8ClampedArray,
  width: number,
  height: number
): SelectionMask['bounds'] {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[y * width + x] > 0) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

export function createEmptySelection(width: number, height: number): SelectionMask {
  const layout = computeMaskStorageLayout(width, height);
  return {
    ...buildMaskMeta(layout),
    data: new Uint8ClampedArray(layout.maskWidth * layout.maskHeight),
    bounds: null,
  };
}

export function createSelectAll(width: number, height: number): SelectionMask {
  const layout = computeMaskStorageLayout(width, height);
  const data = new Uint8ClampedArray(layout.maskWidth * layout.maskHeight);
  data.fill(255);
  return {
    ...buildMaskMeta(layout),
    data,
    bounds: { x: 0, y: 0, width: layout.logicalWidth, height: layout.logicalHeight },
  };
}

/**
 * Returns true if the selection covers the entire document canvas (e.g. Ctrl+A).
 */
export function isFullCanvasSelection(selection: SelectionMask | null | undefined, width: number, height: number): boolean {
  if (!selection || !selection.bounds) return false;
  const { logicalWidth, logicalHeight } = getSelectionLogicalSize(selection);
  const { bounds, data } = selection;
  if (logicalWidth !== width || logicalHeight !== height) return false;
  if (bounds.x !== 0 || bounds.y !== 0 || bounds.width !== width || bounds.height !== height) return false;
  if (data.length !== selection.width * selection.height) return false;
  for (let i = 0; i < data.length; i++) {
    if (data[i] <= 127) return false;
  }
  return true;
}

/**
 * Returns true if the selection is a solid axis-aligned rectangle matching its bounds
 * (including Ctrl+A Select All and Rectangular Marquee), enabling crisp vector marching ants.
 */
export function isRectangularSelection(selection: SelectionMask | null | undefined): boolean {
  if (!selection || !selection.bounds) return false;
  const { width, height, data, bounds } = selection;
  const { scaleX, scaleY } = getSelectionLogicalSize(selection);
  const x0 = Math.max(0, Math.floor(bounds.x * scaleX));
  const y0 = Math.max(0, Math.floor(bounds.y * scaleY));
  const x1 = Math.min(width - 1, Math.floor((bounds.x + bounds.width - 1) * scaleX));
  const y1 = Math.min(height - 1, Math.floor((bounds.y + bounds.height - 1) * scaleY));
  if (x1 < x0 || y1 < y0) return false;
  for (let y = y0; y <= y1; y++) {
    const row = y * width;
    for (let x = x0; x <= x1; x++) {
      if (data[row + x] <= 127) return false;
    }
  }
  return true;
}

export function createRectSelection(
  width: number,
  height: number,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  mode: 'replace' | 'add' | 'subtract' | 'intersect' = 'replace',
  existing?: SelectionMask | null
): SelectionMask {
  const layout = computeMaskStorageLayout(width, height);
  const data = prepareMaskData(layout, mode, existing);

  const lx0 = Math.max(0, Math.round(Math.min(rx, rx + rw)));
  const ly0 = Math.max(0, Math.round(Math.min(ry, ry + rh)));
  const lx1 = Math.min(layout.logicalWidth - 1, Math.round(Math.max(rx, rx + rw)));
  const ly1 = Math.min(layout.logicalHeight - 1, Math.round(Math.max(ry, ry + rh)));

  const x0 = Math.max(0, Math.floor(lx0 * layout.scaleX));
  const y0 = Math.max(0, Math.floor(ly0 * layout.scaleY));
  const x1 = Math.min(layout.maskWidth - 1, Math.ceil(lx1 * layout.scaleX));
  const y1 = Math.min(layout.maskHeight - 1, Math.ceil(ly1 * layout.scaleY));

  const hasExisting = Boolean(
    existing && existing.width === layout.maskWidth && existing.height === layout.maskHeight
  );

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const idx = y * layout.maskWidth + x;
      if (mode === 'subtract') data[idx] = 0;
      else if (mode === 'intersect') data[idx] = hasExisting ? existing!.data[idx] : 255;
      else data[idx] = 255;
    }
  }
  const bounds =
    !layout.isProxy || mode !== 'replace'
      ? toLogicalBounds(computeSelectionBounds(data, layout.maskWidth, layout.maskHeight), layout)
      : lx1 >= lx0 && ly1 >= ly0
        ? { x: lx0, y: ly0, width: lx1 - lx0 + 1, height: ly1 - ly0 + 1 }
        : null;
  return { ...buildMaskMeta(layout), data, bounds };
}

export function createEllipseSelection(
  width: number,
  height: number,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  mode: 'replace' | 'add' | 'subtract' | 'intersect' = 'replace',
  existing?: SelectionMask | null
): SelectionMask {
  const layout = computeMaskStorageLayout(width, height);
  const data = prepareMaskData(layout, mode, existing);
  const mw = layout.maskWidth;
  const mh = layout.maskHeight;

  const x0 = Math.min(rx, rx + rw) * layout.scaleX;
  const y0 = Math.min(ry, ry + rh) * layout.scaleY;
  const aw = Math.max(1, (Math.abs(rw) * layout.scaleX) / 2);
  const ah = Math.max(1, (Math.abs(rh) * layout.scaleY) / 2);
  const cx = x0 + aw;
  const cy = y0 + ah;

  const minX = Math.max(0, Math.floor(cx - aw));
  const maxX = Math.min(mw - 1, Math.ceil(cx + aw));
  const minY = Math.max(0, Math.floor(cy - ah));
  const maxY = Math.min(mh - 1, Math.ceil(cy + ah));

  const hasExisting = Boolean(existing && existing.width === mw && existing.height === mh);

  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const nx = (x - cx) / aw;
      const ny = (y - cy) / ah;
      const d = nx * nx + ny * ny;
      if (d <= 1) {
        const idx = y * mw + x;
        const aa = d > 0.92 ? clampByte(((1 - d) / 0.08) * 255) : 255;
        if (mode === 'subtract') data[idx] = Math.max(0, data[idx] - aa);
        else if (mode === 'intersect') data[idx] = hasExisting ? Math.min(existing!.data[idx], aa) : aa;
        else data[idx] = Math.max(data[idx], aa);
      }
    }
  }
  return {
    ...buildMaskMeta(layout),
    data,
    bounds: toLogicalBounds(computeSelectionBounds(data, mw, mh), layout),
  };
}

export function createPolygonSelection(
  width: number,
  height: number,
  points: Array<{ x: number; y: number }>,
  mode: 'replace' | 'add' | 'subtract' | 'intersect' = 'replace',
  existing?: SelectionMask | null
): SelectionMask {
  const layout = computeMaskStorageLayout(width, height);
  const mw = layout.maskWidth;
  const mh = layout.maskHeight;
  const data = prepareMaskData(layout, mode, existing);
  if (points.length < 3) {
    return {
      ...buildMaskMeta(layout),
      data,
      bounds: toLogicalBounds(computeSelectionBounds(data, mw, mh), layout),
    };
  }

  const scaledPts = layout.isProxy
    ? points.map((p) => ({ x: p.x * layout.scaleX, y: p.y * layout.scaleY }))
    : points;

  let minY = mh;
  let maxY = 0;
  let minX = mw;
  let maxX = 0;
  for (let i = 0; i < scaledPts.length; i++) {
    const p = scaledPts[i];
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  minY = Math.max(0, Math.floor(minY));
  maxY = Math.min(mh - 1, Math.ceil(maxY));
  minX = Math.max(0, Math.floor(minX));
  maxX = Math.min(mw - 1, Math.ceil(maxX));

  if (maxY < minY || maxX < minX) {
    return {
      ...buildMaskMeta(layout),
      data,
      bounds: existing && mode !== 'replace' ? toLogicalBounds(computeSelectionBounds(data, mw, mh), layout) : null,
    };
  }

  // Fast scanline rasterizer (O(height * avgIntersections)) — 1000x+ faster than per-pixel raycasting
  const n = scaledPts.length;
  const fillVal = mode === 'subtract' ? 0 : 255;
  const nodes: number[] = [];
  let rMinX = mw;
  let rMinY = mh;
  let rMaxX = -1;
  let rMaxY = -1;

  for (let y = minY; y <= maxY; y++) {
    nodes.length = 0;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const yi = scaledPts[i].y;
      const yj = scaledPts[j].y;
      if ((yi > y) !== (yj > y)) {
        const xi = scaledPts[i].x;
        const xj = scaledPts[j].x;
        nodes.push(xi + ((y - yi) * (xj - xi)) / (yj - yi));
      }
    }
    if (nodes.length < 2) continue;
    nodes.sort((a, b) => a - b);

    const hasExisting = Boolean(existing && existing.width === mw && existing.height === mh);
    const rowOff = y * mw;
    for (let k = 0; k + 1 < nodes.length; k += 2) {
      let sx = Math.ceil(nodes[k]);
      let ex = Math.floor(nodes[k + 1] - 1e-6);
      if (nodes[k + 1] === Math.floor(nodes[k + 1])) {
        ex = Math.floor(nodes[k + 1]) - 1;
        if (nodes[k] < nodes[k + 1] && ex < sx && nodes[k + 1] > sx) ex = sx;
      }
      if (sx < 0) sx = 0;
      if (ex >= mw) ex = mw - 1;
      if (sx > ex) continue;
      if (mode === 'intersect' && hasExisting) {
        for (let x = sx; x <= ex; x++) {
          data[rowOff + x] = existing!.data[rowOff + x];
        }
      } else {
        data.fill(fillVal, rowOff + sx, rowOff + ex + 1);
      }
      if (sx < rMinX) rMinX = sx;
      if (ex > rMaxX) rMaxX = ex;
      if (y < rMinY) rMinY = y;
      if (y > rMaxY) rMaxY = y;
    }
  }

  const maskBounds =
    mode === 'replace'
      ? rMaxX >= rMinX && rMaxY >= rMinY
        ? { x: rMinX, y: rMinY, width: rMaxX - rMinX + 1, height: rMaxY - rMinY + 1 }
        : null
      : computeSelectionBounds(data, mw, mh);

  return { ...buildMaskMeta(layout), data, bounds: toLogicalBounds(maskBounds, layout) };
}

// Snap point to strongest nearby Sobel edge gradient (Magnetic Lasso)
export function snapToNearestEdge(buf: PixelBuffer, x: number, y: number, searchRadius = 10): { x: number; y: number } {
  const { width, height, data } = buf;
  const cx = Math.max(1, Math.min(width - 2, Math.round(x)));
  const cy = Math.max(1, Math.min(height - 2, Math.round(y)));
  let bestX = cx;
  let bestY = cy;
  let bestMag = -1;

  for (let dy = -searchRadius; dy <= searchRadius; dy++) {
    const py = cy + dy;
    if (py < 1 || py >= height - 1) continue;
    for (let dx = -searchRadius; dx <= searchRadius; dx++) {
      const px = cx + dx;
      if (px < 1 || px >= width - 1) continue;
      const lum = (xx: number, yy: number) => {
        const i = (yy * width + xx) * 4;
        return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      };
      const gx = lum(px + 1, py) - lum(px - 1, py);
      const gy = lum(px, py + 1) - lum(px, py - 1);
      const mag = gx * gx + gy * gy;
      if (mag > bestMag) {
        bestMag = mag;
        bestX = px;
        bestY = py;
      }
    }
  }
  return bestMag > 160 ? { x: bestX, y: bestY } : { x: cx, y: cy };
}

// Magic Wand / Quick Selection fast scanline flood fill
export function magicWandSelect(
  buf: PixelBuffer,
  startX: number,
  startY: number,
  tolerance = 32,
  contiguous = true,
  mode: 'replace' | 'add' | 'subtract' | 'intersect' = 'replace',
  existing?: SelectionMask | null
): SelectionMask {
  const { width, height, data } = buf;
  const total = width * height;
  const hasExisting = Boolean(existing && existing.width === width && existing.height === height);
  const mask =
    existing && mode !== 'replace' && mode !== 'intersect'
      ? new Uint8ClampedArray(existing.data)
      : new Uint8ClampedArray(total);
  const sx = Math.max(0, Math.min(width - 1, Math.round(startX)));
  const sy = Math.max(0, Math.min(height - 1, Math.round(startY)));
  const sIdx = (sy * width + sx) * 4;
  const tr = data[sIdx], tg = data[sIdx + 1], tb = data[sIdx + 2], ta = data[sIdx + 3];
  const tolSq = tolerance * tolerance * 3;
  const fillVal = mode === 'subtract' ? 0 : 255;

  let rMinX = width;
  let rMinY = height;
  let rMaxX = -1;
  let rMaxY = -1;

  if (!contiguous) {
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const i = row + x;
        const p = i * 4;
        const dr = data[p] - tr;
        const dg = data[p + 1] - tg;
        const db = data[p + 2] - tb;
        const da = data[p + 3] - ta;
        if (dr * dr + dg * dg + db * db + da * da <= tolSq) {
          mask[i] = mode === 'intersect' && hasExisting ? existing!.data[i] : fillVal;
          if (x < rMinX) rMinX = x;
          if (x > rMaxX) rMaxX = x;
          if (y < rMinY) rMinY = y;
          if (y > rMaxY) rMaxY = y;
        }
      }
    }
  } else {
    const visited = new Uint8Array(total);
    // Scanline stack storing (y << 16 | xStart) avoids huge allocations when images < 65535px
    const stackX: number[] = [sx];
    const stackY: number[] = [sy];

    while (stackX.length > 0) {
      const x0 = stackX.pop()!;
      const y = stackY.pop()!;
      const row = y * width;
      if (visited[row + x0]) continue;

      const p0 = (row + x0) * 4;
      const dr0 = data[p0] - tr;
      const dg0 = data[p0 + 1] - tg;
      const db0 = data[p0 + 2] - tb;
      const da0 = data[p0 + 3] - ta;
      if (dr0 * dr0 + dg0 * dg0 + db0 * db0 + da0 * da0 > tolSq) continue;

      let lx = x0;
      while (lx > 0 && !visited[row + lx - 1]) {
        const p = (row + lx - 1) * 4;
        const dr = data[p] - tr;
        const dg = data[p + 1] - tg;
        const db = data[p + 2] - tb;
        const da = data[p + 3] - ta;
        if (dr * dr + dg * dg + db * db + da * da > tolSq) break;
        lx--;
      }

      let rx = x0;
      while (rx < width - 1 && !visited[row + rx + 1]) {
        const p = (row + rx + 1) * 4;
        const dr = data[p] - tr;
        const dg = data[p + 1] - tg;
        const db = data[p + 2] - tb;
        const da = data[p + 3] - ta;
        if (dr * dr + dg * dg + db * db + da * da > tolSq) break;
        rx++;
      }

      visited.fill(1, row + lx, row + rx + 1);
      if (mode === 'intersect' && hasExisting) {
        for (let x = lx; x <= rx; x++) {
          mask[row + x] = existing!.data[row + x];
        }
      } else {
        mask.fill(fillVal, row + lx, row + rx + 1);
      }
      if (lx < rMinX) rMinX = lx;
      if (rx > rMaxX) rMaxX = rx;
      if (y < rMinY) rMinY = y;
      if (y > rMaxY) rMaxY = y;

      if (y > 0) {
        const upRow = (y - 1) * width;
        let inSpan = false;
        for (let x = lx; x <= rx; x++) {
          const idx = upRow + x;
          if (!visited[idx]) {
            const p = idx * 4;
            const dr = data[p] - tr;
            const dg = data[p + 1] - tg;
            const db = data[p + 2] - tb;
            const da = data[p + 3] - ta;
            if (dr * dr + dg * dg + db * db + da * da <= tolSq) {
              if (!inSpan) {
                stackX.push(x);
                stackY.push(y - 1);
                inSpan = true;
              }
            } else {
              inSpan = false;
            }
          } else {
            inSpan = false;
          }
        }
      }

      if (y < height - 1) {
        const dnRow = (y + 1) * width;
        let inSpan = false;
        for (let x = lx; x <= rx; x++) {
          const idx = dnRow + x;
          if (!visited[idx]) {
            const p = idx * 4;
            const dr = data[p] - tr;
            const dg = data[p + 1] - tg;
            const db = data[p + 2] - tb;
            const da = data[p + 3] - ta;
            if (dr * dr + dg * dg + db * db + da * da <= tolSq) {
              if (!inSpan) {
                stackX.push(x);
                stackY.push(y + 1);
                inSpan = true;
              }
            } else {
              inSpan = false;
            }
          } else {
            inSpan = false;
          }
        }
      }
    }
  }

  const bounds =
    mode === 'replace'
      ? rMaxX >= rMinX && rMaxY >= rMinY
        ? { x: rMinX, y: rMinY, width: rMaxX - rMinX + 1, height: rMaxY - rMinY + 1 }
        : null
      : computeSelectionBounds(mask, width, height);

  return { width, height, data: mask, bounds };
}

// Object Selection: segments foreground subject inside dragged bounding box against box-perimeter background
export function objectSelectInBox(
  buf: PixelBuffer,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  tolerance = 32,
  mode: 'replace' | 'add' | 'subtract' | 'intersect' = 'replace',
  existing?: SelectionMask | null
): SelectionMask {
  const { width, height, data } = buf;
  const hasExisting = Boolean(existing && existing.width === width && existing.height === height);
  const mask =
    existing && mode !== 'replace' && mode !== 'intersect'
      ? new Uint8ClampedArray(existing.data)
      : new Uint8ClampedArray(width * height);
  const x0 = Math.max(0, Math.round(Math.min(rx, rx + rw)));
  const y0 = Math.max(0, Math.round(Math.min(ry, ry + rh)));
  const x1 = Math.min(width - 1, Math.round(Math.max(rx, rx + rw)));
  const y1 = Math.min(height - 1, Math.round(Math.max(ry, ry + rh)));
  if (x1 - x0 < 3 || y1 - y0 < 3) {
    return createRectSelection(width, height, rx, ry, rw, rh, mode, existing);
  }

  // Estimate background color along the 2px perimeter of the bounding box
  let bgR = 0, bgG = 0, bgB = 0, bgA = 0, count = 0;
  for (let x = x0; x <= x1; x++) {
    for (const y of [y0, y1]) {
      const p = (y * width + x) * 4;
      bgR += data[p];
      bgG += data[p + 1];
      bgB += data[p + 2];
      bgA += data[p + 3];
      count++;
    }
  }
  for (let y = y0 + 1; y < y1; y++) {
    for (const x of [x0, x1]) {
      const p = (y * width + x) * 4;
      bgR += data[p];
      bgG += data[p + 1];
      bgB += data[p + 2];
      bgA += data[p + 3];
      count++;
    }
  }
  bgR /= Math.max(1, count);
  bgG /= Math.max(1, count);
  bgB /= Math.max(1, count);
  bgA /= Math.max(1, count);

  const thresh = Math.max(18, tolerance * 1.35);
  let fgCount = 0;
  const localMask = new Uint8Array((x1 - x0 + 1) * (y1 - y0 + 1));
  const bw = x1 - x0 + 1;

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const p = (y * width + x) * 4;
      const dist = Math.hypot(data[p] - bgR, data[p + 1] - bgG, data[p + 2] - bgB, (data[p + 3] - bgA) * 0.8);
      if (dist > thresh) {
        localMask[(y - y0) * bw + (x - x0)] = 255;
        fgCount++;
      }
    }
  }

  // Fallback to full box if box has uniform color (no distinct perimeter vs interior contrast)
  const boxArea = bw * (y1 - y0 + 1);
  if (fgCount < Math.max(4, boxArea * 0.015)) {
    return createRectSelection(width, height, rx, ry, rw, rh, mode, existing);
  }

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (localMask[(y - y0) * bw + (x - x0)] > 0) {
        const idx = y * width + x;
        if (mode === 'subtract') mask[idx] = 0;
        else if (mode === 'intersect') mask[idx] = hasExisting ? existing!.data[idx] : 255;
        else mask[idx] = 255;
      }
    }
  }
  return { width, height, data: mask, bounds: computeSelectionBounds(mask, width, height) };
}

export function selectByColorRange(
  buf: PixelBuffer,
  targetHex: string,
  fuzziness: number
): SelectionMask {
  const { width, height, data } = buf;
  const rgb = hexToRgb(targetHex);
  const mask = new Uint8ClampedArray(width * height);
  const maxDist = Math.max(8, fuzziness * 2.5);

  for (let i = 0; i < width * height; i++) {
    const p = i * 4;
    if (data[p + 3] === 0) continue;
    const d = Math.hypot(data[p] - rgb.r, data[p + 1] - rgb.g, data[p + 2] - rgb.b);
    if (d <= maxDist) {
      mask[i] = d < maxDist * 0.6 ? 255 : clampByte(((maxDist - d) / (maxDist * 0.4)) * 255);
    }
  }
  return { width, height, data: mask, bounds: computeSelectionBounds(mask, width, height) };
}

export function invertSelection(sel: SelectionMask): SelectionMask {
  const data = new Uint8ClampedArray(sel.data.length);
  for (let i = 0; i < data.length; i++) data[i] = 255 - sel.data[i];
  const maskBounds = computeSelectionBounds(data, sel.width, sel.height);
  const layout = computeMaskStorageLayout(sel.logicalWidth ?? sel.width, sel.logicalHeight ?? sel.height);
  return {
    ...sel,
    data,
    bounds: toLogicalBounds(maskBounds, layout),
  };
}

export function featherSelection(sel: SelectionMask, radius: number): SelectionMask {
  const { scaleX, scaleY, logicalWidth, logicalHeight } = getSelectionLogicalSize(sel);
  const r = Math.max(1, Math.min(25, Math.round(radius * Math.min(scaleX, scaleY) || radius)));
  const { width, height, data } = sel;
  const activeBounds = computeSelectionBounds(data, width, height);
  if (!activeBounds) {
    return { ...sel, data: new Uint8ClampedArray(width * height), bounds: null };
  }

  const out = new Uint8ClampedArray(width * height);
  const bx0 = Math.max(0, activeBounds.x - r);
  const by0 = Math.max(0, activeBounds.y - r);
  const bx1 = Math.min(width - 1, activeBounds.x + activeBounds.width - 1 + r);
  const by1 = Math.min(height - 1, activeBounds.y + activeBounds.height - 1 + r);
  const rw = bx1 - bx0 + 1;
  const rh = by1 - by0 + 1;
  const win = r * 2 + 1;
  const invWin = 1 / win;
  const wm1 = width - 1;
  const hm1 = height - 1;

  // O(1) sliding window separable box blur restricted to the dirty ROI
  const horiz = new Float32Array(rw * rh);
  for (let ly = 0; ly < rh; ly++) {
    const y = by0 + ly;
    const rowOff = y * width;
    const hRow = ly * rw;
    let sum = 0;
    for (let k = -r; k <= r; k++) {
      const sx = bx0 + k < 0 ? 0 : bx0 + k > wm1 ? wm1 : bx0 + k;
      sum += data[rowOff + sx];
    }
    horiz[hRow] = sum * invWin;
    for (let lx = 1; lx < rw; lx++) {
      const x = bx0 + lx;
      const remX = x - r - 1 < 0 ? 0 : x - r - 1;
      const addX = x + r > wm1 ? wm1 : x + r;
      sum += data[rowOff + addX] - data[rowOff + remX];
      horiz[hRow + lx] = sum * invWin;
    }
  }

  let rMinX = width;
  let rMinY = height;
  let rMaxX = -1;
  let rMaxY = -1;

  for (let lx = 0; lx < rw; lx++) {
    const x = bx0 + lx;
    let sum = 0;
    for (let k = -r; k <= r; k++) {
      const sy = by0 + k;
      if (sy >= by0 && sy <= by1) {
        sum += horiz[(sy - by0) * rw + lx];
      } else {
        const clampedY = sy < 0 ? 0 : sy > hm1 ? hm1 : sy;
        sum += horiz[(Math.max(by0, Math.min(by1, clampedY)) - by0) * rw + lx];
      }
    }
    const v0 = clampByte(sum * invWin);
    if (v0 > 0) {
      out[by0 * width + x] = v0;
      if (x < rMinX) rMinX = x;
      if (x > rMaxX) rMaxX = x;
      if (by0 < rMinY) rMinY = by0;
      if (by0 > rMaxY) rMaxY = by0;
    }

    for (let ly = 1; ly < rh; ly++) {
      const y = by0 + ly;
      const remY = Math.max(0, y - r - 1) - by0;
      const addY = Math.min(hm1, y + r) - by0;
      const remVal = remY >= 0 && remY < rh ? horiz[remY * rw + lx] : 0;
      const addVal = addY >= 0 && addY < rh ? horiz[addY * rw + lx] : 0;
      sum += addVal - remVal;
      const v = clampByte(sum * invWin);
      if (v > 0) {
        out[y * width + x] = v;
        if (x < rMinX) rMinX = x;
        if (x > rMaxX) rMaxX = x;
        if (y < rMinY) rMinY = y;
        if (y > rMaxY) rMaxY = y;
      }
    }
  }

  const maskBounds =
    rMaxX >= rMinX && rMaxY >= rMinY
      ? { x: rMinX, y: rMinY, width: rMaxX - rMinX + 1, height: rMaxY - rMinY + 1 }
      : null;

  const layout = computeMaskStorageLayout(logicalWidth, logicalHeight);
  return { ...sel, data: out, bounds: toLogicalBounds(maskBounds, layout) };
}

export function expandOrContractSelection(sel: SelectionMask, deltaPx: number): SelectionMask {
  const { scaleX, scaleY, logicalWidth, logicalHeight } = getSelectionLogicalSize(sel);
  const steps = Math.min(20, Math.max(1, Math.abs(Math.round(deltaPx * Math.min(scaleX, scaleY) || deltaPx))));
  const expand = deltaPx > 0;
  const { width, height } = sel;
  const activeBounds = computeSelectionBounds(sel.data, width, height);
  if (!activeBounds || deltaPx === 0) {
    return { ...sel, data: new Uint8ClampedArray(sel.data), bounds: sel.bounds };
  }

  const pad = steps + 1;
  const bx0 = Math.max(1, activeBounds.x - pad);
  const by0 = Math.max(1, activeBounds.y - pad);
  const bx1 = Math.min(width - 2, activeBounds.x + activeBounds.width - 1 + pad);
  const by1 = Math.min(height - 2, activeBounds.y + activeBounds.height - 1 + pad);

  let curr = new Uint8ClampedArray(sel.data);
  let next = new Uint8ClampedArray(sel.data);

  for (let s = 0; s < steps; s++) {
    for (let y = by0; y <= by1; y++) {
      const row = y * width;
      for (let x = bx0; x <= bx1; x++) {
        const idx = row + x;
        const c = curr[idx];
        const l = curr[idx - 1];
        const r = curr[idx + 1];
        const u = curr[idx - width];
        const d = curr[idx + width];
        if (expand) {
          let m = c > l ? c : l;
          if (r > m) m = r;
          if (u > m) m = u;
          if (d > m) m = d;
          next[idx] = m;
        } else {
          let m = c < l ? c : l;
          if (r < m) m = r;
          if (u < m) m = u;
          if (d < m) m = d;
          next[idx] = m;
        }
      }
    }
    const tmp = curr;
    curr = next;
    next = tmp;
  }

  const layout = computeMaskStorageLayout(logicalWidth, logicalHeight);
  return { ...sel, data: curr, bounds: toLogicalBounds(computeSelectionBounds(curr, width, height), layout) };
}

function sampleSelectionWeight(
  selection: SelectionMask | null,
  layerX: number,
  layerY: number,
  offsetX: number,
  offsetY: number
): number {
  return sampleSelectionMaskAtDoc(selection, layerX + offsetX, layerY + offsetY);
}

export function clearSelectionPixels(
  buf: PixelBuffer,
  selection: SelectionMask | null,
  offsetX = 0,
  offsetY = 0
): PixelBuffer {
  const out = new Uint8ClampedArray(buf.data);
  if (!selection) {
    for (let i = 0; i < buf.width * buf.height; i++) {
      out[i * 4 + 3] = 0;
    }
    return { width: buf.width, height: buf.height, data: out };
  }
  if (!selection.logicalWidth && offsetX === 0 && offsetY === 0 && buf.width === selection.width && buf.height === selection.height) {
    const total = buf.width * buf.height;
    for (let i = 0; i < total; i++) {
      const w = selection.data[i] / 255;
      if (w > 0) {
        out[i * 4 + 3] = clampByte(out[i * 4 + 3] * (1 - w));
      }
    }
    return { width: buf.width, height: buf.height, data: out };
  }
  for (let y = 0; y < buf.height; y++) {
    for (let x = 0; x < buf.width; x++) {
      const w = sampleSelectionWeight(selection, x, y, offsetX, offsetY);
      if (w > 0) {
        const idx = (y * buf.width + x) * 4;
        out[idx + 3] = clampByte(out[idx + 3] * (1 - w));
      }
    }
  }
  return { width: buf.width, height: buf.height, data: out };
}

export function fillSelectionPixels(
  buf: PixelBuffer,
  hexColor: string,
  opacity: number,
  selection: SelectionMask | null,
  offsetX = 0,
  offsetY = 0
): PixelBuffer {
  const rgb = hexToRgb(hexColor);
  const op = Math.max(0, Math.min(1, opacity / 100));
  const out = new Uint8ClampedArray(buf.data);

  for (let y = 0; y < buf.height; y++) {
    for (let x = 0; x < buf.width; x++) {
      const selW = sampleSelectionWeight(selection, x, y, offsetX, offsetY);
      const w = selW * op;
      if (w <= 0) continue;
      const p = (y * buf.width + x) * 4;
      out[p] = clampByte(out[p] * (1 - w) + rgb.r * w);
      out[p + 1] = clampByte(out[p + 1] * (1 - w) + rgb.g * w);
      out[p + 2] = clampByte(out[p + 2] * (1 - w) + rgb.b * w);
      out[p + 3] = clampByte(Math.max(out[p + 3], 255 * w));
    }
  }
  return { width: buf.width, height: buf.height, data: out };
}

export function strokeSelectionPixels(
  buf: PixelBuffer,
  hexColor: string,
  strokeWidth: number,
  selection: SelectionMask | null,
  offsetX = 0,
  offsetY = 0
): PixelBuffer {
  const rgb = hexToRgb(hexColor);
  const { width, height } = buf;
  const out = new Uint8ClampedArray(buf.data);
  const sw = Math.max(1, Math.round(strokeWidth));

  if (!selection) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (x < sw || x >= width - sw || y < sw || y >= height - sw) {
          const p = (y * width + x) * 4;
          out[p] = rgb.r;
          out[p + 1] = rgb.g;
          out[p + 2] = rgb.b;
          out[p + 3] = 255;
        }
      }
    }
    return { width, height, data: out };
  }

  const mask = selection.data;
  const mw = selection.width;
  const mh = selection.height;
  const { scaleX, scaleY } = getSelectionLogicalSize(selection);
  const boundary = new Uint8Array(mw * mh);
  for (let y = 0; y < mh; y++) {
    for (let x = 0; x < mw; x++) {
      const idx = y * mw + x;
      if (mask[idx] > 127) {
        const isEdge =
          x === 0 ||
          x === mw - 1 ||
          y === 0 ||
          y === mh - 1 ||
          mask[idx - 1] <= 127 ||
          mask[idx + 1] <= 127 ||
          mask[idx - mw] <= 127 ||
          mask[idx + mw] <= 127;
        if (isEdge) boundary[idx] = 1;
      }
    }
  }

  const r = Math.max(0, Math.floor(sw / 2));
  const ox = Math.round(offsetX);
  const oy = Math.round(offsetY);
  for (let my = 0; my < mh; my++) {
    const docY = Math.round(my / scaleY);
    for (let mx = 0; mx < mw; mx++) {
      if (!boundary[my * mw + mx]) continue;
      const docX = Math.round(mx / scaleX);
      for (let dy = -r; dy <= r; dy++) {
        const py = docY + dy - oy;
        if (py < 0 || py >= height) continue;
        for (let dx = -r; dx <= r; dx++) {
          const px = docX + dx - ox;
          if (px < 0 || px >= width) continue;
          if (dx * dx + dy * dy <= r * r + 1) {
            const p = (py * width + px) * 4;
            out[p] = rgb.r;
            out[p + 1] = rgb.g;
            out[p + 2] = rgb.b;
            out[p + 3] = 255;
          }
        }
      }
    }
  }

  return { width, height, data: out };
}

/**
 * Smooths jagged corners and stray pixel noise along a selection boundary.
 * Uses a separable box blur followed by a steep anti-aliased threshold around 128,
 * matching Photoshop's Select → Modify → Smooth behavior.
 */
export function smoothSelection(sel: SelectionMask, radius = 4): SelectionMask {
  const { width, height, data } = sel;
  const { scaleX, scaleY, logicalWidth, logicalHeight } = getSelectionLogicalSize(sel);
  const effRadius = Math.max(1, Math.min(32, Math.round(radius * Math.min(scaleX, scaleY) || radius)));
  const activeBounds = computeSelectionBounds(data, width, height);
  if (!activeBounds) {
    return { ...sel, data: new Uint8ClampedArray(data), bounds: null };
  }

  const pad = effRadius + 2;
  const bx0 = Math.max(0, activeBounds.x - pad);
  const by0 = Math.max(0, activeBounds.y - pad);
  const bx1 = Math.min(width - 1, activeBounds.x + activeBounds.width - 1 + pad);
  const by1 = Math.min(height - 1, activeBounds.y + activeBounds.height - 1 + pad);
  const rw = bx1 - bx0 + 1;
  const rh = by1 - by0 + 1;
  const invWin = 1 / (effRadius * 2 + 1);
  const horiz = new Float32Array(rw * rh);
  const blurred = new Float32Array(rw * rh);

  // Horizontal pass
  for (let ly = 0; ly < rh; ly++) {
    const y = by0 + ly;
    const rowOff = y * width;
    const hRow = ly * rw;
    let sum = 0;
    for (let k = -effRadius; k <= effRadius; k++) {
      const sx = Math.max(0, Math.min(width - 1, bx0 + k));
      sum += data[rowOff + sx];
    }
    horiz[hRow] = sum * invWin;
    for (let lx = 1; lx < rw; lx++) {
      const x = bx0 + lx;
      const remX = Math.max(0, x - effRadius - 1);
      const addX = Math.min(width - 1, x + effRadius);
      sum += data[rowOff + addX] - data[rowOff + remX];
      horiz[hRow + lx] = sum * invWin;
    }
  }

  // Vertical pass
  for (let lx = 0; lx < rw; lx++) {
    let sum = 0;
    for (let k = -effRadius; k <= effRadius; k++) {
      const sy = Math.max(0, Math.min(rh - 1, k));
      sum += horiz[sy * rw + lx];
    }
    blurred[lx] = sum * invWin;
    for (let ly = 1; ly < rh; ly++) {
      const remY = Math.max(0, ly - effRadius - 1);
      const addY = Math.min(rh - 1, ly + effRadius);
      sum += horiz[addY * rw + lx] - horiz[remY * rw + lx];
      blurred[ly * rw + lx] = sum * invWin;
    }
  }

  // Smooth threshold band around 128 to round corners while keeping clean anti-aliased edges
  const out = new Uint8ClampedArray(width * height);
  const bandHalf = 18;
  let rMinX = width;
  let rMinY = height;
  let rMaxX = -1;
  let rMaxY = -1;

  for (let ly = 0; ly < rh; ly++) {
    const y = by0 + ly;
    const bRow = ly * rw;
    const oRow = y * width;
    for (let lx = 0; lx < rw; lx++) {
      const v = blurred[bRow + lx];
      let nextVal = 0;
      if (v >= 127.5 + bandHalf) {
        nextVal = 255;
      } else if (v > 127.5 - bandHalf) {
        const t = (v - (127.5 - bandHalf)) / (bandHalf * 2);
        // smoothstep
        nextVal = clampByte(t * t * (3 - 2 * t) * 255);
      }
      if (nextVal > 0) {
        const x = bx0 + lx;
        out[oRow + x] = nextVal;
        if (x < rMinX) rMinX = x;
        if (x > rMaxX) rMaxX = x;
        if (y < rMinY) rMinY = y;
        if (y > rMaxY) rMaxY = y;
      }
    }
  }

  const maskBounds =
    rMaxX >= rMinX && rMaxY >= rMinY
      ? { x: rMinX, y: rMinY, width: rMaxX - rMinX + 1, height: rMaxY - rMinY + 1 }
      : null;
  const layout = computeMaskStorageLayout(logicalWidth, logicalHeight);
  return { ...sel, data: out, bounds: toLogicalBounds(maskBounds, layout) };
}

function perpDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return (px - cx) * (px - cx) + (py - cy) * (py - cy);
}

function simplifyPolylineDP(
  pts: Array<{ x: number; y: number }>,
  tolerance: number
): Array<{ x: number; y: number }> {
  if (pts.length <= 4) return pts;
  const tolSq = tolerance * tolerance;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    let maxD = 0;
    let idx = -1;
    for (let i = a + 1; i < b; i++) {
      const d = perpDistSq(pts[i].x, pts[i].y, pts[a].x, pts[a].y, pts[b].x, pts[b].y);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (idx >= 0 && maxD > tolSq) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  const out: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < pts.length; i++) {
    if (keep[i]) out.push(pts[i]);
  }
  return out;
}

/**
 * Converts a selection mask into an editable closed vector Bézier path (Work Path).
 * Uses marching-squares boundary edge extraction followed by Douglas-Peucker simplification
 * and smooth tangent handle synthesis.
 */
export function selectionToPath(
  sel: SelectionMask | null | undefined,
  tolerance = 2,
  name = 'Work Path'
): VectorPath | null {
  if (!sel || !sel.bounds) return null;
  const { width, height, data } = sel;
  const { scaleX, scaleY } = getSelectionLogicalSize(sel);

  // Sample mask on a compact working grid for very large masks
  const maxDim = 256;
  const stepX = Math.max(1, Math.ceil(width / maxDim));
  const stepY = Math.max(1, Math.ceil(height / maxDim));
  const gw = Math.max(1, Math.floor(width / stepX));
  const gh = Math.max(1, Math.floor(height / stepY));
  const isInside = (gx: number, gy: number): boolean => {
    if (gx < 0 || gy < 0 || gx >= gw || gy >= gh) return false;
    return data[(gy * stepY) * width + gx * stepX] > 127;
  };

  // Directed boundary edges: edge from (x0,y0) -> (x1,y1) with interior on the right
  const adj = new Map<string, Array<{ x: number; y: number }>>();
  const addEdge = (x0: number, y0: number, x1: number, y1: number) => {
    const key = `${x0},${y0}`;
    let list = adj.get(key);
    if (!list) {
      list = [];
      adj.set(key, list);
    }
    list.push({ x: x1, y: y1 });
  };

  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      if (!isInside(gx, gy)) continue;
      if (!isInside(gx, gy - 1)) addEdge(gx, gy, gx + 1, gy);
      if (!isInside(gx + 1, gy)) addEdge(gx + 1, gy, gx + 1, gy + 1);
      if (!isInside(gx, gy + 1)) addEdge(gx + 1, gy + 1, gx, gy + 1);
      if (!isInside(gx - 1, gy)) addEdge(gx, gy + 1, gx, gy);
    }
  }

  if (adj.size === 0) return null;

  // Trace the longest closed contour loop
  let bestLoop: Array<{ x: number; y: number }> = [];
  while (adj.size > 0) {
    const startKey = adj.keys().next().value as string;
    const [sx, sy] = startKey.split(',').map(Number);
    const loop: Array<{ x: number; y: number }> = [{ x: sx, y: sy }];
    let cx = sx;
    let cy = sy;
    let guard = adj.size * 4 + 32;
    while (guard-- > 0) {
      const k = `${cx},${cy}`;
      const list = adj.get(k);
      if (!list || list.length === 0) break;
      const next = list.pop()!;
      if (list.length === 0) adj.delete(k);
      cx = next.x;
      cy = next.y;
      if (cx === sx && cy === sy) break;
      loop.push({ x: cx, y: cy });
    }
    if (loop.length > bestLoop.length) bestLoop = loop;
  }

  if (bestLoop.length < 3) return null;

  // Map grid coords back to logical document coords
  const docLoop = bestLoop.map((p) => ({
    x: (p.x * stepX) / scaleX,
    y: (p.y * stepY) / scaleY,
  }));

  // Remove collinear points first
  const nonCollinear: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < docLoop.length; i++) {
    const prev = docLoop[(i - 1 + docLoop.length) % docLoop.length];
    const curr = docLoop[i];
    const next = docLoop[(i + 1) % docLoop.length];
    const cross = (curr.x - prev.x) * (next.y - curr.y) - (curr.y - prev.y) * (next.x - curr.x);
    if (Math.abs(cross) > 1e-3) nonCollinear.push(curr);
  }
  const working = nonCollinear.length >= 3 ? nonCollinear : docLoop;
  const effTol = Math.max(0.5, tolerance * (stepX / scaleX));
  // Split into two halves so closed loop endpoints are preserved properly
  const half = Math.floor(working.length / 2);
  const firstHalf = simplifyPolylineDP(working.slice(0, half + 1), effTol);
  const secondHalf = simplifyPolylineDP(working.slice(half).concat([working[0]]), effTol);
  const simplified = firstHalf.slice(0, -1).concat(secondHalf.slice(0, -1));
  const finalPts = simplified.length >= 3 ? simplified : working.slice(0, Math.min(working.length, 64));

  // Build AnchorPoints with smooth handles on gentle corners, sharp handles on tight corners
  const anchors: AnchorPoint[] = finalPts.map((curr, i) => {
    const prev = finalPts[(i - 1 + finalPts.length) % finalPts.length];
    const next = finalPts[(i + 1) % finalPts.length];
    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const l1 = Math.hypot(v1x, v1y) || 1;
    const l2 = Math.hypot(v2x, v2y) || 1;
    const dot = (v1x * v2x + v1y * v2y) / (l1 * l2);
    // Corner if turn angle > ~45°
    if (dot < 0.7) {
      return { x: curr.x, y: curr.y, inX: curr.x, inY: curr.y, outX: curr.x, outY: curr.y };
    }
    const tx = (v1x / l1 + v2x / l2) * 0.5;
    const ty = (v1y / l1 + v2y / l2) * 0.5;
    const tl = Math.hypot(tx, ty) || 1;
    const hIn = Math.min(l1 * 0.25, 40);
    const hOut = Math.min(l2 * 0.25, 40);
    return {
      x: curr.x,
      y: curr.y,
      inX: curr.x - (tx / tl) * hIn,
      inY: curr.y - (ty / tl) * hIn,
      outX: curr.x + (tx / tl) * hOut,
      outY: curr.y + (ty / tl) * hOut,
    };
  });

  return {
    id: `path-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name,
    points: anchors,
    closed: true,
  };
}

