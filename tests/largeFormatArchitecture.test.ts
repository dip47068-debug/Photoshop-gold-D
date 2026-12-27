import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  ABSOLUTE_MIN_ZOOM,
  assessFormatExportFeasibility,
  computeDynamicMinZoom,
  detectBrowserCanvasLimits,
  LargeFormatTileCache,
  resolveLargeFormatScaleMode,
  validateLargeFormatDocument,
} from '../src/engine/largeFormatEngine';
import {
  buildOptimizedExportDocument,
  buildStreamingBigTiffBlobFromStrips,
  buildStreamingTiffBlobFromStrips,
  verifyExportedBlob,
} from '../src/engine/tiledExporter';
import {
  buildStreamingJpegBlobFromStrips,
  buildStreamingPngBlobFromStrips,
} from '../src/engine/streamingEncoders';
import {
  createPolygonSelection,
  createRectSelection,
  createSelectAll,
  invertSelection,
  sampleSelectionMaskAtDoc,
} from '../src/engine/selection';
import { createDocumentFromDimensions } from '../src/engine/templates';
import {
  decodeTiffOrBigTiffFromBlob,
  exportDocumentToPsd,
  exportDocumentToSvg,
  serializeDocumentInternal,
} from '../src/engine/fileFormats';
import {
  clampDpi,
  MAX_SUPPORTED_DPI,
  SELECTABLE_DPI_PRESETS,
} from '../src/engine/units';
import { resampleGrayMask, resamplePixelBuffer, RESAMPLING_ALGORITHMS } from '../src/engine/resampler';
import { getLargeFormatEngineStatus } from '../src/engine/performanceEngine';
import {
  compositeLayersHeadless,
  defaultTransform,
  getLayerLogicalSize,
  hitTestLayerAtPoint,
} from '../src/engine/compositor';
import {
  cancelAndDeleteExportSession,
  createExportSession,
  finalizeExportSession,
  getExportDownloadPath,
  getExportSession,
  writeExportSessionBand,
} from '../server/exportSessions';
import { writePsd } from 'ag-psd';
import type { Layer } from '../src/engine/types';

