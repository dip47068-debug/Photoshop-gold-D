import type {
  FrameworkBorderConfig,
  FrameworkBorderType,
  FrameworkBorderUnit,
  PrintProductionConfig,
} from './types';
import { toPixels } from './units';

export interface FrameworkBorderTypeMeta {
  id: FrameworkBorderType;
  label: string;
  desc: string;
}

export const FRAMEWORK_BORDER_TYPES: FrameworkBorderTypeMeta[] = [
  { id: 'outer', label: 'Outer Border', desc: 'Clean solid frame around the outer canvas edge.' },
  { id: 'inner', label: 'Inner Border', desc: 'Inset matte frame inside the artwork boundary.' },
  { id: 'double', label: 'Double Border', desc: 'Concentric dual-line architectural frame with adjustable gap.' },
  { id: 'triple', label: 'Triple Border', desc: 'Classic three-band exhibition/hoarding print frame.' },
  { id: 'rounded', label: 'Rounded Border', desc: 'Smooth curved-corner frame with independent side weights.' },
  { id: 'decorative', label: 'Decorative Border', desc: 'Classic print border with ornate corner rosettes & flourishes.' },
  { id: 'gradient', label: 'Gradient Border', desc: 'Smooth dual-color diagonal gradient framing band.' },
  { id: 'shadow', label: 'Shadow Border', desc: 'Soft dimensional drop-shadow matte frame.' },
  { id: 'custom-shape', label: 'Custom Shape Border', desc: 'Beveled, notched, diamond, or scalloped corner frame.' },
  { id: 'dashed', label: 'Dashed Border', desc: 'Crisp precision dashed cutting/display frame.' },
  { id: 'dotted', label: 'Dotted Border', desc: 'Evenly spaced dotted graphic design border.' },
  { id: 'multi-color', label: 'Multi-Color Border', desc: 'Independent color stop per edge (Top/Right/Bottom/Left).' },
  { id: 'artistic', label: 'Artistic Frame Border', desc: 'Layered gallery frame with mitered highlights & corner pins.' },
];

export const DEFAULT_FRAMEWORK_BORDER: FrameworkBorderConfig = {
  enabled: false,
  type: 'double',
  top: 2,
  bottom: 2,
  left: 2,
  right: 2,
  lockUniform: true,
  unit: 'in',
  color: '#1f2937',
  secondaryColor: '#3b82f6',
  multiColors: ['#ef4444', '#f59e0b', '#10b981', '#3b82f6'],
  opacity: 100,
  radius: 1,
  spacing: 1,
  alignment: 'inside',
  position: 'overlay',
  shapeStyle: 'beveled',
};

export const BUILTIN_BORDER_PRESETS: Array<{ name: string; config: FrameworkBorderConfig }> = [
  {
    name: 'Billboard Double Blue',
    config: {
      ...DEFAULT_FRAMEWORK_BORDER,
      enabled: true,
      type: 'double',
      top: 4,
      bottom: 4,
      left: 4,
      right: 4,
      spacing: 2,
      unit: 'in',
      color: '#0f172a',
      secondaryColor: '#2563eb',
    },
  },
  {
    name: 'Gold Gallery Artistic',
    config: {
      ...DEFAULT_FRAMEWORK_BORDER,
      enabled: true,
      type: 'artistic',
      top: 3,
      bottom: 3,
      left: 3,
      right: 3,
      spacing: 1.5,
      unit: 'in',
      color: '#b45309',
      secondaryColor: '#fbbf24',
    },
  },
  {
    name: 'Flex Banner Gradient',
    config: {
      ...DEFAULT_FRAMEWORK_BORDER,
      enabled: true,
      type: 'gradient',
      top: 5,
      bottom: 5,
      left: 5,
      right: 5,
      radius: 2,
      unit: 'in',
      color: '#1d4ed8',
      secondaryColor: '#06b6d4',
    },
  },
  {
    name: 'Festival Multi-Color',
    config: {
      ...DEFAULT_FRAMEWORK_BORDER,
      enabled: true,
      type: 'multi-color',
      top: 4,
      bottom: 4,
      left: 4,
      right: 4,
      unit: 'in',
      multiColors: ['#ef4444', '#f59e0b', '#10b981', '#3b82f6'],
    },
  },
  {
    name: 'Cutline Dashed Poster',
    config: {
      ...DEFAULT_FRAMEWORK_BORDER,
      enabled: true,
      type: 'dashed',
      top: 1.5,
      bottom: 1.5,
      left: 1.5,
      right: 1.5,
      spacing: 2,
      unit: 'in',
      color: '#f8fafc',
      opacity: 90,
    },
  },
];

