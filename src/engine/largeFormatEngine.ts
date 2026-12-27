import type { ColorMode, ResolutionScaleMode } from './types';
import {
  DimensionUnit,
  DEFAULT_MAX_PHYSICAL_FEET,
  MAX_CANVAS_DIMENSION_PX,
  MAX_SUPPORTED_DPI,
  MAX_VIRTUAL_CANVAS_DIMENSION_PX,
  calculatePhysicalFromPixels,
  clampDpi,
  toPixels,
} from './units';
import { tileDiskCache } from './tileDiskCache';

export const MIN_ZOOM = 0.005; // Standard minimum zoom (0.5%) for <= 180k px documents
export const ABSOLUTE_MIN_ZOOM = 0.00001; // 0.001% — lets 3,600,000+ px virtual documents fit on screen cleanly
export const MAX_ZOOM = 32; // 3200%
export const MAX_SAFE_BACKING_CANVAS_DIM = 4096;
export const BROWSER_SINGLE_CANVAS_MAX_DIM = 16_384;
export const BROWSER_SINGLE_CANVAS_MAX_PIXELS = 64_000_000; // ~256 MB uncompressed RGBA

export function computeDynamicMinZoom(docW: number, docH: number): number {
  const maxDim = Math.max(1, docW, docH);
  if (maxDim <= 60_000) return MIN_ZOOM;
  return Math.min(MIN_ZOOM, Math.max(ABSOLUTE_MIN_ZOOM, 320 / maxDim));
}

export interface BrowserCanvasLimits {
  maxDim: number;
  maxPixels: number;
  source: 'probe' | 'default';
}

let cachedCanvasLimits: BrowserCanvasLimits | null = null;

/**
 * Safely probes the host browser's 2D HTMLCanvasElement dimension limits once and caches the result.
 * Falls back cleanly to conservative defaults in headless/Node environments.
 */
export function detectBrowserCanvasLimits(): BrowserCanvasLimits {
  if (cachedCanvasLimits) return cachedCanvasLimits;
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    cachedCanvasLimits = {
      maxDim: BROWSER_SINGLE_CANVAS_MAX_DIM,
      maxPixels: BROWSER_SINGLE_CANVAS_MAX_PIXELS,
      source: 'default',
    };
    return cachedCanvasLimits;
  }

  let maxDim = BROWSER_SINGLE_CANVAS_MAX_DIM;
  const candidates = [32_767, 16_384, 8_192, 4_096];
  for (const dim of candidates) {
    const probe = document.createElement('canvas');
    try {
      probe.width = dim;
      probe.height = 1;
      const ctx = probe.getContext('2d');
      if (ctx && probe.width === dim && probe.height === 1) {
        // Clamp to 16,384 px as the single-canvas ceiling for safe cross-browser RAM use
        maxDim = Math.min(BROWSER_SINGLE_CANVAS_MAX_DIM, dim);
        break;
      }
    } catch {
      // Ignore unsupported dimensions and keep probing smaller values
    } finally {
      probe.width = 0;
      probe.height = 0;
    }
  }

  cachedCanvasLimits = {
    maxDim,
    maxPixels: BROWSER_SINGLE_CANVAS_MAX_PIXELS,
    source: 'probe',
  };
  return cachedCanvasLimits;
}

export type RamTierId = '2gb' | '4gb' | '6gb' | '8gb' | '12gb' | '16gb';
export type TileSizeOption = 'auto' | 256 | 512 | 1024 | 2048;

export interface RamTierConfig {
  id: RamTierId;
  label: string;
  shortLabel: string;
  maxMemoryMb: number;
  historyRamBudgetMb: number;
  maxHistoryStates: number;
  maxCachedLayers: number;
  maxCacheBytesMb: number;
  tileCacheBudgetMb: number;
  maxDecodeDim: number;
  maxPreviewDim: number;
  previewMaxPixels: number;
  tileSize: 256 | 512 | 1024 | 2048;
  lightweightEffectsPreview: boolean;
  autosaveIntervalMs: number;
}

export const RAM_TIER_CONFIGS: Record<RamTierId, RamTierConfig> = {
  '2gb': {
    id: '2gb',
    label: 'Ultra Low Memory (2 GB RAM)',
    shortLabel: '2 GB Ultra Low',
    maxMemoryMb: 384,
    historyRamBudgetMb: 64,
    maxHistoryStates: 12,
    maxCachedLayers: 16,
    maxCacheBytesMb: 48,
    tileCacheBudgetMb: 48,
    maxDecodeDim: 1536,
    maxPreviewDim: 1280,
    previewMaxPixels: 1_200_000,
    tileSize: 256,
    lightweightEffectsPreview: true,
    autosaveIntervalMs: 35_000,
  },
  '4gb': {
    id: '4gb',
    label: 'Low Memory (4 GB RAM)',
    shortLabel: '4 GB Low',
    maxMemoryMb: 640,
    historyRamBudgetMb: 128,
    maxHistoryStates: 18,
    maxCachedLayers: 24,
    maxCacheBytesMb: 96,
    tileCacheBudgetMb: 96,
    maxDecodeDim: 2048,
    maxPreviewDim: 1920,
    previewMaxPixels: 2_100_000,
    tileSize: 256,
    lightweightEffectsPreview: true,
    autosaveIntervalMs: 30_000,
  },
  '6gb': {
    id: '6gb',
    label: 'Standard (6 GB RAM)',
    shortLabel: '6 GB Standard',
    maxMemoryMb: 960,
    historyRamBudgetMb: 192,
    maxHistoryStates: 24,
    maxCachedLayers: 36,
    maxCacheBytesMb: 144,
    tileCacheBudgetMb: 160,
    maxDecodeDim: 2560,
    maxPreviewDim: 2560,
    previewMaxPixels: 4_200_000,
    tileSize: 512,
    lightweightEffectsPreview: false,
    autosaveIntervalMs: 25_000,
  },
  '8gb': {
    id: '8gb',
    label: 'Advanced (8 GB RAM)',
    shortLabel: '8 GB Advanced',
    maxMemoryMb: 1280,
    historyRamBudgetMb: 320,
    maxHistoryStates: 32,
    maxCachedLayers: 48,
    maxCacheBytesMb: 192,
    tileCacheBudgetMb: 256,
    maxDecodeDim: 3200,
    maxPreviewDim: 3072,
    previewMaxPixels: 6_500_000,
    tileSize: 512,
    lightweightEffectsPreview: false,
    autosaveIntervalMs: 25_000,
  },
  '12gb': {
    id: '12gb',
    label: 'Professional (12 GB RAM)',
    shortLabel: '12 GB Pro',
    maxMemoryMb: 2048,
    historyRamBudgetMb: 512,
    maxHistoryStates: 40,
    maxCachedLayers: 72,
    maxCacheBytesMb: 288,
    tileCacheBudgetMb: 384,
    maxDecodeDim: 3840,
    maxPreviewDim: 3584,
    previewMaxPixels: 10_000_000,
    tileSize: 512,
    lightweightEffectsPreview: false,
    autosaveIntervalMs: 20_000,
  },
  '16gb': {
    id: '16gb',
    label: 'High Performance (16 GB+ RAM)',
    shortLabel: '16 GB+ High',
    maxMemoryMb: 3072,
    historyRamBudgetMb: 768,
    maxHistoryStates: 60,
    maxCachedLayers: 96,
    maxCacheBytesMb: 384,
    tileCacheBudgetMb: 512,
    maxDecodeDim: 4096,
    maxPreviewDim: 4096,
    previewMaxPixels: 16_000_000,
    tileSize: 1024,
    lightweightEffectsPreview: false,
    autosaveIntervalMs: 20_000,
  },
};

