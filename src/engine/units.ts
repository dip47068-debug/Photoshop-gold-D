export type DimensionUnit = 'px' | 'in' | 'cm' | 'mm' | 'ft' | 'm';

export const DIMENSION_UNITS: Array<{ id: DimensionUnit; label: string; short: string }> = [
  { id: 'px', label: 'Pixels', short: 'px' },
  { id: 'in', label: 'Inches', short: 'in' },
  { id: 'cm', label: 'Centimeters', short: 'cm' },
  { id: 'mm', label: 'Millimeters', short: 'mm' },
  { id: 'ft', label: 'Feet', short: 'ft' },
  { id: 'm', label: 'Meters', short: 'm' },
];

export const DEFAULT_MAX_PHYSICAL_FEET = 100;
export const MAX_PHYSICAL_FEET = 100;
export const MAX_CANVAS_AREA_SQ_FT = 10_000;
export const MAX_PROJECT_CAPACITY_GB = 100;
export const MAX_PROJECT_CAPACITY_BYTES = 100 * 1024 * 1024 * 1024;
export const MIN_SUPPORTED_DPI = 1;
export const MAX_SUPPORTED_DPI = 600;
export const SELECTABLE_DPI_PRESETS = [72, 100, 150, 200, 300, 600] as const;
export const MAX_CANVAS_DIMENSION_PX = 720_000; // Virtual ceiling aligned to 100 ft @ 600 DPI
export const MAX_SUPPORTED_VIRTUAL_DIMENSION_PX = 720_000;
export const MAX_VIRTUAL_CANVAS_DIMENSION_PX = 10_000_000; // 10M logical px ceiling for Virtual Canvas coordinate space
export const MAX_RASTER_BUFFER_PX = 4096;
export const VIRTUAL_BG_PIXEL_THRESHOLD = 4_000_000; // Use procedural virtual fill backgrounds above ~2000x2000 (Memory-Efficient Tiled Processing)
export const MIN_CANVAS_DIMENSION_PX = 16;

export function clampDpi(dpi: number, fallback = 72): number {
  const raw = Number.isFinite(dpi) && dpi > 0 ? Math.round(dpi * 100) / 100 : fallback;
  return Math.max(MIN_SUPPORTED_DPI, Math.min(MAX_SUPPORTED_DPI, raw));
}

export interface WorkingRasterDimensions {
  width: number;
  height: number;
  logicalWidth: number;
  logicalHeight: number;
  isProxy: boolean;
  scale: number;
}

/**
 * Returns safe working raster buffer dimensions for pixel layers & masks.
 * Normal documents keep exact 1:1 dimensions; large-format documents (>4096 px or >16 MP)
 * allocate an aspect-locked proxy buffer while preserving full logical document coordinates.
 */
export function computeWorkingRasterDimensions(
  docW: number,
  docH: number,
  maxProxyDim = 2048
): WorkingRasterDimensions {
  const logicalWidth = Math.max(1, Math.round(docW));
  const logicalHeight = Math.max(1, Math.round(docH));
  if (
    Math.max(logicalWidth, logicalHeight) <= MAX_RASTER_BUFFER_PX &&
    logicalWidth * logicalHeight <= 16_000_000
  ) {
    return {
      width: logicalWidth,
      height: logicalHeight,
      logicalWidth,
      logicalHeight,
      isProxy: false,
      scale: 1,
    };
  }
  const safeMax = Math.max(256, Math.min(MAX_RASTER_BUFFER_PX, Math.round(maxProxyDim)));
  const ratio = safeMax / Math.max(logicalWidth, logicalHeight);
  const width = Math.max(64, Math.min(safeMax, Math.round(logicalWidth * ratio)));
  const height = Math.max(64, Math.min(safeMax, Math.round(logicalHeight * ratio)));
  return {
    width,
    height,
    logicalWidth,
    logicalHeight,
    isProxy: true,
    scale: width / logicalWidth,
  };
}

export function toPixels(value: number, unit: DimensionUnit, dpi: number): number {
  const safeVal = Number.isFinite(value) ? Math.max(0, value) : 0;
  const safeDpi = Math.max(0.1, Number.isFinite(dpi) ? dpi : 72);
  switch (unit) {
    case 'px':
      return safeVal;
    case 'in':
      return safeVal * safeDpi;
    case 'cm':
      return (safeVal / 2.54) * safeDpi;
    case 'mm':
      return (safeVal / 25.4) * safeDpi;
    case 'ft':
      return safeVal * 12 * safeDpi;
    case 'm':
      return (safeVal * 100 / 2.54) * safeDpi;
  }
}