export const DEFAULT_PRINT_PRODUCTION: PrintProductionConfig = {
  layoutType: 'billboard',
  orientation: 'landscape',
  bleedValue: 2,
  bleedUnit: 'in',
  safeMarginValue: 6,
  safeMarginUnit: 'in',
  showBleed: false,
  showCropMarks: false,
  showSafeMargin: false,
  showTileGrid: false,
  tileSectionCols: 2,
  tileSectionRows: 2,
  maxProjectCapacityGb: 100,
  backgroundKind: 'white',
  backgroundColor: '#ffffff',
};

const BORDER_PRESETS_KEY = 'photoshopd_custom_border_presets_v1';

export interface SavedBorderPreset {
  id: string;
  name: string;
  config: FrameworkBorderConfig;
  createdAt: number;
}

export function loadCustomBorderPresets(): SavedBorderPreset[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(BORDER_PRESETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveCustomBorderPresets(presets: SavedBorderPreset[]): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(BORDER_PRESETS_KEY, JSON.stringify(presets.slice(0, 50)));
  } catch {
    // Ignore storage quota errors
  }
}

export function unitValueToDocPx(value: number, unit: FrameworkBorderUnit, dpi: number): number {
  const safeVal = Number.isFinite(value) ? Math.max(0, value) : 0;
  return toPixels(safeVal, unit, Math.max(1, dpi));
}

export interface ResolvedBorderMetricsPx {
  top: number;
  bottom: number;
  left: number;
  right: number;
  radius: number;
  spacing: number;
}