export function classifyRamTier(deviceMemoryGb: number | null, jsHeapLimitMb: number | null): RamTierId {
  if (deviceMemoryGb !== null && Number.isFinite(deviceMemoryGb)) {
    if (deviceMemoryGb <= 2.5) return '2gb';
    if (deviceMemoryGb <= 4.5) return '4gb';
    if (deviceMemoryGb <= 6.5) return '6gb';
    if (deviceMemoryGb <= 9) return '8gb';
    if (deviceMemoryGb <= 13) return '12gb';
    return '16gb';
  }
  if (jsHeapLimitMb !== null && Number.isFinite(jsHeapLimitMb)) {
    if (jsHeapLimitMb <= 768) return '2gb';
    if (jsHeapLimitMb <= 1400) return '4gb';
    if (jsHeapLimitMb <= 2100) return '6gb';
    if (jsHeapLimitMb <= 3000) return '8gb';
    if (jsHeapLimitMb <= 3900) return '12gb';
    return '16gb';
  }
  return '8gb';
}

export function selectOptimalTileSize(
  ramTier: RamTierId,
  preference: TileSizeOption = 'auto',
  docWidth = 1920,
  docHeight = 1080
): 256 | 512 | 1024 | 2048 {
  if (preference === 256 || preference === 512 || preference === 1024 || preference === 2048) {
    return preference;
  }
  const tierDefault = RAM_TIER_CONFIGS[ramTier].tileSize;
  const maxDim = Math.max(docWidth, docHeight);
  if (ramTier === '2gb' || ramTier === '4gb') return 256;
  if (ramTier === '16gb' && maxDim > 250_000) return 2048;
  if (ramTier === '16gb' && maxDim >= 8000) return 1024;
  return tierDefault;
}

export interface LargeFormatPreset {
  id: string;
  label: string;
  category: 'Print' | 'Banner' | 'Hoarding' | 'Backdrop';
  width: number;
  height: number;
  unit: DimensionUnit;
  dpi: number;
  colorMode: ColorMode;
  description: string;
}

export const LARGE_FORMAT_PRESETS: LargeFormatPreset[] = [
  { id: 'lf-24x36in', label: 'Poster 24×36 in', category: 'Print', width: 24, height: 36, unit: 'in', dpi: 72, colorMode: 'CMYK', description: '2 × 3 ft Print Poster' },
  { id: 'lf-120x120in', label: 'Square 120×120 in', category: 'Banner', width: 120, height: 120, unit: 'in', dpi: 72, colorMode: 'CMYK', description: '10 × 10 ft Exhibition Display' },
  { id: 'lf-240x240in', label: 'Giant 240×240 in', category: 'Backdrop', width: 240, height: 240, unit: 'in', dpi: 72, colorMode: 'CMYK', description: '20 × 20 ft Stage Square' },
  { id: 'lf-28x20ft', label: 'Flex Banner 28×20 ft', category: 'Banner', width: 28, height: 20, unit: 'ft', dpi: 36, colorMode: 'CMYK', description: 'Commercial Shop / Flex' },
  { id: 'lf-30x20ft', label: 'Hoarding 30×20 ft', category: 'Hoarding', width: 30, height: 20, unit: 'ft', dpi: 36, colorMode: 'CMYK', description: 'Standard Outdoor Hoarding' },
  { id: 'lf-40x20ft', label: 'Billboard 40×20 ft', category: 'Hoarding', width: 40, height: 20, unit: 'ft', dpi: 36, colorMode: 'CMYK', description: 'Roadside Billboard' },
  { id: 'lf-50x20ft', label: 'Stage 50×20 ft', category: 'Backdrop', width: 50, height: 20, unit: 'ft', dpi: 36, colorMode: 'CMYK', description: 'Event / Stage Backdrop' },
  { id: 'lf-50x50ft', label: 'Wrap 50×50 ft', category: 'Hoarding', width: 50, height: 50, unit: 'ft', dpi: 24, colorMode: 'CMYK', description: 'Building Wrap Graphic' },
  { id: 'lf-75x20ft', label: 'Highway 75×20 ft', category: 'Hoarding', width: 75, height: 20, unit: 'ft', dpi: 24, colorMode: 'CMYK', description: 'Wide Highway Hoarding' },
  { id: 'lf-100x20ft', label: 'Mega Flex 100×20 ft', category: 'Banner', width: 100, height: 20, unit: 'ft', dpi: 24, colorMode: 'CMYK', description: '100-ft Mega Flex Banner' },
  { id: 'lf-100x20ft-72', label: 'Mega 100×20 ft (72 DPI)', category: 'Banner', width: 100, height: 20, unit: 'ft', dpi: 72, colorMode: 'CMYK', description: '86,400 × 17,280 Virtual Canvas' },
  { id: 'lf-100x30ft', label: 'Mega Hoarding 100×30 ft', category: 'Hoarding', width: 100, height: 30, unit: 'ft', dpi: 24, colorMode: 'CMYK', description: '100-ft Promotional Hoarding' },
  { id: 'lf-100x50ft', label: 'Giant Backdrop 100×50 ft', category: 'Backdrop', width: 100, height: 50, unit: 'ft', dpi: 18, colorMode: 'CMYK', description: '100-ft Arena Backdrop' },
];

