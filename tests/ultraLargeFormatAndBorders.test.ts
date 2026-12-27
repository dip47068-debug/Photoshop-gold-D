import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_CANVAS_AREA_SQ_FT,
  MAX_PROJECT_CAPACITY_BYTES,
  MAX_PROJECT_CAPACITY_GB,
  MAX_SUPPORTED_DPI,
  SELECTABLE_DPI_PRESETS,
  clampDpi,
  computeWorkingRasterDimensions,
  toPixels,
} from '../src/engine/units';
import {
  BUILTIN_BORDER_PRESETS,
  DEFAULT_FRAMEWORK_BORDER,
  DEFAULT_PRINT_PRODUCTION,
  FRAMEWORK_BORDER_TYPES,
  resolveBorderMetricsPx,
} from '../src/engine/frameworkBorders';
import { createDocumentFromDimensions } from '../src/engine/templates';
import {
  computeDynamicMinZoom,
  planExportStrips,
  validateLargeFormatDocument,
} from '../src/engine/largeFormatEngine';
import { getProfileBudget } from '../src/engine/performanceEngine';
import { DEFAULT_PREFERENCES } from '../src/engine/storage';
import { assessLargeProjectSupport } from '../src/engine/largeFileSystem';
import { validateExportPreFlight } from '../src/engine/tiledExporter';

test('100x100 ft document supports 300 DPI and 600 DPI with 10,000 sq ft and 100 GB capacity constants', () => {
  assert.equal(MAX_CANVAS_AREA_SQ_FT, 10_000);
  assert.equal(MAX_PROJECT_CAPACITY_GB, 100);
  assert.equal(MAX_PROJECT_CAPACITY_BYTES, 100 * 1024 * 1024 * 1024);
  assert.equal(MAX_SUPPORTED_DPI, 600);
  assert.deepEqual([...SELECTABLE_DPI_PRESETS], [72, 100, 150, 200, 300, 600]);
  assert.equal(clampDpi(600), 600);
  assert.equal(clampDpi(1200), 600);

  const v300 = validateLargeFormatDocument(100, 100, 'ft', 300, 'CMYK');
  assert.equal(v300.finalPixelWidth, 360_000);
  assert.equal(v300.finalPixelHeight, 360_000);
  assert.equal(v300.exceedsMaxFeet, false);

  const v600 = validateLargeFormatDocument(100, 100, 'ft', 600, 'CMYK');
  assert.equal(v600.finalPixelWidth, 720_000);
  assert.equal(v600.finalPixelHeight, 720_000);
  assert.equal(v600.exceedsMaxFeet, false);

  const doc = createDocumentFromDimensions(
    'Billboard 100x100',
    v300.finalPixelWidth,
    v300.finalPixelHeight,
    300,
    '#ffffff',
    undefined,
    'CMYK'
  );
  assert.equal(doc.width, 360_000);
  assert.equal(doc.height, 360_000);
  assert.equal(doc.colorMode, 'CMYK');
  // Procedural background fill avoids allocating multi-GB raster buffers
  assert.equal(doc.layers[0].type, 'fill');
});

test('All 13 Framework & Border types resolve non-destructive independent side thicknesses accurately', () => {
  assert.equal(FRAMEWORK_BORDER_TYPES.length, 13);
  assert.ok(BUILTIN_BORDER_PRESETS.length >= 4);

  const customBorder = {
    ...DEFAULT_FRAMEWORK_BORDER,
    enabled: true,
    lockUniform: false,
    unit: 'in' as const,
    top: 2,
    right: 4,
    bottom: 6,
    left: 3,
    radius: 1,
    spacing: 0.5,
  };
  const px = resolveBorderMetricsPx(customBorder, 36_000, 36_000, 300);
  assert.equal(px.top, Math.round(toPixels(2, 'in', 300)));
  assert.equal(px.right, Math.round(toPixels(4, 'in', 300)));
  assert.equal(px.bottom, Math.round(toPixels(6, 'in', 300)));
  assert.equal(px.left, Math.round(toPixels(3, 'in', 300)));
  assert.equal(px.radius, Math.round(toPixels(1, 'in', 300)));
  assert.equal(px.spacing, Math.round(toPixels(0.5, 'in', 300)));
});

test('Working raster buffer, dynamic zoom, and export strip planner stay bounded on 100x100 ft docs', () => {
  const work = computeWorkingRasterDimensions(360_000, 360_000, 2048);
  assert.equal(work.isProxy, true);
  assert.ok(work.width <= 2048 && work.height <= 2048);
  assert.equal(work.logicalWidth, 360_000);

  const minZoom = computeDynamicMinZoom(360_000, 360_000);
  assert.ok(minZoom > 0 && minZoom < 0.01);

  const strips = planExportStrips(20_000, 12_000, 4096, 8_388_608);
  assert.ok(strips.length > 1);
  assert.equal(strips[0].x, 0);
  assert.equal(strips[0].y, 0);

  assert.equal(DEFAULT_PRINT_PRODUCTION.maxProjectCapacityGb, 100);
});

test('100 GB project capacity assessment warns safely without loading into RAM', () => {
  const assessment = assessLargeProjectSupport(100 * 1024 * 1024 * 1024, {
    backend: 'opfs',
    usedBytes: 10 * 1024 * 1024 * 1024,
    quotaBytes: 256 * 1024 * 1024 * 1024,
    availableBytes: 246 * 1024 * 1024 * 1024,
    usagePct: 3.9,
    scratchBytes: 0,
    lowStorageWarning: false,
    warningText: null,
  });
  assert.equal(assessment.canStreamInspect, true);
  assert.equal(assessment.fitsScratchQuota, true);
  assert.ok(assessment.warnings.length >= 1);
});

test('Windows 8GB RAM / 256GB SSD / Intel Arc profile caps working RAM safely below physical limit', () => {
  const prefs = {
    ...DEFAULT_PREFERENCES,
    performance: {
      ...DEFAULT_PREFERENCES.performance,
      performanceMode: '8gb' as const,
      lowMemoryMode: true,
      memoryLimitMb: 4096,
      tileCacheBudgetMb: 256,
      tileSize: 512 as const,
    },
  };
  const budget = getProfileBudget('balanced', prefs);
  assert.equal(budget.ramTier, '8gb');
  assert.ok(budget.maxMemoryMb <= 2048, `Expected safe <=2048 MB budget for 8GB profile, got ${budget.maxMemoryMb}`);
  assert.equal(budget.tileSize, 512);
});

test('PDF and TIFF pre-flight checks validate 100ft banner dimensions safely', async () => {
  const pdf = await validateExportPreFlight(86_400, 86_400, 72, 'pdf');
  assert.equal(pdf.ok, true);
  assert.ok(pdf.warnings.some((w) => w.includes('200 in')));

  const tiff = await validateExportPreFlight(20_000, 12_000, 300, 'bigtiff', {
    hasNativeDiskStream: true,
  });
  assert.equal(tiff.ok, true);
});