export function resolveBorderMetricsPx(
  border: FrameworkBorderConfig,
  docWidth: number,
  docHeight: number,
  dpi: number
): ResolvedBorderMetricsPx {
  const maxSide = Math.max(1, Math.min(docWidth, docHeight) * 0.42);
  const clampSide = (v: number) => Math.max(0, Math.min(maxSide, unitValueToDocPx(v, border.unit, dpi)));
  return {
    top: clampSide(border.top),
    bottom: clampSide(border.bottom),
    left: clampSide(border.left),
    right: clampSide(border.right),
    radius: Math.max(0, Math.min(maxSide, unitValueToDocPx(border.radius, border.unit, dpi))),
    spacing: Math.max(0, Math.min(maxSide * 0.5, unitValueToDocPx(border.spacing, border.unit, dpi))),
  };
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (rad <= 0.1) {
    ctx.rect(x, y, w, h);
    return;
  }
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function fillIndependentFrame(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  top: number,
  right: number,
  bottom: number,
  left: number,
  fillStyle: string | CanvasGradient,
  radius = 0
): void {
  if (w <= 0 || h <= 0) return;
  const ix = x + left;
  const iy = y + top;
  const iw = Math.max(0, w - left - right);
  const ih = Math.max(0, h - top - bottom);
  ctx.save();
  ctx.fillStyle = fillStyle;
  ctx.beginPath();
  if (radius > 0.1) {
    traceRoundedRect(ctx, x, y, w, h, radius);
    const ir = Math.max(0, radius - Math.min(top, right, bottom, left));
    ctx.moveTo(ix + ir, iy);
    ctx.lineTo(ix, iy + ir);
    if (ir > 0.1) {
      ctx.lineTo(ix, iy + ih - ir);
      ctx.quadraticCurveTo(ix, iy + ih, ix + ir, iy + ih);
      ctx.lineTo(ix + iw - ir, iy + ih);
      ctx.quadraticCurveTo(ix + iw, iy + ih, ix + iw, iy + ih - ir);
      ctx.lineTo(ix + iw, iy + ir);
      ctx.quadraticCurveTo(ix + iw, iy, ix + iw - ir, iy);
      ctx.closePath();
    } else {
      ctx.rect(ix, iy, iw, ih);
    }
  } else {
    ctx.rect(x, y, w, h);
    if (iw > 0 && ih > 0) {
      ctx.rect(ix, iy, iw, ih);
    }
  }
  ctx.fill('evenodd');
  ctx.restore();
}

function drawCornerOrnament(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  color: string,
  secondary: string
): void {
  if (size < 1) return;
  ctx.save();
  ctx.strokeStyle = secondary;
  ctx.fillStyle = color;
  ctx.lineWidth = Math.max(0.5, size * 0.12);
  ctx.beginPath();
  ctx.arc(cx, cy, size * 0.36, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, size * 0.16, 0, Math.PI * 2);
  ctx.fillStyle = secondary;
  ctx.fill();
  ctx.restore();
}

function drawCustomShapeFrame(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  m: ResolvedBorderMetricsPx,
  border: FrameworkBorderConfig
): void {
  const avg = Math.max(1, (m.top + m.right + m.bottom + m.left) / 4);
  const c = Math.max(avg, m.radius);
  ctx.save();
  ctx.strokeStyle = border.color;
  ctx.lineWidth = avg;
  ctx.lineJoin = 'miter';

  const pad = avg * 0.5;
  const x0 = x + pad;
  const y0 = y + pad;
  const x1 = x + w - pad;
  const y1 = y + h - pad;
  const cut = Math.min(c, Math.min(x1 - x0, y1 - y0) * 0.25);

  ctx.beginPath();
  if (border.shapeStyle === 'notched') {
    ctx.moveTo(x0 + cut, y0);
    ctx.lineTo(x1 - cut, y0);
    ctx.lineTo(x1 - cut, y0 + cut);
    ctx.lineTo(x1, y0 + cut);
    ctx.lineTo(x1, y1 - cut);
    ctx.lineTo(x1 - cut, y1 - cut);
    ctx.lineTo(x1 - cut, y1);
    ctx.lineTo(x0 + cut, y1);
    ctx.lineTo(x0 + cut, y1 - cut);
    ctx.lineTo(x0, y1 - cut);
    ctx.lineTo(x0, y0 + cut);
    ctx.lineTo(x0 + cut, y0 + cut);
    ctx.closePath();
    ctx.stroke();
  } else if (border.shapeStyle === 'diamond') {
    traceRoundedRect(ctx, x0, y0, x1 - x0, y1 - y0, 0);
    ctx.stroke();
    const dSize = avg * 0.7;
    const pts = [
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1],
    ];
    ctx.fillStyle = border.secondaryColor;
    for (const [px, py] of pts) {
      ctx.beginPath();
      ctx.moveTo(px, py - dSize);
      ctx.lineTo(px + dSize, py);
      ctx.lineTo(px, py + dSize);
      ctx.lineTo(px - dSize, py);
      ctx.closePath();
      ctx.fill();
    }
  } else if (border.shapeStyle === 'scalloped') {
    ctx.moveTo(x0 + cut, y0);
    ctx.lineTo(x1 - cut, y0);
    ctx.quadraticCurveTo(x1 - cut * 0.35, y0 + cut * 0.35, x1, y0 + cut);
    ctx.lineTo(x1, y1 - cut);
    ctx.quadraticCurveTo(x1 - cut * 0.35, y1 - cut * 0.35, x1 - cut, y1);
    ctx.lineTo(x0 + cut, y1);
    ctx.quadraticCurveTo(x0 + cut * 0.35, y1 - cut * 0.35, x0, y1 - cut);
    ctx.lineTo(x0, y0 + cut);
    ctx.quadraticCurveTo(x0 + cut * 0.35, y0 + cut * 0.35, x0 + cut, y0);
    ctx.closePath();
    ctx.stroke();
  } else {
    // beveled
    ctx.moveTo(x0 + cut, y0);
    ctx.lineTo(x1 - cut, y0);
    ctx.lineTo(x1, y0 + cut);
    ctx.lineTo(x1, y1 - cut);
    ctx.lineTo(x1 - cut, y1);
    ctx.lineTo(x0 + cut, y1);
    ctx.lineTo(x0, y1 - cut);
    ctx.lineTo(x0, y0 + cut);
    ctx.closePath();
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * Renders any of the 13 non-destructive scalable Framework & Border styles directly in
 * logical document coordinates (zero extra raster buffer allocation!).
 */
export function renderFrameworkBorderOnContext(
  ctx: CanvasRenderingContext2D,
  docWidth: number,
  docHeight: number,
  dpi: number,
  border: FrameworkBorderConfig | undefined
): void {
  if (!border || !border.enabled) return;
  const m = resolveBorderMetricsPx(border, docWidth, docHeight, dpi);
  const avg = Math.max(0.5, (m.top + m.right + m.bottom + m.left) / 4);
  if (m.top <= 0 && m.right <= 0 && m.bottom <= 0 && m.left <= 0) return;

  // Apply alignment offset
  let inset = 0;
  if (border.alignment === 'outside') inset = 0;
  else if (border.alignment === 'center') inset = Math.max(0, m.spacing * 0.5);
  else inset = Math.max(0, m.spacing);

  const bx = inset;
  const by = inset;
  const bw = Math.max(1, docWidth - inset * 2);
  const bh = Math.max(1, docHeight - inset * 2);

  ctx.save();
  ctx.globalAlpha *= Math.max(0, Math.min(1, border.opacity / 100));

  switch (border.type) {
    case 'outer': {
      fillIndependentFrame(ctx, 0, 0, docWidth, docHeight, m.top, m.right, m.bottom, m.left, border.color, 0);
      break;
    }
    case 'inner': {
      const gap = Math.max(avg * 0.5, m.spacing);
      fillIndependentFrame(
        ctx,
        gap,
        gap,
        Math.max(1, docWidth - gap * 2),
        Math.max(1, docHeight - gap * 2),
        m.top,
        m.right,
        m.bottom,
        m.left,
        border.color,
        m.radius
      );
      break;
    }
    case 'double': {
      const outerScale = 0.55;
      const innerScale = 0.35;
      const gap = Math.max(avg * 0.45, m.spacing);
      fillIndependentFrame(
        ctx,
        bx,
        by,
        bw,
        bh,
        m.top * outerScale,
        m.right * outerScale,
        m.bottom * outerScale,
        m.left * outerScale,
        border.color,
        m.radius
      );
      const ix = bx + m.left * outerScale + gap;
      const iy = by + m.top * outerScale + gap;
      const iw = Math.max(1, bw - (m.left + m.right) * outerScale - gap * 2);
      const ih = Math.max(1, bh - (m.top + m.bottom) * outerScale - gap * 2);
      fillIndependentFrame(
        ctx,
        ix,
        iy,
        iw,
        ih,
        m.top * innerScale,
        m.right * innerScale,
        m.bottom * innerScale,
        m.left * innerScale,
        border.secondaryColor,
        Math.max(0, m.radius - gap)
      );
      break;
    }
    case 'triple': {
      const t1 = 0.4;
      const t2 = 0.25;
      const t3 = 0.2;
      const g = Math.max(avg * 0.35, m.spacing * 0.65);
      fillIndependentFrame(ctx, bx, by, bw, bh, m.top * t1, m.right * t1, m.bottom * t1, m.left * t1, border.color, m.radius);
      const x2 = bx + m.left * t1 + g;
      const y2 = by + m.top * t1 + g;
      const w2 = Math.max(1, bw - (m.left + m.right) * t1 - g * 2);
      const h2 = Math.max(1, bh - (m.top + m.bottom) * t1 - g * 2);
      fillIndependentFrame(ctx, x2, y2, w2, h2, m.top * t2, m.right * t2, m.bottom * t2, m.left * t2, border.secondaryColor, Math.max(0, m.radius - g));
      const x3 = x2 + m.left * t2 + g;
      const y3 = y2 + m.top * t2 + g;
      const w3 = Math.max(1, w2 - (m.left + m.right) * t2 - g * 2);
      const h3 = Math.max(1, h2 - (m.top + m.bottom) * t2 - g * 2);
      fillIndependentFrame(ctx, x3, y3, w3, h3, m.top * t3, m.right * t3, m.bottom * t3, m.left * t3, border.color, Math.max(0, m.radius - g * 2));
      break;
    }
    case 'rounded': {
      const r = Math.max(avg * 1.5, m.radius);
      fillIndependentFrame(ctx, bx, by, bw, bh, m.top, m.right, m.bottom, m.left, border.color, r);
      break;
    }
    case 'decorative': {
      fillIndependentFrame(ctx, bx, by, bw, bh, m.top * 0.7, m.right * 0.7, m.bottom * 0.7, m.left * 0.7, border.color, 0);
      const gap = Math.max(avg * 0.45, m.spacing * 0.6);
      const ox = bx + m.left * 0.7 + gap;
      const oy = by + m.top * 0.7 + gap;
      const ow = Math.max(1, bw - (m.left + m.right) * 0.7 - gap * 2);
      const oh = Math.max(1, bh - (m.top + m.bottom) * 0.7 - gap * 2);
      ctx.strokeStyle = border.secondaryColor;
      ctx.lineWidth = Math.max(1, avg * 0.18);
      ctx.strokeRect(ox, oy, ow, oh);
      const orn = Math.max(avg * 0.9, gap * 1.2);
      drawCornerOrnament(ctx, ox, oy, orn, border.color, border.secondaryColor);
      drawCornerOrnament(ctx, ox + ow, oy, orn, border.color, border.secondaryColor);
      drawCornerOrnament(ctx, ox, oy + oh, orn, border.color, border.secondaryColor);
      drawCornerOrnament(ctx, ox + ow, oy + oh, orn, border.color, border.secondaryColor);
      break;
    }
    case 'gradient': {
      const grad = ctx.createLinearGradient(0, 0, docWidth, docHeight);
      grad.addColorStop(0, border.color);
      grad.addColorStop(1, border.secondaryColor);
      fillIndependentFrame(ctx, bx, by, bw, bh, m.top, m.right, m.bottom, m.left, grad, m.radius);
      break;
    }
    case 'shadow': {
      ctx.save();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
      ctx.shadowBlur = Math.max(4, avg * 1.1);
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = avg * 0.25;
      fillIndependentFrame(ctx, bx, by, bw, bh, m.top, m.right, m.bottom, m.left, border.color, m.radius);
      ctx.restore();
      break;
    }
    case 'custom-shape': {
      drawCustomShapeFrame(ctx, bx, by, bw, bh, m, border);
      break;
    }
    case 'dashed': {
      const gap = Math.max(avg * 0.5, m.spacing);
      const dashLen = Math.max(avg * 2.4, 2);
      ctx.strokeStyle = border.color;
      ctx.lineWidth = avg;
      ctx.setLineDash([dashLen, Math.max(avg * 1.2, gap * 0.5)]);
      traceRoundedRect(ctx, bx + avg / 2, by + avg / 2, Math.max(1, bw - avg), Math.max(1, bh - avg), m.radius);
      ctx.stroke();
      ctx.setLineDash([]);
      break;
    }
    case 'dotted': {
      const gap = Math.max(avg * 1.35, m.spacing);
      ctx.strokeStyle = border.color;
      ctx.lineWidth = avg;
      ctx.lineCap = 'round';
      ctx.setLineDash([0.01, gap]);
      traceRoundedRect(ctx, bx + avg / 2, by + avg / 2, Math.max(1, bw - avg), Math.max(1, bh - avg), m.radius);
      ctx.stroke();
      ctx.setLineDash([]);
      break;
    }
    case 'multi-color': {
      const [cTop, cRight, cBottom, cLeft] = border.multiColors;
      // Top trapezoid
      ctx.fillStyle = cTop;
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(bx + bw, by);
      ctx.lineTo(bx + bw - m.right, by + m.top);
      ctx.lineTo(bx + m.left, by + m.top);
      ctx.closePath();
      ctx.fill();
      // Right trapezoid
      ctx.fillStyle = cRight;
      ctx.beginPath();
      ctx.moveTo(bx + bw, by);
      ctx.lineTo(bx + bw, by + bh);
      ctx.lineTo(bx + bw - m.right, by + bh - m.bottom);
      ctx.lineTo(bx + bw - m.right, by + m.top);
      ctx.closePath();
      ctx.fill();
      // Bottom trapezoid
      ctx.fillStyle = cBottom;
      ctx.beginPath();
      ctx.moveTo(bx + bw, by + bh);
      ctx.lineTo(bx, by + bh);
      ctx.lineTo(bx + m.left, by + bh - m.bottom);
      ctx.lineTo(bx + bw - m.right, by + bh - m.bottom);
      ctx.closePath();
      ctx.fill();
      // Left trapezoid
      ctx.fillStyle = cLeft;
      ctx.beginPath();
      ctx.moveTo(bx, by + bh);
      ctx.lineTo(bx, by);
      ctx.lineTo(bx + m.left, by + m.top);
      ctx.lineTo(bx + m.left, by + bh - m.bottom);
      ctx.closePath();
      ctx.fill();
      break;
    }
    case 'artistic': {
      const grad = ctx.createLinearGradient(0, 0, docWidth, docHeight);
      grad.addColorStop(0, border.color);
      grad.addColorStop(0.5, border.secondaryColor);
      grad.addColorStop(1, border.color);
      fillIndependentFrame(ctx, bx, by, bw, bh, m.top, m.right, m.bottom, m.left, grad, 0);
      // Inner gold/accent pinstripe
      const pinGap = Math.max(avg * 0.25, m.spacing * 0.35);
      const px = bx + m.left + pinGap;
      const py = by + m.top + pinGap;
      const pw = Math.max(1, bw - m.left - m.right - pinGap * 2);
      const ph = Math.max(1, bh - m.top - m.bottom - pinGap * 2);
      ctx.strokeStyle = border.secondaryColor;
      ctx.lineWidth = Math.max(1, avg * 0.14);
      ctx.strokeRect(px, py, pw, ph);
      // Miter corner diagonal highlights
      ctx.strokeStyle = 'rgba(255,255,255,0.45)';
      ctx.lineWidth = Math.max(0.75, avg * 0.08);
      ctx.beginPath();
      ctx.moveTo(bx, by); ctx.lineTo(bx + m.left, by + m.top);
      ctx.moveTo(bx + bw, by); ctx.lineTo(bx + bw - m.right, by + m.top);
      ctx.moveTo(bx, by + bh); ctx.lineTo(bx + m.left, by + bh - m.bottom);
      ctx.moveTo(bx + bw, by + bh); ctx.lineTo(bx + bw - m.right, by + bh - m.bottom);
      ctx.stroke();
      break;
    }
  }
  ctx.restore();
}

/**
 * Draws non-destructive Print Production guides (Bleed, Safe Margins, Crop Marks, Section Tile Grid).
 * Skipped during normal clean raster exports unless explicitly requested.
 */
export function renderPrintMarksOnContext(
  ctx: CanvasRenderingContext2D,
  docWidth: number,
  docHeight: number,
  dpi: number,
  print: PrintProductionConfig | undefined,
  pixelScale = 1
): void {
  if (!print) return;
  if (!print.showBleed && !print.showCropMarks && !print.showSafeMargin && !print.showTileGrid) return;

  const hairline = Math.max(1, 1 / Math.max(0.0001, pixelScale));
  ctx.save();

  if (print.showBleed) {
    const bleedPx = unitValueToDocPx(print.bleedValue, print.bleedUnit, dpi);
    if (bleedPx > 0) {
      ctx.strokeStyle = 'rgba(239, 68, 68, 0.85)';
      ctx.lineWidth = hairline;
      ctx.setLineDash([hairline * 8, hairline * 5]);
      ctx.strokeRect(bleedPx, bleedPx, Math.max(1, docWidth - bleedPx * 2), Math.max(1, docHeight - bleedPx * 2));
      ctx.setLineDash([]);
    }
  }

  if (print.showSafeMargin) {
    const safePx = unitValueToDocPx(print.safeMarginValue, print.safeMarginUnit, dpi);
    if (safePx > 0) {
      ctx.strokeStyle = 'rgba(16, 185, 129, 0.85)';
      ctx.lineWidth = hairline;
      ctx.setLineDash([hairline * 6, hairline * 4]);
      ctx.strokeRect(safePx, safePx, Math.max(1, docWidth - safePx * 2), Math.max(1, docHeight - safePx * 2));
      ctx.setLineDash([]);
    }
  }

  if (print.showCropMarks) {
    const inset = print.showBleed ? unitValueToDocPx(print.bleedValue, print.bleedUnit, dpi) : Math.min(docWidth, docHeight) * 0.015;
    const len = Math.max(inset * 0.8, hairline * 24);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.lineWidth = hairline * 1.25;
    ctx.beginPath();
    // Top-left
    ctx.moveTo(0, inset); ctx.lineTo(len, inset);
    ctx.moveTo(inset, 0); ctx.lineTo(inset, len);
    // Top-right
    ctx.moveTo(docWidth, inset); ctx.lineTo(docWidth - len, inset);
    ctx.moveTo(docWidth - inset, 0); ctx.lineTo(docWidth - inset, len);
    // Bottom-left
    ctx.moveTo(0, docHeight - inset); ctx.lineTo(len, docHeight - inset);
    ctx.moveTo(inset, docHeight); ctx.lineTo(inset, docHeight - len);
    // Bottom-right
    ctx.moveTo(docWidth, docHeight - inset); ctx.lineTo(docWidth - len, docHeight - inset);
    ctx.moveTo(docWidth - inset, docHeight); ctx.lineTo(docWidth - inset, docHeight - len);
    ctx.stroke();
  }

  if (print.showTileGrid && (print.tileSectionCols > 1 || print.tileSectionRows > 1)) {
    const cols = Math.max(1, Math.min(32, Math.round(print.tileSectionCols)));
    const rows = Math.max(1, Math.min(32, Math.round(print.tileSectionRows)));
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.72)';
    ctx.lineWidth = hairline;
    ctx.setLineDash([hairline * 10, hairline * 6]);
    for (let c = 1; c < cols; c++) {
      const gx = (docWidth * c) / cols;
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, docHeight);
      ctx.stroke();
    }
    for (let r = 1; r < rows; r++) {
      const gy = (docHeight * r) / rows;
      ctx.beginPath();
      ctx.moveTo(0, gy);
      ctx.lineTo(docWidth, gy);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  ctx.restore();
}