export type WorkflowMode = 'standard' | 'virtual-tiled' | 'strip-export';
export type { ResolutionScaleMode };

export interface LargeFormatValidationOptions {
  maxPhysicalFeet?: number;
  maxVirtualPx?: number;
  enableVirtualCanvas?: boolean;
  enableTiledRendering?: boolean;
  clampToVirtualLimit?: boolean;
}

export interface LargeFormatValidation {
  widthFt: number;
  heightFt: number;
  widthIn: number;
  heightIn: number;
  widthMm: number;
  heightMm: number;
  widthM: number;
  heightM: number;
  dpi: number;
  maxPhysicalFeet: number;
  maxVirtualPx: number;
  rawPixelWidth: number;
  rawPixelHeight: number;
  finalPixelWidth: number;
  finalPixelHeight: number;
  megapixels: number;
  requestedMegapixels: number;
  virtualBgBytes: number;
  naiveFullLayerBytes: number;
  previewScale: number;
  previewWidth: number;
  previewHeight: number;
  previewBytes: number;
  estJpegExportBytes: number;
  estPngExportBytes: number;
  estTiffExportBytes: number;
  estActiveTileCacheBytes: number;
  isVirtualCanvas: boolean;
  isTiledRenderingActive: boolean;
  isClampedToMaxPx: boolean;
  exceedsMaxFeet: boolean;
  exceedsVirtualLimit: boolean;
  exceedsBrowserCanvasLimit: boolean;
  singleCanvasExportSupported: boolean;
  workflow: WorkflowMode;
  warnings: string[];
  recommendedDpi: number | null;
  recommendedDpiForMaxPhysical: number;
  dpiForVirtualPixelLimit: number;
  targetPhysicalAt18DpiPx: { width: number; height: number };
  aspectRatio: number;
}