export function fromPixels(px: number, unit: DimensionUnit, dpi: number): number {
  const safePx = Number.isFinite(px) ? Math.max(0, px) : 0;
  const safeDpi = Math.max(0.1, Number.isFinite(dpi) ? dpi : 72);
  switch (unit) {
    case 'px':
      return Math.round(safePx);
    case 'in':
      return Number((safePx / safeDpi).toFixed(3));
    case 'cm':
      return Number(((safePx / safeDpi) * 2.54).toFixed(2));
    case 'mm':
      return Number(((safePx / safeDpi) * 25.4).toFixed(1));
    case 'ft':
      return Number((safePx / safeDpi / 12).toFixed(3));
    case 'm':
      return Number((((safePx / safeDpi) * 2.54) / 100).toFixed(3));
  }
}

export function convertUnitValue(
  value: number,
  fromUnit: DimensionUnit,
  toUnit: DimensionUnit,
  dpi: number
): number {
  if (fromUnit === toUnit) return value;
  const px = toPixels(value, fromUnit, dpi);
  return fromPixels(px, toUnit, dpi);
}

export function clampCanvasPixels(px: number, maxDim = MAX_CANVAS_DIMENSION_PX): number {
  return Math.max(MIN_CANVAS_DIMENSION_PX, Math.min(maxDim, Math.round(px)));
}

export function calculatePixelsFromPhysical(
  widthVal: number,
  heightVal: number,
  unit: DimensionUnit,
  dpi: number
): { widthPx: number; heightPx: number } {
  return {
    widthPx: Math.max(MIN_CANVAS_DIMENSION_PX, Math.round(toPixels(widthVal, unit, dpi))),
    heightPx: Math.max(MIN_CANVAS_DIMENSION_PX, Math.round(toPixels(heightVal, unit, dpi))),
  };
}

export interface PhysicalDimensionsBreakdown {
  widthIn: number;
  heightIn: number;
  widthFt: number;
  heightFt: number;
  widthMm: number;
  heightMm: number;
  widthCm: number;
  heightCm: number;
  widthM: number;
  heightM: number;
}

export function calculatePhysicalFromPixels(
  widthPx: number,
  heightPx: number,
  dpi: number
): PhysicalDimensionsBreakdown {
  const safeDpi = Math.max(0.1, Number.isFinite(dpi) ? dpi : 72);
  const wIn = widthPx / safeDpi;
  const hIn = heightPx / safeDpi;
  const wCm = wIn * 2.54;
  const hCm = hIn * 2.54;
  return {
    widthIn: Number(wIn.toFixed(2)),
    heightIn: Number(hIn.toFixed(2)),
    widthFt: Number((wIn / 12).toFixed(2)),
    heightFt: Number((hIn / 12).toFixed(2)),
    widthMm: Number((wCm * 10).toFixed(1)),
    heightMm: Number((hCm * 10).toFixed(1)),
    widthCm: Number(wCm.toFixed(2)),
    heightCm: Number(hCm.toFixed(2)),
    widthM: Number((wCm / 100).toFixed(3)),
    heightM: Number((hCm / 100).toFixed(3)),
  };
}

export function formatPhysicalDimensions(
  widthPx: number,
  heightPx: number,
  dpi: number,
  preferredUnit?: DimensionUnit
): string {
  const safeDpi = Math.max(0.1, Number.isFinite(dpi) ? dpi : 72);
  const wIn = widthPx / safeDpi;
  const hIn = heightPx / safeDpi;
  const wFt = wIn / 12;
  const hFt = hIn / 12;
  const wM = (wIn * 2.54) / 100;
  const hM = (hIn * 2.54) / 100;

  if (preferredUnit === 'm') {
    return `${Number(wM.toFixed(2)).toLocaleString()} × ${Number(hM.toFixed(2)).toLocaleString()} m (${Number(wFt.toFixed(1)).toLocaleString()} × ${Number(hFt.toFixed(1)).toLocaleString()} ft)`;
  }
  if (preferredUnit === 'mm') {
    return `${Number((wIn * 25.4).toFixed(0)).toLocaleString()} × ${Number((hIn * 25.4).toFixed(0)).toLocaleString()} mm`;
  }
  if (preferredUnit === 'cm') {
    return `${Number((wIn * 2.54).toFixed(1)).toLocaleString()} × ${Number((hIn * 2.54).toFixed(1)).toLocaleString()} cm`;
  }
  if (Math.max(wFt, hFt) >= 3) {
    return `${Number(wFt.toFixed(1)).toLocaleString()} × ${Number(hFt.toFixed(1)).toLocaleString()} ft (${Number(wIn.toFixed(1)).toLocaleString()} × ${Number(hIn.toFixed(1)).toLocaleString()} in)`;
  }
  return `${Number(wIn.toFixed(1)).toLocaleString()} × ${Number(hIn.toFixed(1)).toLocaleString()} in`;
}

export function formatZoomPct(zoom: number): string {
  const pct = zoom * 100;
  if (pct < 0.01) return `${pct.toFixed(4)}%`;
  if (pct < 0.1) return `${pct.toFixed(3)}%`;
  if (pct < 1) return `${pct.toFixed(2)}%`;
  if (pct < 10) return `${pct.toFixed(1)}%`;
  return `${Math.round(pct)}%`;
}
