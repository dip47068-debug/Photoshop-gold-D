import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assessFormatExportFeasibility,
} from '../src/engine/largeFormatEngine';
import {
  buildStreamingTiffBlobFromStrips,
  validateExportPreFlight,
  verifyExportedBlob,
} from '../src/engine/tiledExporter';
import {
  buildStreamingPngBlobFromStrips,
} from '../src/engine/streamingEncoders';
import {
  isTauriDesktop,
  getDesktopRuntimeLabel,
  getNativeSystemTelemetry,
  clearNativeTileCache,
} from '../src/desktop/tauriBridge';

test('14,400 MP (120,000 × 120,000 px) feasibility uses Original-Resolution Export terminology and allows streaming', () => {
  const pngFeas = assessFormatExportFeasibility(120_000, 120_000, 300, 'png');
  assert.equal(pngFeas.exceedsBrowserHeapBudget, false, '14,400 MP should stay within streaming feasibility cap');
  assert.ok(
    pngFeas.message.includes('Original-Resolution Export — No Silent Downscaling'),
    `Expected updated terminology, got: ${pngFeas.message}`
  );
  assert.ok(
    !pngFeas.message.toLowerCase().includes('zero raster ram'),
    'Should not claim zero raster RAM overhead'
  );
});

test('validateExportPreFlight enforces PSD/PSB caps, JPEG warning, PDF 200 in warning, and storage headroom warning', async () => {
  const psdTooBig = await validateExportPreFlight(40_000, 40_000, 300, 'psd');
  assert.equal(psdTooBig.ok, false);
  assert.equal(psdTooBig.exceedsFormatLimit, true);
  assert.ok(psdTooBig.errors.some((e) => e.includes('30,000')));

  const psbTooBig = await validateExportPreFlight(310_000, 10_000, 300, 'psb');
  assert.equal(psbTooBig.ok, false);
  assert.ok(psbTooBig.errors.some((e) => e.includes('300,000')));

  const jpgWide = await validateExportPreFlight(70_000, 10_000, 300, 'jpg');
  assert.equal(jpgWide.ok, true);
  assert.equal(jpgWide.exceedsFormatLimit, true);
  assert.ok(jpgWide.warnings.some((w) => w.includes('65,535')));

  const pdfGiant = await validateExportPreFlight(30_000, 30_000, 72, 'pdf');
  assert.equal(pdfGiant.ok, true);
  assert.ok(pdfGiant.warnings.some((w) => w.includes('200 in')));

  const lowDisk = await validateExportPreFlight(8_000, 8_000, 300, 'png', {
    availableDiskBytesOverride: 1024,
  });
  assert.equal(lowDisk.ok, true);
  assert.ok(lowDisk.warnings.some((w) => w.toLowerCase().includes('storage headroom')));
});

test('verifyExportedBlob validates PNG alpha flag, TIFF IFD dimensions, SVG viewBox, and PDF %%EOF', async () => {
  const w = 8;
  const h = 6;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 20;
    rgba[i + 1] = 120;
    rgba[i + 2] = 220;
    rgba[i + 3] = 200;
  }

  const pngBlob = await buildStreamingPngBlobFromStrips(w, h, [{ data: rgba, rows: h }], 300, true);
  const pngCheck = await verifyExportedBlob(pngBlob, 'png', w, h, 300);
  assert.equal(pngCheck.ok, true);
  assert.equal(pngCheck.width, w);
  assert.equal(pngCheck.height, h);
  assert.equal(pngCheck.hasAlpha, true);

  const { blob: tiffBlob } = buildStreamingTiffBlobFromStrips(w, h, h, [rgba], 300);
  const tiffCheck = await verifyExportedBlob(tiffBlob, 'tiff', w, h, 300);
  assert.equal(tiffCheck.ok, true);
  assert.equal(tiffCheck.width, w);
  assert.equal(tiffCheck.height, h);
  assert.equal(tiffCheck.hasAlpha, true);

  const validSvg = new Blob(
    [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"></svg>`],
    { type: 'image/svg+xml' }
  );
  const svgCheck = await verifyExportedBlob(validSvg, 'svg', w, h, 300);
  assert.equal(svgCheck.ok, true);
  assert.ok(svgCheck.message.includes('viewBox preserved'));

  const badSvg = new Blob([`<html>not an svg</html>`], { type: 'image/svg+xml' });
  const badSvgCheck = await verifyExportedBlob(badSvg, 'svg', w, h, 300);
  assert.equal(badSvgCheck.ok, false);

  const validPdf = new Blob(['%PDF-1.7\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n'], { type: 'application/pdf' });
  const pdfCheck = await verifyExportedBlob(validPdf, 'pdf', w, h, 300);
  assert.equal(pdfCheck.ok, true);

  const badPdf = new Blob(['%PDF-1.7\ntruncated'], { type: 'application/pdf' });
  const badPdfCheck = await verifyExportedBlob(badPdf, 'pdf', w, h, 300);
  assert.equal(badPdfCheck.ok, false);
});

test('tauriBridge gracefully falls back when running outside Tauri desktop', async () => {
  assert.equal(isTauriDesktop(), false);
  assert.equal(getDesktopRuntimeLabel(), 'Web Browser');
  assert.equal(await getNativeSystemTelemetry(), null);
  assert.equal(await clearNativeTileCache(), 0);
});