export function validateLargeFormatDocument(
  widthVal: number,
  heightVal: number,
  unit: DimensionUnit,
  dpi: number,
  colorMode: ColorMode = 'RGB',
  maxPreviewDim = 3072,
  previewMaxPixels = 6_500_000,
  warningThresholdMp = 24,
  options?: LargeFormatValidationOptions
): LargeFormatValidation {
  const safeDpi = clampDpi(dpi, 72);
  const maxPhysicalFeet = Math.max(1, options?.maxPhysicalFeet ?? DEFAULT_MAX_PHYSICAL_FEET);
  const maxVirtualPx = Math.max(BROWSER_SINGLE_CANVAS_MAX_DIM, options?.maxVirtualPx ?? MAX_CANVAS_DIMENSION_PX);
  const virtualCanvasEnabled = options?.enableVirtualCanvas !== false;
  const tiledRenderingEnabled = options?.enableTiledRendering !== false;
  const clampToVirtualLimit = options?.clampToVirtualLimit === true || !virtualCanvasEnabled;

  const rawW = Math.max(16, Math.round(toPixels(widthVal, unit, safeDpi)));
  const rawH = Math.max(16, Math.round(toPixels(heightVal, unit, safeDpi)));

  // Preserve requested dimensions & aspect ratio when Virtual Canvas is enabled.
  // Never silently downscale/clamp user dimensions unless clamping is explicitly requested or virtual canvas is disabled.
  const maxAllowedDim = clampToVirtualLimit ? maxVirtualPx : MAX_VIRTUAL_CANVAS_DIMENSION_PX;
  let finalW = rawW;
  let finalH = rawH;
  if (Math.max(rawW, rawH) > maxAllowedDim) {
    const ratio = maxAllowedDim / Math.max(rawW, rawH);
    finalW = Math.max(16, Math.round(rawW * ratio));
    finalH = Math.max(16, Math.round(rawH * ratio));
  }

  const phys = calculatePhysicalFromPixels(finalW, finalH, safeDpi);
  const rawPhys = calculatePhysicalFromPixels(rawW, rawH, safeDpi);
  const requestedPixels = rawW * rawH;
  const pixels = finalW * finalH;
  const requestedMegapixels = Number((requestedPixels / 1_000_000).toFixed(1));
  const megapixels = Number((pixels / 1_000_000).toFixed(1));
  const channels = colorMode === 'Grayscale' ? 2 : 4;
  const naiveFullLayerBytes = pixels * channels;
  const isVirtualCanvas = pixels > 4_000_000 || Math.max(finalW, finalH) > 4096;
  const virtualBgBytes = isVirtualCanvas ? 0 : naiveFullLayerBytes;

  const scaleByPixels = pixels <= previewMaxPixels ? 1 : Math.sqrt(previewMaxPixels / Math.max(1, pixels));
  const scaleByDim = Math.max(finalW, finalH) <= maxPreviewDim ? 1 : maxPreviewDim / Math.max(finalW, finalH);
  const rawPreviewScale = Math.min(1, Math.min(scaleByPixels, scaleByDim));
  const previewScale = Math.max(ABSOLUTE_MIN_ZOOM, Math.min(1, Math.floor(rawPreviewScale * 100000) / 100000));
  const previewWidth = Math.max(1, Math.round(finalW * previewScale));
  const previewHeight = Math.max(1, Math.round(finalH * previewScale));
  const previewBytes = previewWidth * previewHeight * 4;

  const estTiffExportBytes = pixels * 4;
  const estPngExportBytes = Math.round(pixels * 1.15);
  const estJpegExportBytes = Math.round(pixels * 0.28);
  const estActiveTileCacheBytes = isVirtualCanvas
    ? previewBytes + 16 * 1024 * 1024 // ~preview + visible viewport tiles (~16-48 MB active working set)
    : naiveFullLayerBytes;

  const isClampedToMaxPx = finalW !== rawW || finalH !== rawH;
  const exceedsVirtualLimit = rawW > maxVirtualPx || rawH > maxVirtualPx;
  const exceedsMaxFeet = rawPhys.widthFt > maxPhysicalFeet || rawPhys.heightFt > maxPhysicalFeet;
  const singleCanvasExportSupported =
    finalW <= BROWSER_SINGLE_CANVAS_MAX_DIM &&
    finalH <= BROWSER_SINGLE_CANVAS_MAX_DIM &&
    pixels <= BROWSER_SINGLE_CANVAS_MAX_PIXELS;
  const exceedsBrowserCanvasLimit = !singleCanvasExportSupported;
  const isTiledRenderingActive = virtualCanvasEnabled && tiledRenderingEnabled && (exceedsBrowserCanvasLimit || isVirtualCanvas);

  const maxRawInches = Math.max(1e-3, rawPhys.widthIn, rawPhys.heightIn);
  const maxRawPx = Math.max(1, rawW, rawH);
  const dpiForVirtualPixelLimit = Number((maxVirtualPx / maxRawInches).toFixed(2));
  const targetMaxInches = maxPhysicalFeet * 12;
  const recommendedDpiForMaxPhysical = Math.max(1, Math.round(maxRawPx / targetMaxInches));
  const aspectRatio = rawW / Math.max(1, rawH);
  const physical18MaxPx = Math.round(targetMaxInches * 18);
  const targetPhysicalAt18DpiPx =
    aspectRatio >= 1
      ? { width: physical18MaxPx, height: Math.max(16, Math.round(physical18MaxPx / aspectRatio)) }
      : { width: Math.max(16, Math.round(physical18MaxPx * aspectRatio)), height: physical18MaxPx };

  // Compute an honest, non-contradictory recommended DPI:
  // 1. If physical size exceeds maxPhysicalFeet and user kept 72 DPI pixel counts high (e.g. 3.6M px),
  //    tell them the exact DPI that maps those pixels into `maxPhysicalFeet` OR the 18 DPI target pixel size (`100 ft @ 18 DPI = 21,600 px`).
  // 2. If physical size is within maxPhysicalFeet but pixel count > maxVirtualPx, compute exact integer DPI <= maxVirtualPx.
  let recommendedDpi: number | null = null;
  if (exceedsVirtualLimit) {
    if (dpiForVirtualPixelLimit >= 1 && !exceedsMaxFeet) {
      recommendedDpi = Math.min(MAX_SUPPORTED_DPI, Math.floor(dpiForVirtualPixelLimit));
    } else if (exceedsMaxFeet) {
      // Keeping physical inches within virtual limit would require < 18 DPI; instead recommend fitting within maxPhysicalFeet or capped at 300 DPI max
      recommendedDpi = dpiForVirtualPixelLimit >= 18
        ? Math.min(MAX_SUPPORTED_DPI, Math.floor(dpiForVirtualPixelLimit))
        : Math.min(MAX_SUPPORTED_DPI, recommendedDpiForMaxPhysical);
    }
  } else if (exceedsMaxFeet) {
    recommendedDpi = Math.min(MAX_SUPPORTED_DPI, recommendedDpiForMaxPhysical);
  }

  const warnings: string[] = [];

  if (exceedsMaxFeet) {
    const maxAt300Px = Math.round(targetMaxInches * MAX_SUPPORTED_DPI);
    const dpiNote =
      recommendedDpiForMaxPhysical > MAX_SUPPORTED_DPI
        ? `keeping ${rawW.toLocaleString()} px inside ${maxPhysicalFeet} ft would require ${recommendedDpiForMaxPhysical.toLocaleString()} DPI; maximum supported print density is ${MAX_SUPPORTED_DPI} DPI (${maxAt300Px.toLocaleString()} px @ ${maxPhysicalFeet} ft)`
        : `keeping ${rawW.toLocaleString()} px inside ${maxPhysicalFeet} ft requires ${recommendedDpiForMaxPhysical.toLocaleString()} DPI`;
    warnings.push(
      `Physical size (${rawPhys.widthFt.toLocaleString()} × ${rawPhys.heightFt.toLocaleString()} ft at ${safeDpi} DPI) exceeds the configured ${maxPhysicalFeet} ft target limit. (${maxPhysicalFeet} ft @ 18 DPI = ${physical18MaxPx.toLocaleString()} px; ${dpiNote}).`
    );
  }
  if (exceedsVirtualLimit) {
    warnings.push(
      virtualCanvasEnabled
        ? `Logical dimensions (${rawW.toLocaleString()} × ${rawH.toLocaleString()} px) exceed the ${maxVirtualPx.toLocaleString()} px single-budget threshold. Virtual Canvas & Tiled Pyramid will preserve exact requested coordinates (${requestedMegapixels.toLocaleString()} MP) with Original-Resolution Export — No Silent Downscaling.`
        : `Requested ${rawW.toLocaleString()} × ${rawH.toLocaleString()} px exceeds virtual limit (${maxVirtualPx.toLocaleString()} px). Enable Virtual Canvas to preserve full dimensions.`
    );
  }
  if (megapixels >= warningThresholdMp) {
    warnings.push(
      `Large-format document (${megapixels.toLocaleString()} MP). Virtual Canvas & Procedural Background Fill (Memory-Efficient Tiled Processing) keep editing responsive (~${Math.round(estActiveTileCacheBytes / (1024 * 1024))} MB active viewport footprint).`
    );
  }
  if (!singleCanvasExportSupported) {
    warnings.push(
      `Exceeds single browser canvas limit (${BROWSER_SINGLE_CANVAS_MAX_DIM.toLocaleString()} px / 64 MP). Export automatically uses Streaming Strip-Based Encoding for full-resolution single-file PNG, JPEG (up to 65,535 px), TIFF, 64-bit BigTIFF, SVG, PDF, PSB, or .psdl/.psd_d Master with Original-Resolution Export — No Silent Downscaling.`
    );
  }

  let workflow: WorkflowMode = 'standard';
  if (!singleCanvasExportSupported) workflow = 'strip-export';
  else if (isVirtualCanvas) workflow = 'virtual-tiled';

  return {
    widthFt: phys.widthFt,
    heightFt: phys.heightFt,
    widthIn: phys.widthIn,
    heightIn: phys.heightIn,
    widthMm: phys.widthMm,
    heightMm: phys.heightMm,
    widthM: phys.widthM,
    heightM: phys.heightM,
    dpi: safeDpi,
    maxPhysicalFeet,
    maxVirtualPx,
    rawPixelWidth: rawW,
    rawPixelHeight: rawH,
    finalPixelWidth: finalW,
    finalPixelHeight: finalH,
    megapixels,
    requestedMegapixels,
    virtualBgBytes,
    naiveFullLayerBytes,
    previewScale,
    previewWidth,
    previewHeight,
    previewBytes,
    estJpegExportBytes,
    estPngExportBytes,
    estTiffExportBytes,
    estActiveTileCacheBytes,
    isVirtualCanvas,
    isTiledRenderingActive,
    isClampedToMaxPx,
    exceedsMaxFeet,
    exceedsVirtualLimit,
    exceedsBrowserCanvasLimit,
    singleCanvasExportSupported,
    workflow,
    warnings,
    recommendedDpi,
    recommendedDpiForMaxPhysical,
    dpiForVirtualPixelLimit,
    targetPhysicalAt18DpiPx,
    aspectRatio,
  };
}