function makePatternBand(width: number, rows: number, startY: number): Uint8Array {
  const buf = new Uint8Array(width * rows * 4);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      buf[idx] = (x + startY + y) & 0xff;
      buf[idx + 1] = ((x * 3) ^ (startY + y)) & 0xff;
      buf[idx + 2] = (240 - y * 7) & 0xff;
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

describe('Large-format virtual canvas, DPI calculation, and streaming architecture', () => {
  it('validates normal documents (1920x1080 and A4 @ 300 DPI) without false warnings', () => {
    const hd = validateLargeFormatDocument(1920, 1080, 'px', 72, 'RGB');
    assert.equal(hd.finalPixelWidth, 1920);
    assert.equal(hd.finalPixelHeight, 1080);
    assert.equal(hd.singleCanvasExportSupported, true);
    assert.equal(hd.exceedsMaxFeet, false);
    assert.equal(hd.workflow, 'standard');

    const a4 = validateLargeFormatDocument(210, 297, 'mm', 300, 'CMYK');
    assert.equal(a4.finalPixelWidth, Math.round((210 / 25.4) * 300));
    assert.equal(a4.finalPixelHeight, Math.round((297 / 25.4) * 300));
    assert.equal(a4.singleCanvasExportSupported, true);
    assert.equal(a4.exceedsMaxFeet, false);
  });

  it('validates 100 ft x 100 ft @ 18 DPI = 21,600 px and separates 3 limit tiers cleanly', () => {
    const banner = validateLargeFormatDocument(100, 100, 'ft', 18, 'CMYK');
    assert.equal(banner.finalPixelWidth, 21_600);
    assert.equal(banner.finalPixelHeight, 21_600);
    assert.equal(banner.exceedsMaxFeet, false);
    assert.equal(banner.exceedsVirtualLimit, false);
    assert.equal(banner.exceedsBrowserCanvasLimit, true);
    assert.equal(banner.singleCanvasExportSupported, false);
    assert.equal(banner.workflow, 'strip-export');
  });

  it('preserves 3,600,000 x 3,600,000 px @ 72 DPI without silent clamping and fixes physical-vs-DPI diagnostics', () => {
    const v = validateLargeFormatDocument(3_600_000, 3_600_000, 'px', 72, 'RGB');
    assert.equal(v.rawPixelWidth, 3_600_000);
    assert.equal(v.rawPixelHeight, 3_600_000);
    assert.equal(v.finalPixelWidth, 3_600_000);
    assert.equal(v.finalPixelHeight, 3_600_000);
    assert.equal(v.isClampedToMaxPx, false, 'Must NEVER silently clamp 3,600,000 px when Virtual Canvas is enabled');
    assert.equal(v.exceedsMaxFeet, true);
    assert.equal(v.exceedsVirtualLimit, true);
    assert.equal(v.exceedsBrowserCanvasLimit, true);
    assert.equal(v.widthFt, 4166.67);
    assert.equal(v.recommendedDpiForMaxPhysical, 3000);
    assert.equal(v.targetPhysicalAt18DpiPx.width, 21_600);
    assert.equal(v.targetPhysicalAt18DpiPx.height, 21_600);
    assert.ok(v.previewWidth <= 3072 && v.previewHeight <= 3072);
    assert.equal(v.virtualBgBytes, 0);

    const minZoom = computeDynamicMinZoom(3_600_000, 3_600_000);
    assert.ok(minZoom < 0.005, `Dynamic min zoom must drop below 0.005, got ${minZoom}`);
    assert.ok(minZoom >= ABSOLUTE_MIN_ZOOM);

    // Explicit clamping flag still works only if Virtual Canvas is disabled (720,000 px default ceiling for 100 ft @ 600 DPI)
    const disabled = validateLargeFormatDocument(3_600_000, 3_600_000, 'px', 72, 'RGB', 3072, 6_500_000, 24, {
      enableVirtualCanvas: false,
    });
    assert.equal(disabled.isClampedToMaxPx, true);
    assert.equal(disabled.finalPixelWidth, 720_000);
  });

  it('computes all 4 DPI / scale modes accurately without silent tampering', () => {
    const base = { widthPx: 21_600, heightPx: 21_600, currentDpi: 18 };

    const preservePhys = resolveLargeFormatScaleMode({ ...base, mode: 'preserve-physical', targetDpi: 36 });
    assert.equal(preservePhys.widthFt, 100);
    assert.equal(preservePhys.widthPx, 43_200);
    assert.equal(preservePhys.dpi, 36);

    const preservePix = resolveLargeFormatScaleMode({ ...base, mode: 'preserve-pixels', targetDpi: 72 });
    assert.equal(preservePix.widthPx, 21_600);
    assert.equal(preservePix.widthFt, 25);
    assert.equal(preservePix.dpi, 72);

    const customDpi = resolveLargeFormatScaleMode({ ...base, mode: 'custom-dpi', targetDpi: 150 });
    assert.equal(customDpi.widthPx, 21_600);
    assert.equal(customDpi.dpi, 150);

    const preserveQuality = resolveLargeFormatScaleMode({ ...base, mode: 'preserve-quality', targetDpi: 300 });
    assert.equal(preserveQuality.widthPx, 21_600);
    assert.equal(preserveQuality.dpi, 18);
  });

  it('proxy selection masks operate on 3,600,000 x 3,600,000 px coordinates in milliseconds with zero OOM', () => {
    const W = 3_600_000;
    const H = 3_600_000;

    const all = createSelectAll(W, H);
    assert.equal(all.logicalWidth, W);
    assert.equal(all.logicalHeight, H);
    assert.ok(all.width <= 4096 && all.height <= 4096);
    assert.equal(sampleSelectionMaskAtDoc(all, 1_800_000, 1_800_000), 1);

    const rect = createRectSelection(W, H, 900_000, 900_000, 1_800_000, 1_800_000);
    assert.equal(sampleSelectionMaskAtDoc(rect, 1_800_000, 1_800_000), 1);
    assert.equal(sampleSelectionMaskAtDoc(rect, 100, 100), 0);

    const inv = invertSelection(rect);
    assert.equal(sampleSelectionMaskAtDoc(inv, 100, 100), 1);
    assert.equal(sampleSelectionMaskAtDoc(inv, 1_800_000, 1_800_000), 0);

    const poly = createPolygonSelection(W, H, [
      { x: 1_000_000, y: 1_000_000 },
      { x: 2_600_000, y: 1_000_000 },
      { x: 2_600_000, y: 2_600_000 },
      { x: 1_000_000, y: 2_600_000 },
    ]);
    assert.equal(sampleSelectionMaskAtDoc(poly, 1_800_000, 1_800_000), 1);
    assert.equal(sampleSelectionMaskAtDoc(poly, 500, 500), 0);
  });

  it('non-destructively builds an optimized export document preserving physical aspect ratio', () => {
    const doc = createDocumentFromDimensions('Mega 4166ft', 3_600_000, 1_800_000, 72, '#ffffff', undefined, 'RGB');
    doc.layers.push({
      id: 'layer-box',
      name: 'Poster Text',
      type: 'text',
      visible: true,
      opacity: 100,
      fillOpacity: 100,
      blendMode: 'normal',
      locked: false,
      lockedPixels: false,
      lockedPosition: false,
      clippingMask: false,
      parentId: null,
      styles: {},
      transform: { ...defaultTransform(), x: 1_800_000, y: 900_000, scaleX: 1, scaleY: 1 },
      text: {
        text: 'MEGA BANNER',
        fontFamily: 'Inter',
        fontSize: 1200,
        fontWeight: 700,
        italic: false,
        underline: false,
        strikethrough: false,
        allCaps: true,
        color: '#111111',
        align: 'center',
        lineHeight: 1.2,
        letterSpacing: 0,
        orientation: 'horizontal',
      },
    });

    const opt = buildOptimizedExportDocument(doc, { maxPixelDim: 8_000 });
    assert.ok(opt.doc.width <= 8_000);
    assert.ok(opt.doc.height <= 8_000);
    assert.equal(Math.round(opt.doc.width / opt.doc.height), 2);
    // Original doc remains untouched
    assert.equal(doc.width, 3_600_000);
    assert.equal(doc.height, 1_800_000);
  });

  it('verifies valid PNG, JPEG, TIFF, BigTIFF, SVG, PSB exports and rejects truncated blobs', async () => {
    const W = 256;
    const H = 16;
    const dpi = 150;
    const band0 = makePatternBand(W, 8, 0);
    const band1 = makePatternBand(W, 8, 8);

    const pngBlob = await buildStreamingPngBlobFromStrips(
      W,
      H,
      [
        { data: band0, rows: 8 },
        { data: band1, rows: 8 },
      ],
      dpi,
      true
    );
    const pngOk = await verifyExportedBlob(pngBlob, 'png', W, H, dpi);
    assert.equal(pngOk.ok, true, pngOk.message);
    assert.equal(pngOk.dpi, dpi);

    // Truncated PNG must be rejected
    const badPng = await verifyExportedBlob(pngBlob.slice(0, 32), 'png', W, H, dpi);
    assert.equal(badPng.ok, false);

    const jpgBlob = buildStreamingJpegBlobFromStrips(
      W,
      H,
      [
        { data: band0, rows: 8 },
        { data: band1, rows: 8 },
      ],
      0.9,
      dpi
    );
    const jpgOk = await verifyExportedBlob(jpgBlob, 'jpg', W, H, dpi);
    assert.equal(jpgOk.ok, true, jpgOk.message);
    assert.equal(jpgOk.dpi, dpi);

    const tiffRes = buildStreamingTiffBlobFromStrips(W, H, 8, [band0, band1], dpi);
    const tiffOk = await verifyExportedBlob(tiffRes.blob, 'tiff', W, H, dpi);
    assert.equal(tiffOk.ok, true, tiffOk.message);

    const btfBlob = buildStreamingBigTiffBlobFromStrips(W, H, 8, [band0, band1], dpi);
    const btfOk = await verifyExportedBlob(btfBlob, 'bigtiff', W, H, dpi);
    assert.equal(btfOk.ok, true, btfOk.message);

    // SVG with gradient fill and DPI metadata
    const svgDoc = createDocumentFromDimensions('Vector Billboard', 4000, 2000, 150, '#ffffff', undefined, 'RGB');
    const gradLayer: Layer = {
      id: 'grad-bg',
      name: 'Gradient Sky',
      type: 'fill',
      visible: true,
      opacity: 100,
      fillOpacity: 100,
      blendMode: 'normal',
      locked: false,
      lockedPixels: false,
      lockedPosition: false,
      clippingMask: false,
      parentId: null,
      styles: {},
      transform: defaultTransform(),
      fill: {
        kind: 'gradient',
        angle: 90,
        color: '#0f172a',
        color2: '#38bdf8',
      },
    };
    svgDoc.layers.push(gradLayer);
    const svgStr = exportDocumentToSvg(svgDoc);
    assert.ok(svgStr.includes('data-dpi="150"'));
    assert.ok(svgStr.includes('<linearGradient'));
    const svgOk = await verifyExportedBlob(new Blob([svgStr], { type: 'image/svg+xml' }), 'svg', 4000, 2000, 150);
    assert.equal(svgOk.ok, true, svgOk.message);

    // Native 64-bit PSB binary verification (version 2 header '8BPS\0\2') + limit guard check
    const psbBuf = writePsd(
      {
        width: 64,
        height: 64,
        imageData: { width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4).fill(180) },
      },
      { psb: true, compress: true }
    );
    const psbBlob = new Blob([new Uint8Array(psbBuf)], { type: 'application/octet-stream' });
    const psbOk = await verifyExportedBlob(psbBlob, 'psb', 64, 64, 72);
    assert.equal(psbOk.ok, true, psbOk.message);
    assert.ok(psbOk.message.includes('PSB'));

    const hugeDoc = createDocumentFromDimensions('Oversize PSB Guard', 400_000, 1000, 72, '#ffffff', undefined, 'RGB');
    assert.throws(() => exportDocumentToPsd(hugeDoc, true, true), /300,000/);
  });

  it('supports resumable server-side streaming PNG & BigTIFF assembly with verification and cleanup', async () => {
    const W = 512;
    const H = 16;
    const dpi = 120;
    const band0 = makePatternBand(W, 8, 0);
    const band1 = makePatternBand(W, 8, 8);

    const pngMeta = createExportSession({
      fileName: 'Test_Resumable_PNG',
      format: 'png',
      width: W,
      height: H,
      dpi,
      rowsPerBand: 8,
      totalBands: 2,
      includeAlpha: true,
    });

    try {
      // Simulate uploading band 0, interrupting, checking session checkpoint, then resuming band 1
      writeExportSessionBand(pngMeta.sessionId, 0, Buffer.from(band0));
      const checkpoint = getExportSession(pngMeta.sessionId);
      assert.ok(checkpoint);
      assert.deepEqual(checkpoint.completedBands, [0]);

      writeExportSessionBand(pngMeta.sessionId, 1, Buffer.from(band1));
      const finalized = await finalizeExportSession(pngMeta.sessionId);
      assert.equal(finalized.status, 'completed');
      assert.equal(finalized.verified, true);
      const dl = getExportDownloadPath(pngMeta.sessionId);
      assert.ok(dl && fs.existsSync(dl.filePath));
      const diskBytes = fs.readFileSync(dl.filePath);
      const diskCheck = await verifyExportedBlob(new Blob([diskBytes], { type: 'image/png' }), 'png', W, H, dpi);
      assert.equal(diskCheck.ok, true, diskCheck.message);
      assert.equal(diskCheck.dpi, dpi);
    } finally {
      cancelAndDeleteExportSession(pngMeta.sessionId);
    }

    const btfMeta = createExportSession({
      fileName: 'Test_Server_BigTIFF',
      format: 'bigtiff',
      width: W,
      height: H,
      dpi,
      rowsPerBand: 8,
      totalBands: 2,
    });

    try {
      writeExportSessionBand(btfMeta.sessionId, 0, Buffer.from(band0));
      writeExportSessionBand(btfMeta.sessionId, 1, Buffer.from(band1));
      const finalized = await finalizeExportSession(btfMeta.sessionId);
      assert.equal(finalized.status, 'completed');
      assert.equal(finalized.verified, true);
      const dl = getExportDownloadPath(btfMeta.sessionId);
      assert.ok(dl && fs.existsSync(dl.filePath));
      const diskBytes = fs.readFileSync(dl.filePath);
      const diskCheck = await verifyExportedBlob(new Blob([diskBytes], { type: 'image/tiff' }), 'bigtiff', W, H, dpi);
      assert.equal(diskCheck.ok, true, diskCheck.message);
    } finally {
      cancelAndDeleteExportSession(btfMeta.sessionId);
    }
  });

  it('evicts oldest LRU tiles cleanly under strict low-memory cache budget and triggers disk spill hook', () => {
    const evicted: string[] = [];
    const spilled: string[] = [];
    const cache = new LargeFormatTileCache<{ id: string }>(
      8,
      (item) => evicted.push(item.id),
      (entry) => spilled.push(entry.key)
    );
    const fourMb = 4 * 1024 * 1024;
    cache.set({ key: 'a', docId: 'doc', level: 0, worldX: 0, worldY: 0, worldW: 256, worldH: 256, bytes: fourMb, version: 1, payload: { id: 'a' } });
    cache.set({ key: 'b', docId: 'doc', level: 0, worldX: 256, worldY: 0, worldW: 256, worldH: 256, bytes: fourMb, version: 1, payload: { id: 'b' } });
    // Access 'a' so 'b' becomes LRU
    assert.ok(cache.get('a', 1));
    cache.set({ key: 'c', docId: 'doc', level: 0, worldX: 512, worldY: 0, worldW: 256, worldH: 256, bytes: fourMb, version: 1, payload: { id: 'c' } });
    assert.equal(evicted.includes('b'), true);
    assert.equal(spilled.includes('b'), true);
    assert.ok(cache.get('a', 1));
    assert.ok(cache.get('c', 1));
  });

  it('enforces 600 DPI ceiling, selectable DPI presets, and 720,000x720,000 virtual canvas dimensions', () => {
    assert.equal(MAX_SUPPORTED_DPI, 600);
    assert.deepEqual([...SELECTABLE_DPI_PRESETS], [72, 100, 150, 200, 300, 600]);
    assert.equal(clampDpi(600), 600);
    assert.equal(clampDpi(1200), 600);
    assert.equal(clampDpi(0), 72);
    assert.equal(clampDpi(0.4), 1);

    const poster300 = validateLargeFormatDocument(100, 100, 'ft', 300, 'CMYK');
    assert.equal(poster300.finalPixelWidth, 360_000);
    assert.equal(poster300.finalPixelHeight, 360_000);
    assert.equal(poster300.dpi, 300);
    assert.equal(poster300.exceedsMaxFeet, false);
    assert.equal(poster300.isClampedToMaxPx, false);
    assert.equal(poster300.workflow, 'strip-export');

    const poster600 = validateLargeFormatDocument(100, 100, 'ft', 600, 'CMYK');
    assert.equal(poster600.finalPixelWidth, 720_000);
    assert.equal(poster600.finalPixelHeight, 720_000);
    assert.equal(poster600.dpi, 600);
    assert.equal(poster600.exceedsMaxFeet, false);

    const clampedMode = resolveLargeFormatScaleMode({
      widthPx: 2000,
      heightPx: 1000,
      currentDpi: 72,
      mode: 'preserve-pixels',
      targetDpi: 900,
    });
    assert.equal(clampedMode.dpi, 600);
    assert.equal(clampedMode.widthPx, 2000);
  });

  it('supports Nearest Neighbor, Bilinear, Bicubic, and Lanczos resampling cleanly', () => {
    assert.equal(RESAMPLING_ALGORITHMS.length, 4);
    const srcW = 12;
    const srcH = 8;
    const srcData = new Uint8ClampedArray(srcW * srcH * 4);
    for (let i = 0; i < srcW * srcH; i++) {
      srcData[i * 4] = 42;
      srcData[i * 4 + 1] = 160;
      srcData[i * 4 + 2] = 225;
      srcData[i * 4 + 3] = 200;
    }

    for (const algo of ['nearest', 'bilinear', 'bicubic', 'lanczos'] as const) {
      const up = resamplePixelBuffer({ width: srcW, height: srcH, data: srcData }, 24, 16, algo);
      assert.equal(up.width, 24);
      assert.equal(up.height, 16);
      assert.equal(up.data[0], 42);
      assert.equal(up.data[1], 160);
      assert.equal(up.data[2], 225);
      assert.equal(up.data[3], 200);

      const down = resamplePixelBuffer({ width: srcW, height: srcH, data: srcData }, 6, 4, algo);
      assert.equal(down.width, 6);
      assert.equal(down.height, 4);
      assert.equal(down.data[3], 200);
    }

    const maskSrc = new Uint8ClampedArray(srcW * srcH).fill(128);
    const maskUp = resampleGrayMask(maskSrc, srcW, srcH, 24, 16, 'bilinear');
    assert.equal(maskUp.length, 24 * 16);
    assert.equal(maskUp[0], 128);
  });

  it('handles 360,000x360,000 proxy raster layers, hit testing, and headless compositing without OOM', () => {
    const W = 360_000;
    const H = 360_000;
    const proxyW = 64;
    const proxyH = 64;
    const proxyData = new Uint8ClampedArray(proxyW * proxyH * 4);
    for (let i = 0; i < proxyW * proxyH; i++) {
      proxyData[i * 4] = 200;
      proxyData[i * 4 + 1] = 80;
      proxyData[i * 4 + 2] = 40;
      proxyData[i * 4 + 3] = 255;
    }

    const proxyLayer: Layer = {
      id: 'proxy-1',
      name: 'Mega Raster Proxy',
      type: 'pixel',
      visible: true,
      opacity: 100,
      fillOpacity: 100,
      blendMode: 'normal',
      locked: false,
      lockedPixels: false,
      lockedPosition: false,
      clippingMask: false,
      parentId: null,
      styles: {},
      transform: defaultTransform(),
      pixels: { width: proxyW, height: proxyH, data: proxyData },
      logicalWidth: W,
      logicalHeight: H,
    };

    const doc = createDocumentFromDimensions('Proxy Layer Doc', W, H, 300, 'transparent', undefined, 'RGB');
    doc.layers = [proxyLayer];

    assert.deepEqual(getLayerLogicalSize(proxyLayer), { w: W, h: H });
    assert.equal(hitTestLayerAtPoint(doc, W / 2, H / 2)?.id, 'proxy-1');
    assert.equal(hitTestLayerAtPoint(doc, W + 100, H / 2), null);

    const out = compositeLayersHeadless(128, 128, [proxyLayer]);
    assert.equal(out.data.length, 128 * 128 * 4);
    assert.equal(out.data[0], 200);
    assert.equal(out.data[3], 255);
  });

  it('embeds 300 DPI metadata and PNG sRGB chunk and reports honest live engine status', async () => {
    const W = 128;
    const H = 16;
    const band0 = makePatternBand(W, 8, 0);
    const band1 = makePatternBand(W, 8, 8);
    const pngBlob = await buildStreamingPngBlobFromStrips(
      W,
      H,
      [
        { data: band0, rows: 8 },
        { data: band1, rows: 8 },
      ],
      300,
      true,
      { colorProfile: 'sRGB IEC61966-2.1' }
    );
    const bytes = new Uint8Array(await pngBlob.arrayBuffer());
    const ascii = Buffer.from(bytes.slice(0, 128)).toString('latin1');
    assert.ok(ascii.includes('sRGB'), 'PNG must embed sRGB chunk before pHYs');
    const verified = await verifyExportedBlob(pngBlob, 'png', W, H, 300);
    assert.equal(verified.ok, true, verified.message);
    assert.equal(verified.dpi, 300);

    const sessionMeta = createExportSession({
      fileName: 'Test_300DPI_Clamp',
      format: 'png',
      width: W,
      height: H,
      dpi: 600,
      rowsPerBand: 8,
      totalBands: 2,
    });
    assert.equal(sessionMeta.dpi, 300);
    cancelAndDeleteExportSession(sessionMeta.sessionId);

    const doc = createDocumentFromDimensions('Status Doc', 360_000, 360_000, 300, '#ffffff', undefined, 'CMYK');
    const status = getLargeFormatEngineStatus(doc);
    assert.equal(status.maxDpi, 600);
    assert.equal(status.exportEngine, 'Streaming');
    assert.equal(status.virtualCanvasEnabled, true);
    assert.equal(status.tiledRenderingEnabled, true);
    assert.equal(status.ramMonitoringActive, true);
  });

  it('validates 115.2 MP (12,000x9,600) and >16,384 px (20,000x4,000) format feasibility and procedural zero-RAM background fill', () => {
    const limits = detectBrowserCanvasLimits();
    assert.ok(limits.maxDim >= 8192);
    assert.ok(limits.maxPixels >= 64_000_000);

    const doc115 = createDocumentFromDimensions('Billboard 115MP', 12_000, 9_600, 300, '#ffffff', undefined, 'RGB');
    assert.equal(doc115.width, 12_000);
    assert.equal(doc115.height, 9_600);
    assert.equal(doc115.dpi, 300);
    assert.equal(doc115.layers[0]?.type, 'fill', 'Background on large doc must be procedural fill layer');
    assert.equal(doc115.layers[0]?.mask, undefined, 'Procedural fill layer must avoid upfront mask allocation');
    assert.equal(doc115.layers[0]?.pixels, undefined, 'Procedural fill layer must allocate zero raster pixels');

    const check115 = validateLargeFormatDocument(12_000, 9_600, 'px', 300, 'RGB');
    assert.equal(check115.finalPixelWidth, 12_000);
    assert.equal(check115.finalPixelHeight, 9_600);
    assert.equal(check115.virtualBgBytes, 0);
    assert.equal(check115.workflow, 'strip-export');

    // Every export format has a concrete exact-resolution export mode at 115.2 MP (with zero silent downscaling)
    for (const fmt of ['tiff', 'bigtiff', 'svg', 'pdf', 'psb', 'psd_d', 'psdl'] as const) {
      const feas = assessFormatExportFeasibility(12_000, 9_600, 300, fmt);
      assert.equal(feas.singleSupported, true, `Format ${fmt} should be supported at 12,000x9,600 via ${feas.mode}`);
    }
    const png115 = assessFormatExportFeasibility(12_000, 9_600, 300, 'png');
    assert.equal(png115.mode, 'strip-tiles');
    assert.equal(png115.singleSupported, false);
    assert.ok(png115.message.includes('ONE full-resolution'));

    const psd115 = assessFormatExportFeasibility(12_000, 9_600, 300, 'psd');
    assert.equal(psd115.mode, 'strip-tiles');
    assert.equal(psd115.singleSupported, false);
    assert.ok(psd115.message.includes('strip-rendered ImageData'));

    // >16,384 px wide document (20,000 x 4,000)
    assert.equal(assessFormatExportFeasibility(20_000, 4_000, 300, 'png').mode, 'strip-tiles');
    assert.ok(assessFormatExportFeasibility(20_000, 4_000, 300, 'jpg').message.includes('ONE full-resolution'));
    assert.ok(assessFormatExportFeasibility(20_000, 4_000, 300, 'psd').message.includes('strip-rendered ImageData'));

    // JPEG strictly enforces 65,535 px SOF0 limit, and PSD enforces 30,000 px / 250 MP limit
    assert.ok(assessFormatExportFeasibility(70_000, 2_000, 300, 'jpg').message.includes('65,535 px'));
    assert.ok(assessFormatExportFeasibility(35_000, 2_000, 300, 'psd').message.includes('30,000 px'));
  });

  it('round-trips Tag 37724 editable layers & 300 DPI through streaming TIFF and BigTIFF and preserves logical SVG bounds', async () => {
    const W = 128;
    const H = 16;
    const dpi = 300;
    const band0 = makePatternBand(W, 8, 0);
    const band1 = makePatternBand(W, 8, 8);

    const doc = createDocumentFromDimensions('Layered Stream Master', W, H, dpi, '#0f172a', undefined, 'RGB');
    doc.layers.push({
      id: 'txt-layer',
      name: 'Headline',
      type: 'text',
      visible: true,
      opacity: 100,
      fillOpacity: 100,
      blendMode: 'normal',
      locked: false,
      lockedPixels: false,
      lockedPosition: false,
      clippingMask: false,
      parentId: null,
      styles: {},
      transform: { ...defaultTransform(), x: 12, y: 4 },
      text: {
        text: '300 DPI OK',
        fontFamily: 'Inter',
        fontSize: 12,
        fontWeight: 700,
        italic: false,
        underline: false,
        strikethrough: false,
        allCaps: false,
        color: '#ffffff',
        align: 'left',
        lineHeight: 1.2,
        letterSpacing: 0,
        orientation: 'horizontal',
      },
    });
    const embeddedJson = serializeDocumentInternal(doc, false);

    // Classic streaming TIFF with embedded Tag 37724 layers
    const tiffRes = buildStreamingTiffBlobFromStrips(W, H, 8, [band0, band1], dpi, embeddedJson);
    const tiffVerify = await verifyExportedBlob(tiffRes.blob, 'tiff', W, H, dpi);
    assert.equal(tiffVerify.ok, true, tiffVerify.message);
    assert.equal(tiffVerify.dpi, dpi);

    const decodedTiff = await decodeTiffOrBigTiffFromBlob(tiffRes.blob, 'layered.tiff');
    assert.equal(decodedTiff.isBigTiff, false);
    assert.ok(decodedTiff.document, 'Streaming TIFF must restore Tag 37724 layered DocumentState');
    assert.equal(decodedTiff.document!.layers.length, 2);
    assert.equal(decodedTiff.document!.layers[1]?.type, 'text');
    assert.equal(decodedTiff.document!.dpi, dpi);

    // 64-bit streaming BigTIFF with embedded Tag 37724 layers
    const btfBlob = buildStreamingBigTiffBlobFromStrips(W, H, 8, [band0, band1], dpi, embeddedJson);
    const btfVerify = await verifyExportedBlob(btfBlob, 'bigtiff', W, H, dpi);
    assert.equal(btfVerify.ok, true, btfVerify.message);
    assert.equal(btfVerify.dpi, dpi);

    const decodedBtf = await decodeTiffOrBigTiffFromBlob(btfBlob, 'layered.btf');
    assert.equal(decodedBtf.isBigTiff, true);
    assert.ok(decodedBtf.document, 'Streaming BigTIFF must restore Tag 37724 layered DocumentState');
    assert.equal(decodedBtf.document!.layers.length, 2);
    assert.equal(decodedBtf.document!.layers[1]?.name, 'Headline');

    // SVG export uses proxy layer logicalWidth/logicalHeight without shrinking virtual coverage
    const svgDoc = createDocumentFromDimensions('Proxy SVG', 12_000, 9_600, 300, '#ffffff', undefined, 'RGB');
    svgDoc.layers.push({
      id: 'proxy-svg-layer',
      name: 'Virtual Artwork',
      type: 'pixel',
      visible: true,
      opacity: 100,
      fillOpacity: 100,
      blendMode: 'normal',
      locked: false,
      lockedPixels: false,
      lockedPosition: false,
      clippingMask: false,
      parentId: null,
      styles: {},
      transform: defaultTransform(),
      pixels: { width: 4, height: 4, data: new Uint8ClampedArray(4 * 4 * 4).fill(220) },
      logicalWidth: 12_000,
      logicalHeight: 9_600,
    });
    const svgOut = exportDocumentToSvg(svgDoc);
    assert.ok(svgOut.includes('data-dpi="300"'));
    assert.ok(svgOut.includes('width="12000" height="9600"'), 'SVG proxy layer must render at logical 12000x9600');
  });
});
