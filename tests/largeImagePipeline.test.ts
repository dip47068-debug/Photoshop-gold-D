import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePngDimensions,
  parseJpegDimensions,
  parseWebpDimensions,
  parseBmpDimensions,
  parseGifDimensions,
  parseSvgDimensions,
  parseImageDimensionsFromBlob,
  needsTiledImagePipeline,
  computeDisplayProxyDimensions,
  decodeBigTiffRegionToBuffer,
} from '../src/engine/tiledImageSource';
import {
  buildStreamingBigTiffBlobFromStrips,
  buildStreamingTiffBlobFromStrips,
} from '../src/engine/tiledExporter';
import {
  encodeBigTiff,
  parseBigTiffHeaderFromBlob,
} from '../src/engine/largeFileSystem';
import { decodeTIFF } from '../src/engine/fileFormats';
import { createDocumentFromDimensions } from '../src/engine/templates';
import { assessFormatExportFeasibility } from '../src/engine/largeFormatEngine';

test('binary header parsers read >16,384 px dimensions without canvas limits', async () => {
  // PNG IHDR: 24,000 x 18,000
  const png = new Uint8Array(29);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const pv = new DataView(png.buffer);
  pv.setUint32(8, 13, false);
  png.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  pv.setUint32(16, 24000, false);
  pv.setUint32(20, 18000, false);
  png[24] = 8;
  assert.deepEqual(parsePngDimensions(png), { width: 24000, height: 18000, format: 'png', bitsPerSample: 8 });
  const pngBlobRes = await parseImageDimensionsFromBlob(new Blob([png]), 'scan.png');
  assert.equal(pngBlobRes?.width, 24000);
  assert.equal(pngBlobRes?.height, 18000);

  // JPEG SOF0: 20,000 x 15,000
  const jpg = new Uint8Array(24);
  jpg.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 8], 0);
  const jv = new DataView(jpg.buffer);
  jv.setUint16(13, 15000, false); // height
  jv.setUint16(15, 20000, false); // width
  jpg[17] = 3; // RGB
  assert.deepEqual(parseJpegDimensions(jpg), {
    width: 20000,
    height: 15000,
    format: 'jpeg',
    bitsPerSample: 8,
    samplesPerPixel: 3,
  });

  // WebP VP8X: 30,000 x 20,000 (stored as dim - 1 in 24-bit LE)
  const webp = new Uint8Array(30);
  webp.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  webp.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  webp.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  const wm1 = 30000 - 1;
  const hm1 = 20000 - 1;
  webp[24] = wm1 & 0xff;
  webp[25] = (wm1 >> 8) & 0xff;
  webp[26] = (wm1 >> 16) & 0xff;
  webp[27] = hm1 & 0xff;
  webp[28] = (hm1 >> 8) & 0xff;
  webp[29] = (hm1 >> 16) & 0xff;
  assert.deepEqual(parseWebpDimensions(webp), { width: 30000, height: 20000, format: 'webp' });

  // BMP BITMAPINFOHEADER: 19,200 x 10,800 (negative height = top-down)
  const bmp = new Uint8Array(32);
  bmp[0] = 0x42;
  bmp[1] = 0x4d;
  const bv = new DataView(bmp.buffer);
  bv.setUint32(14, 40, true);
  bv.setInt32(18, 19200, true);
  bv.setInt32(22, -10800, true);
  bv.setUint16(28, 32, true);
  assert.deepEqual(parseBmpDimensions(bmp), { width: 19200, height: 10800, format: 'bmp', bitsPerSample: 32 });

  // GIF: 18,000 x 9,000
  const gif = new Uint8Array(10);
  gif.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0); // GIF89a
  const gv = new DataView(gif.buffer);
  gv.setUint16(6, 18000, true);
  gv.setUint16(8, 9000, true);
  assert.deepEqual(parseGifDimensions(gif), { width: 18000, height: 9000, format: 'gif' });

  // SVG: 28,000 x 12,000
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="28000px" height="12000px" viewBox="0 0 28000 12000"></svg>`;
  assert.deepEqual(parseSvgDimensions(svg), { width: 28000, height: 12000, format: 'svg' });

  // Classic TIFF LE: 22,000 x 14,000
  const tiff = new Uint8Array(8 + 2 + 2 * 12 + 4);
  tiff[0] = 0x49;
  tiff[1] = 0x49;
  const tv = new DataView(tiff.buffer);
  tv.setUint16(2, 42, true);
  tv.setUint32(4, 8, true);
  tv.setUint16(8, 2, true);
  // Tag 256 (ImageWidth)
  tv.setUint16(10, 256, true);
  tv.setUint16(12, 4, true);
  tv.setUint32(14, 1, true);
  tv.setUint32(18, 22000, true);
  // Tag 257 (ImageLength)
  tv.setUint16(22, 257, true);
  tv.setUint16(24, 4, true);
  tv.setUint32(26, 1, true);
  tv.setUint32(30, 14000, true);
  const tiffRes = await parseImageDimensionsFromBlob(new Blob([tiff]), 'huge.tiff');
  assert.deepEqual(tiffRes, { width: 22000, height: 14000, format: 'tiff', samplesPerPixel: 4 });
});

test('tiled pipeline detection and display proxy dimensions preserve aspect ratio', () => {
  assert.equal(needsTiledImagePipeline(1920, 1080, 4096), false);
  assert.equal(needsTiledImagePipeline(20000, 1000, 4096), true);
  assert.equal(needsTiledImagePipeline(4000, 4000, 4096), true); // 16 MP > 12 MP threshold

  const proxy = computeDisplayProxyDimensions(30000, 15000, 3000, 6_500_000);
  assert.ok(proxy.width <= 3000 && proxy.height <= 3000);
  assert.equal(proxy.width, proxy.height * 2);
  assert.ok(Math.abs(proxy.scale - 0.1) < 1e-6);
});

test('large-format background fills initialize cleanly without hidden corrupted black state', () => {
  const transparentDoc = createDocumentFromDimensions('Big Transparent', 20000, 12000, 72, 'transparent');
  assert.equal(transparentDoc.layers.length, 1);
  const tBg = transparentDoc.layers[0];
  assert.equal(tBg.type, 'fill');
  assert.equal(tBg.visible, true);
  assert.equal(tBg.opacity, 100);
  assert.equal(tBg.fillOpacity, 0);
  assert.equal(tBg.fill?.color, '#ffffff');

  const whiteDoc = createDocumentFromDimensions('Big White', 20000, 12000, 72, '#ffffff');
  assert.equal(whiteDoc.layers[0].type, 'fill');
  assert.equal(whiteDoc.layers[0].visible, true);
  assert.equal(whiteDoc.layers[0].fillOpacity, 100);
  assert.equal(whiteDoc.layers[0].fill?.color, '#ffffff');

  const emptyColorDoc = createDocumentFromDimensions('Big Fallback', 20000, 12000, 72, '');
  assert.equal(emptyColorDoc.layers[0].fill?.color, '#1e2024');
});

test('streaming strip-based BigTIFF and TIFF assemble exact full-resolution multi-strip files', async () => {
  const w = 64;
  const h = 48;
  const rps = 16;
  const strips: Uint8Array[] = [];
  for (let s = 0; s < 3; s++) {
    const chunk = new Uint8Array(w * rps * 4);
    for (let y = 0; y < rps; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        chunk[idx] = s * 80 + 10;
        chunk[idx + 1] = x * 3;
        chunk[idx + 2] = y * 10;
        chunk[idx + 3] = 255;
      }
    }
    strips.push(chunk);
  }

  // Streaming BigTIFF round-trip
  const btfBlob = buildStreamingBigTiffBlobFromStrips(w, h, rps, strips);
  const info = await parseBigTiffHeaderFromBlob(btfBlob);
  assert.ok(info);
  assert.equal(info.width, w);
  assert.equal(info.height, h);
  assert.equal(info.rowsPerStrip, rps);
  assert.equal(info.dataOffsets.length, 3);
  assert.equal(info.samplesPerPixel, 4);

  // Extract single sub-region from strip 1..2 without decoding full image
  const region = await decodeBigTiffRegionToBuffer(btfBlob, info, 10, 14, 12, 8);
  assert.ok(region);
  assert.equal(region.width, 12);
  assert.equal(region.height, 8);
  // Top row (y=14 -> strip 0)
  assert.equal(region.data[0], 10);
  // Row 2 (y=16 -> strip 1)
  const r2 = 2 * 12 * 4;
  assert.equal(region.data[r2], 90);

  // Streaming classic TIFF round-trip
  const tiffRes = buildStreamingTiffBlobFromStrips(w, h, rps, strips);
  assert.equal(tiffRes.upgradedToBigTiff, false);
  const tiffBytes = new Uint8Array(await tiffRes.blob.arrayBuffer());
  const decoded = decodeTIFF(tiffBytes);
  assert.equal(decoded.width, w);
  assert.equal(decoded.height, h);
  assert.equal(decoded.data[0], 10);
  assert.equal(decoded.data[(16 * w + 0) * 4], 90);
});

test('decodeBigTiffRegionToBuffer extracts exact sub-rectangle from tiled BigTIFF', async () => {
  const w = 320;
  const h = 320;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      data[i] = x % 256;
      data[i + 1] = y % 256;
      data[i + 2] = 123;
      data[i + 3] = 255;
    }
  }
  const encoded = encodeBigTiff({ width: w, height: h, data }, { tileSize: 128 });
  const blob = new Blob([new Uint8Array(encoded)], { type: 'image/tiff' });
  const info = await parseBigTiffHeaderFromBlob(blob);
  assert.ok(info && info.isTiled);

  const sub = await decodeBigTiffRegionToBuffer(blob, info, 120, 120, 20, 20);
  assert.ok(sub);
  assert.equal(sub.width, 20);
  assert.equal(sub.height, 20);
  // Check across tile boundary at (128, 128) -> local (8, 8)
  const boundaryIdx = (8 * 20 + 8) * 4;
  assert.equal(sub.data[boundaryIdx], 128);
  assert.equal(sub.data[boundaryIdx + 1], 128);
  assert.equal(sub.data[boundaryIdx + 2], 123);
  assert.equal(sub.data[boundaryIdx + 3], 255);
});

test('assessFormatExportFeasibility reflects streaming TIFF/BigTIFF and strip-tiles honestly', () => {
  const tiff = assessFormatExportFeasibility(30000, 20000, 72, 'tiff');
  assert.equal(tiff.singleSupported, true);
  assert.equal(tiff.mode, 'virtual-master');

  const bigtiff = assessFormatExportFeasibility(30000, 20000, 72, 'bigtiff');
  assert.equal(bigtiff.singleSupported, true);
  assert.equal(bigtiff.mode, 'virtual-master');

  const png = assessFormatExportFeasibility(30000, 20000, 72, 'png');
  assert.equal(png.singleSupported, false);
  assert.equal(png.mode, 'strip-tiles');
});