export interface ScaleModeResolutionResult {
  mode: ResolutionScaleMode;
  widthPx: number;
  heightPx: number;
  widthIn: number;
  heightIn: number;
  widthFt: number;
  heightFt: number;
  dpi: number;
  summary: string;
}

/**
 * Resolves explicit user intent across the 4 physical/pixel resolution strategies without silently altering dimensions.
 */
export function resolveLargeFormatScaleMode(params: {
  widthPx: number;
  heightPx: number;
  currentDpi: number;
  mode: ResolutionScaleMode;
  targetDpi: number;
}): ScaleModeResolutionResult {
  const wPx = Math.max(16, Math.round(params.widthPx));
  const hPx = Math.max(16, Math.round(params.heightPx));
  const curDpi = Math.max(1, params.currentDpi);
  const nextDpi = clampDpi(params.targetDpi, curDpi);

  const origInW = wPx / curDpi;
  const origInH = hPx / curDpi;

  if (params.mode === 'preserve-physical') {
    const newW = Math.max(16, Math.round(origInW * nextDpi));
    const newH = Math.max(16, Math.round(origInH * nextDpi));
    return {
      mode: params.mode,
      widthPx: newW,
      heightPx: newH,
      widthIn: Number(origInW.toFixed(2)),
      heightIn: Number(origInH.toFixed(2)),
      widthFt: Number((origInW / 12).toFixed(2)),
      heightFt: Number((origInH / 12).toFixed(2)),
      dpi: nextDpi,
      summary: `Physical size locked at ${(origInW / 12).toFixed(2)} × ${(origInH / 12).toFixed(2)} ft; raster grid recalculated to ${newW.toLocaleString()} × ${newH.toLocaleString()} px @ ${nextDpi} DPI.`,
    };
  }

  if (params.mode === 'preserve-pixels' || params.mode === 'custom-dpi') {
    const newInW = wPx / nextDpi;
    const newInH = hPx / nextDpi;
    return {
      mode: params.mode,
      widthPx: wPx,
      heightPx: hPx,
      widthIn: Number(newInW.toFixed(2)),
      heightIn: Number(newInH.toFixed(2)),
      widthFt: Number((newInW / 12).toFixed(2)),
      heightFt: Number((newInH / 12).toFixed(2)),
      dpi: nextDpi,
      summary: `Pixel count preserved at ${wPx.toLocaleString()} × ${hPx.toLocaleString()} px; physical output size updates to ${(newInW / 12).toFixed(2)} × ${(newInH / 12).toFixed(2)} ft @ ${nextDpi} DPI.`,
    };
  }

  // 'preserve-quality': Keep both original pixels and original DPI untouched using Virtual Canvas + Tiled Pyramid
  return {
    mode: 'preserve-quality',
    widthPx: wPx,
    heightPx: hPx,
    widthIn: Number(origInW.toFixed(2)),
    heightIn: Number(origInH.toFixed(2)),
    widthFt: Number((origInW / 12).toFixed(2)),
    heightFt: Number((origInH / 12).toFixed(2)),
    dpi: curDpi,
    summary: `Original ${wPx.toLocaleString()} × ${hPx.toLocaleString()} px @ ${curDpi} DPI preserved intact via Virtual Canvas & Tiled Pyramid.`,
  };
}

// ---------- Multi-Resolution Pyramid & Viewport Tile Math ----------

export function computePyramidLevel(zoom: number, dpr = 1, maxLevel = 16): number {
  const effectiveScale = Math.max(ABSOLUTE_MIN_ZOOM, zoom * Math.max(1, dpr));
  if (effectiveScale >= 0.85) return 0;
  const raw = Math.floor(Math.log2(1 / effectiveScale));
  return Math.max(0, Math.min(maxLevel, raw));
}

export function getPyramidLevelScale(level: number): number {
  const safe = Math.max(0, Math.min(20, Math.round(level)));
  return 1 / Math.pow(2, safe);
}

export function getPyramidLevelDimensions(
  docW: number,
  docH: number,
  level: number
): { width: number; height: number; scale: number } {
  const scale = getPyramidLevelScale(level);
  return {
    width: Math.max(1, Math.ceil(docW * scale)),
    height: Math.max(1, Math.ceil(docH * scale)),
    scale,
  };
}

export interface WorldRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PyramidTileCoord {
  key: string;
  level: number;
  tx: number;
  ty: number;
  // Coordinates in full-resolution document world pixels
  worldX: number;
  worldY: number;
  worldW: number;
  worldH: number;
  // Pixel dimensions of the rendered tile canvas at its pyramid level
  pixelW: number;
  pixelH: number;
  distToCenter: number;
}

export function computeFitZoomForViewport(
  docW: number,
  docH: number,
  availW: number,
  availH: number,
  mode: 'contain' | 'width' | 'height' = 'contain',
  padFactor = 0.92
): number {
  const safeW = Math.max(1, docW);
  const safeH = Math.max(1, docH);
  const safeAW = Math.max(120, availW);
  const safeAH = Math.max(120, availH);
  let raw: number;
  if (mode === 'width') {
    raw = (safeAW / safeW) * padFactor;
  } else if (mode === 'height') {
    raw = (safeAH / safeH) * padFactor;
  } else {
    raw = Math.min(safeAW / safeW, safeAH / safeH) * padFactor;
  }
  const minZoom = computeDynamicMinZoom(safeW, safeH);
  const clamped = Math.max(minZoom, Math.min(MAX_ZOOM, raw));
  return clamped < 0.01 ? Number(clamped.toFixed(6)) : Number(clamped.toFixed(4));
}

export function computeFitSelectionViewport(
  bounds: WorldRect,
  docW: number,
  docH: number,
  availW: number,
  availH: number,
  padFactor = 0.78
): { zoom: number; panX: number; panY: number } {
  const bw = Math.max(16, bounds.width);
  const bh = Math.max(16, bounds.height);
  const zoom = computeFitZoomForViewport(bw, bh, availW, availH, 'contain', padFactor);
  const selCx = bounds.x + bw / 2;
  const selCy = bounds.y + bh / 2;
  const panX = (docW / 2 - selCx) * zoom;
  const panY = (docH / 2 - selCy) * zoom;
  return { zoom, panX, panY };
}

export function computeVisibleWorldRect(
  docW: number,
  docH: number,
  viewportW: number,
  viewportH: number,
  zoom: number,
  panX: number,
  panY: number,
  rotationDeg = 0
): WorldRect {
  const safeZ = Math.max(ABSOLUTE_MIN_ZOOM, zoom);
  let halfVisW = viewportW / 2 / safeZ;
  let halfVisH = viewportH / 2 / safeZ;
  if (rotationDeg % 360 !== 0) {
    const rad = (rotationDeg * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    const rotHalfW = halfVisW * cos + halfVisH * sin;
    const rotHalfH = halfVisW * sin + halfVisH * cos;
    halfVisW = rotHalfW;
    halfVisH = rotHalfH;
  }
  const centerX = docW / 2 - panX / safeZ;
  const centerY = docH / 2 - panY / safeZ;
  const x0 = Math.max(0, centerX - halfVisW);
  const y0 = Math.max(0, centerY - halfVisH);
  const x1 = Math.min(docW, centerX + halfVisW);
  const y1 = Math.min(docH, centerY + halfVisH);
  return {
    x: x0,
    y: y0,
    width: Math.max(0, x1 - x0),
    height: Math.max(0, y1 - y0),
  };
}

export function getVisibleTilesForViewport(
  docId: string,
  docW: number,
  docH: number,
  level: number,
  tileSize: number,
  visibleWorldRect: WorldRect,
  prefetchMarginTiles = 0
): PyramidTileCoord[] {
  if (visibleWorldRect.width <= 0 || visibleWorldRect.height <= 0) return [];
  const safeTile = Math.max(128, Math.min(2048, tileSize));
  const scale = getPyramidLevelScale(level);
  const tileWorldSpan = safeTile / scale;
  const cols = Math.max(1, Math.ceil(docW / tileWorldSpan));
  const rows = Math.max(1, Math.ceil(docH / tileWorldSpan));

  const tx0 = Math.max(0, Math.floor(visibleWorldRect.x / tileWorldSpan) - prefetchMarginTiles);
  const ty0 = Math.max(0, Math.floor(visibleWorldRect.y / tileWorldSpan) - prefetchMarginTiles);
  const tx1 = Math.min(
    cols - 1,
    Math.floor((visibleWorldRect.x + visibleWorldRect.width) / tileWorldSpan) + prefetchMarginTiles
  );
  const ty1 = Math.min(
    rows - 1,
    Math.floor((visibleWorldRect.y + visibleWorldRect.height) / tileWorldSpan) + prefetchMarginTiles
  );

  const cx = visibleWorldRect.x + visibleWorldRect.width / 2;
  const cy = visibleWorldRect.y + visibleWorldRect.height / 2;
  const out: PyramidTileCoord[] = [];

  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      const worldX = tx * tileWorldSpan;
      const worldY = ty * tileWorldSpan;
      const worldW = Math.min(tileWorldSpan, docW - worldX);
      const worldH = Math.min(tileWorldSpan, docH - worldY);
      if (worldW <= 0 || worldH <= 0) continue;
      const pixelW = Math.max(1, Math.round(worldW * scale));
      const pixelH = Math.max(1, Math.round(worldH * scale));
      const tcx = worldX + worldW / 2;
      const tcy = worldY + worldH / 2;
      out.push({
        key: `${docId}:L${level}:${tx}:${ty}`,
        level,
        tx,
        ty,
        worldX,
        worldY,
        worldW,
        worldH,
        pixelW,
        pixelH,
        distToCenter: Math.hypot(tcx - cx, tcy - cy),
      });
    }
  }

  // Center-first priority so what the user is looking at sharpens immediately
  out.sort((a, b) => a.distToCenter - b.distToCenter);
  return out;
}

// ---------- LRU Tile Cache (Pure TS — Works in Node Tests & Browser) ----------

export interface CachedTileEntry<T = unknown> {
  key: string;
  docId: string;
  level: number;
  worldX: number;
  worldY: number;
  worldW: number;
  worldH: number;
  bytes: number;
  version: number;
  lastUsed: number;
  payload: T;
}

export interface TileCacheStats {
  cachedTiles: number;
  cachedBytes: number;
  budgetBytes: number;
  hitCount: number;
  missCount: number;
  hitRatePct: number;
  evictedCount: number;
  activeLevel: number;
  visibleTileCount: number;
  tileSize: number;
}

export class LargeFormatTileCache<T = unknown> {
  private entries = new Map<string, CachedTileEntry<T>>();
  private totalBytes = 0;
  private budgetBytes: number;
  private tick = 1;
  private hitCount = 0;
  private missCount = 0;
  private evictedCount = 0;
  private activeLevel = 0;
  private visibleTileCount = 0;
  private activeTileSize = 512;
  private onEvict?: (payload: T) => void;
  private onSpillEntry?: (entry: CachedTileEntry<T>) => void;

  constructor(budgetMb = 160, onEvict?: (payload: T) => void, onSpillEntry?: (entry: CachedTileEntry<T>) => void) {
    this.budgetBytes = Math.max(8, budgetMb) * 1024 * 1024;
    this.onEvict = onEvict;
    this.onSpillEntry = onSpillEntry;
  }

  setBudgetMb(budgetMb: number) {
    this.budgetBytes = Math.max(8, Math.min(2048, budgetMb)) * 1024 * 1024;
    this.evictToBudget();
  }

  setViewportMeta(level: number, visibleTileCount: number, tileSize: number) {
    this.activeLevel = level;
    this.visibleTileCount = visibleTileCount;
    this.activeTileSize = tileSize;
  }

  get(key: string, expectedVersion: number): T | null {
    const entry = this.entries.get(key);
    if (!entry || entry.version !== expectedVersion) {
      this.missCount++;
      return null;
    }
    entry.lastUsed = this.tick++;
    this.hitCount++;
    return entry.payload;
  }

  set(entry: Omit<CachedTileEntry<T>, 'lastUsed'>) {
    const prev = this.entries.get(entry.key);
    if (prev) {
      this.totalBytes -= prev.bytes;
      if (this.onEvict && prev.payload !== entry.payload) {
        this.onEvict(prev.payload);
      }
      this.entries.delete(entry.key);
    }
    const stored: CachedTileEntry<T> = { ...entry, lastUsed: this.tick++ };
    this.entries.set(entry.key, stored);
    this.totalBytes += stored.bytes;
    this.evictToBudget();
  }

  invalidateRect(docId: string, rect: WorldRect): number {
    const rRight = rect.x + rect.width;
    const rBottom = rect.y + rect.height;
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.docId !== docId) continue;
      const eRight = entry.worldX + entry.worldW;
      const eBottom = entry.worldY + entry.worldH;
      const overlaps =
        entry.worldX < rRight &&
        eRight > rect.x &&
        entry.worldY < rBottom &&
        eBottom > rect.y;
      if (overlaps) {
        this.totalBytes -= entry.bytes;
        if (this.onEvict) this.onEvict(entry.payload);
        this.entries.delete(key);
        removed++;
      }
    }
    return removed;
  }

  invalidateDocument(docId: string): number {
    let freed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.docId === docId) {
        freed += entry.bytes;
        this.totalBytes -= entry.bytes;
        if (this.onEvict) this.onEvict(entry.payload);
        this.entries.delete(key);
      }
    }
    return freed;
  }

  clear(): number {
    const freed = this.totalBytes;
    if (this.onEvict) {
      for (const entry of this.entries.values()) this.onEvict(entry.payload);
    }
    this.entries.clear();
    this.totalBytes = 0;
    return freed;
  }

  private evictToBudget() {
    if (this.totalBytes <= this.budgetBytes) return;
    const sorted = Array.from(this.entries.values()).sort((a, b) => a.lastUsed - b.lastUsed);
    for (const entry of sorted) {
      if (this.totalBytes <= this.budgetBytes) break;
      this.totalBytes -= entry.bytes;
      if (this.onSpillEntry) {
        try {
          this.onSpillEntry(entry);
        } catch {
          // Ignore non-fatal disk spill errors
        }
      }
      if (this.onEvict) this.onEvict(entry.payload);
      this.entries.delete(entry.key);
      this.evictedCount++;
    }
  }

  getStats(): TileCacheStats {
    const total = this.hitCount + this.missCount;
    return {
      cachedTiles: this.entries.size,
      cachedBytes: Math.max(0, this.totalBytes),
      budgetBytes: this.budgetBytes,
      hitCount: this.hitCount,
      missCount: this.missCount,
      hitRatePct: total > 0 ? Math.round((this.hitCount / total) * 100) : 0,
      evictedCount: this.evictedCount,
      activeLevel: this.activeLevel,
      visibleTileCount: this.visibleTileCount,
      tileSize: this.activeTileSize,
    };
  }
}

export const pyramidTileCache = new LargeFormatTileCache<HTMLCanvasElement>(
  160,
  (canvas) => {
    if (typeof HTMLCanvasElement !== 'undefined' && canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  },
  (entry) => {
    if (typeof HTMLCanvasElement !== 'undefined' && entry.payload) {
      tileDiskCache.spillCanvasTile(entry.key, entry.docId, entry.version, entry.payload);
    }
  }
);

// ---------- Strip / Tile Export Planner ----------

export interface ExportStripPlan {
  index: number;
  total: number;
  x: number;
  y: number;
  width: number;
  height: number;
  rowIdx: number;
  colIdx: number;
  rows: number;
  cols: number;
}

export function planExportStrips(
  docW: number,
  docH: number,
  maxTileDim = 4096,
  maxTilePixels = 4_194_304
): ExportStripPlan[] {
  const safeW = Math.max(1, Math.round(docW));
  const safeH = Math.max(1, Math.round(docH));
  const tileW = Math.min(safeW, Math.max(256, maxTileDim));
  const maxRowsForBudget = Math.max(128, Math.floor(maxTilePixels / tileW));
  const tileH = Math.min(safeH, maxTileDim, maxRowsForBudget);

  const cols = Math.max(1, Math.ceil(safeW / tileW));
  const rows = Math.max(1, Math.ceil(safeH / tileH));
  const total = cols * rows;
  const strips: ExportStripPlan[] = [];

  let index = 0;
  for (let rowIdx = 0; rowIdx < rows; rowIdx++) {
    const y = rowIdx * tileH;
    const height = Math.min(tileH, safeH - y);
    for (let colIdx = 0; colIdx < cols; colIdx++) {
      const x = colIdx * tileW;
      const width = Math.min(tileW, safeW - x);
      strips.push({ index: index++, total, x, y, width, height, rowIdx, colIdx, rows, cols });
    }
  }
  return strips;
}

export function assessFormatExportFeasibility(
  docW: number,
  docH: number,
  dpi: number,
  format: 'png' | 'jpg' | 'webp' | 'bmp' | 'tiff' | 'bigtiff' | 'svg' | 'pdf' | 'pdf-unmerged' | 'psd' | 'psb' | 'psd_d' | 'psdl'
): {
  mode: 'single' | 'strip-tiles' | 'virtual-master';
  singleSupported: boolean;
  exceedsBrowserHeapBudget?: boolean;
  estimatedRawBytes?: number;
  message: string;
} {
  if (format === 'psd_d' || format === 'psdl') {
    return {
      mode: 'virtual-master',
      singleSupported: true,
      message:
        format === 'psdl'
          ? 'Tiled PSDL container stores 512×512 CRC32-verified pixel tiles + separate editable layers, masks, effects & text at full virtual dimensions.'
          : 'Saves exact virtual dimensions, DPI, layers, shapes, text, and images (Original-Resolution Export — No Silent Downscaling).',
    };
  }
  const pixels = docW * docH;
  const estimatedRawBytes = pixels * 4;
  // Supports up to 14,400 MP (120,000 × 120,000 px) via streaming/disk/native export; above 14.4 GP requires external tiled master or optimized DPI.
  const exceedsPracticalBrowserRaster = pixels > 14_400_000_000;

  if (format === 'bigtiff') {
    return {
      mode: 'virtual-master',
      singleSupported: true,
      exceedsBrowserHeapBudget: exceedsPracticalBrowserRaster,
      estimatedRawBytes,
      message: exceedsPracticalBrowserRaster
        ? `64-bit BigTIFF at ${docW.toLocaleString()} × ${docH.toLocaleString()} px requires ~${(estimatedRawBytes / (1024 ** 4)).toFixed(2)} TB uncompressed. Stream to disk/server or use Export Optimized Version / Vector SVG / .psd_d.`
        : 'Streaming 64-bit BigTIFF exports exact full resolution via row strips (>16,384 px & multi-GB capable) with embedded editable layers.',
    };
  }
  if (format === 'tiff') {
    return {
      mode: 'virtual-master',
      singleSupported: true,
      exceedsBrowserHeapBudget: exceedsPracticalBrowserRaster,
      estimatedRawBytes,
      message: exceedsPracticalBrowserRaster
        ? `TIFF at ${docW.toLocaleString()} × ${docH.toLocaleString()} px exceeds practical disk/RAM (~${(estimatedRawBytes / (1024 ** 4)).toFixed(2)} TB raw). Use Export Optimized Version or Vector SVG.`
        : 'Streaming uncompressed RGBA TIFF exports exact full resolution via row strips (preserves layers; auto-upgrades to 64-bit BigTIFF above 4 GB).',
    };
  }
  if (format === 'svg') {
    return {
      mode: 'virtual-master',
      singleSupported: true,
      message: 'Vector SVG preserves exact physical scale & shapes/text at infinite print resolution.',
    };
  }
  const canvasLimits = detectBrowserCanvasLimits();
  const singleSupported =
    docW <= canvasLimits.maxDim &&
    docH <= canvasLimits.maxDim &&
    pixels <= canvasLimits.maxPixels;

  if (format === 'pdf' || format === 'pdf-unmerged') {
    const wIn = docW / Math.max(1, dpi);
    const hIn = docH / Math.max(1, dpi);
    const exceedsPdf200In = wIn > 200 || hIn > 200;
    return {
      mode: singleSupported ? 'single' : 'strip-tiles',
      singleSupported: true,
      message: exceedsPdf200In
        ? `PDF 1.7 caps page boxes at 200 in (${(wIn / 12).toFixed(1)}×${(hIn / 12).toFixed(1)} ft will use print scale factor documented in filename/metadata while preserving vector layers).`
        : 'Exports print-ready PDF matching exact physical dimensions with preserved vector text/shapes.',
    };
  }

  if (singleSupported) {
    return {
      mode: 'single',
      singleSupported: true,
      message: `Full-resolution ${docW.toLocaleString()} × ${docH.toLocaleString()} px single-file export supported.`,
    };
  }

  if (format === 'psb') {
    if (docW > 300_000 || docH > 300_000 || pixels > 250_000_000) {
      return {
        mode: 'strip-tiles',
        singleSupported: false,
        exceedsBrowserHeapBudget: true,
        estimatedRawBytes,
        message: `${docW.toLocaleString()} × ${docH.toLocaleString()} px exceeds browser PSB layer-buffer RAM. Export as .psdl (Tiled Large Project) / .psd_d (Native Virtual Master) or optimize raster DPI.`,
      };
    }
    return {
      mode: 'strip-tiles',
      singleSupported: true,
      message: `PSB Large Document Format supports up to 300,000 × 300,000 px editable Photoshop layers & ${dpi} DPI metadata via strip-rendered ImageData.`,
    };
  }

  if (format === 'psd') {
    const rawRgbaBytes = docW * docH * 4;
    if (docW > 30_000 || docH > 30_000 || pixels > 250_000_000 || rawRgbaBytes > 1_800_000_000) {
      return {
        mode: 'strip-tiles',
        singleSupported: false,
        exceedsBrowserHeapBudget: true,
        message: `${docW.toLocaleString()} × ${docH.toLocaleString()} px exceeds standard PSD format cap (30,000 px / 250 MP). Export as PSB (.psb), .psdl (Tiled Large Project), or .psd_d (Native Master) to preserve all layers, masks, text & effects.`,
      };
    }
    return {
      mode: 'strip-tiles',
      singleSupported: false,
      message: `Exceeds single browser canvas limit — exports ${docW.toLocaleString()} × ${docH.toLocaleString()} px editable PSD via strip-rendered ImageData (${dpi} DPI) or save as .psdl / .psd_d for lower RAM.`,
    };
  }

  const strips = planExportStrips(Math.min(docW, 180_000), Math.min(docH, 180_000), 4096, 8_388_608);
  if (format === 'png') {
    return {
      mode: 'strip-tiles',
      singleSupported: false,
      exceedsBrowserHeapBudget: exceedsPracticalBrowserRaster,
      estimatedRawBytes,
      message: exceedsPracticalBrowserRaster
        ? `Lossless PNG at ${docW.toLocaleString()} × ${docH.toLocaleString()} px (${(pixels / 1_000_000).toLocaleString()} MP) requires server/disk streaming or Optimized DPI scaling.`
        : `Exceeds single browser canvas limit — automatically exports ONE full-resolution ${docW.toLocaleString()} × ${docH.toLocaleString()} px lossless PNG (${dpi} DPI) via Streaming Strip-Based Encoding (Original-Resolution Export — No Silent Downscaling).`,
    };
  }
  if (format === 'jpg') {
    if (docW <= 65_535 && docH <= 65_535) {
      return {
        mode: 'strip-tiles',
        singleSupported: false,
        estimatedRawBytes,
        message: `Exceeds single browser canvas limit — automatically exports ONE full-resolution ${docW.toLocaleString()} × ${docH.toLocaleString()} px JPEG (${dpi} DPI) via Streaming Strip-Based Encoding (Original-Resolution Export — No Silent Downscaling).`,
      };
    }
    return {
      mode: 'strip-tiles',
      singleSupported: false,
      exceedsBrowserHeapBudget: exceedsPracticalBrowserRaster,
      estimatedRawBytes,
      message: `${docW.toLocaleString()} × ${docH.toLocaleString()} px exceeds the JPEG 65,535 px format limit. Exports ${strips.length} exact-resolution ${strips[0].width}×${strips[0].height}px tiles + manifest (Original-Resolution Export — No Silent Downscaling) — or use Streaming PNG / 64-bit BigTIFF for a single file.`,
    };
  }
  if (format === 'webp') {
    return {
      mode: 'strip-tiles',
      singleSupported: false,
      exceedsBrowserHeapBudget: exceedsPracticalBrowserRaster,
      estimatedRawBytes,
      message: `${docW.toLocaleString()} × ${docH.toLocaleString()} px exceeds browser single-canvas WebP limit. Exports ${strips.length} exact-resolution ${strips[0].width}×${strips[0].height}px tiles + manifest (Original-Resolution Export — No Silent Downscaling) — or use Streaming PNG / JPEG / BigTIFF for a single file.`,
    };
  }
  return {
    mode: 'strip-tiles',
    singleSupported: false,
    exceedsBrowserHeapBudget: exceedsPracticalBrowserRaster,
    estimatedRawBytes,
    message: `${docW.toLocaleString()} × ${docH.toLocaleString()} px exceeds browser single-canvas encoder limits. Exports via Streaming Strip-Based Encoding (${strips.length} exact-resolution ${strips[0].width}×${strips[0].height}px strips — Original-Resolution Export — No Silent Downscaling) or use .psdl / .psd_d / BigTIFF master.`,
  };
}
