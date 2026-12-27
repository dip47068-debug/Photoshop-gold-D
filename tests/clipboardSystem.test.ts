import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computePastePlacement,
  createPastedImageLayer,
  decodeDIBToPixelBuffer,
  deriveClipboardLayerName,
  detectClipboardImageMime,
  isAllowedClipboardImageUrl,
  sanitizeAndExtractImageSourcesFromHtml,
  sanitizeSvgMarkup,
} from '../src/engine/clipboard';
import { createPixelBuffer } from '../src/engine/compositor';
import { createRectSelection } from '../src/engine/selection';

test('detectClipboardImageMime identifies PNG, JPEG, WebP, GIF, BMP, TIFF, SVG, and DIB headers', () => {
  assert.equal(detectClipboardImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');
  assert.equal(detectClipboardImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(
    detectClipboardImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])),
    'image/webp'
  );
  assert.equal(detectClipboardImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), 'image/gif');
  assert.equal(detectClipboardImageMime(new Uint8Array([0x42, 0x4d, 0x00, 0x00])), 'image/bmp');
  assert.equal(detectClipboardImageMime(new Uint8Array([0x49, 0x49, 0x2a, 0x00])), 'image/tiff');
  assert.equal(detectClipboardImageMime(new TextEncoder().encode('<svg width="10" height="10"></svg>')), 'image/svg+xml');

  const dib = new Uint8Array(40);
  new DataView(dib.buffer).setUint32(0, 40, true);
  assert.equal(detectClipboardImageMime(dib), 'image/x-dib');
});

test('decodeDIBToPixelBuffer decodes 32-bit BGRA top-down Windows CF_DIB buffer accurately', () => {
  const bytes = new Uint8Array(40 + 4 * 2); // 2x1 32bpp
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, 40, true);
  dv.setInt32(4, 2, true);
  dv.setInt32(8, -1, true); // top-down
  dv.setUint16(12, 1, true);
  dv.setUint16(14, 32, true);
  dv.setUint32(16, 0, true);

  // Pixel 0: BGRA = (10, 20, 240, 200) -> RGBA (240, 20, 10, 200)
  bytes[40] = 10;
  bytes[41] = 20;
  bytes[42] = 240;
  bytes[43] = 200;
  // Pixel 1: BGRA = (255, 128, 0, 255) -> RGBA (0, 128, 255, 255)
  bytes[44] = 255;
  bytes[45] = 128;
  bytes[46] = 0;
  bytes[47] = 255;

  const decoded = decodeDIBToPixelBuffer(bytes);
  assert.equal(decoded.width, 2);
  assert.equal(decoded.height, 1);
  assert.equal(decoded.data[0], 240);
  assert.equal(decoded.data[1], 20);
  assert.equal(decoded.data[2], 10);
  assert.equal(decoded.data[3], 200);
  assert.equal(decoded.data[4], 0);
  assert.equal(decoded.data[6], 255);
});

test('sanitizeSvgMarkup, isAllowedClipboardImageUrl, and HTML image extraction block unsafe scripts', () => {
  const dirtySvg = '<svg width="50" height="50" onload="alert(1)"><script>evil()</script><rect onclick="x()" width="10" height="10"/></svg>';
  const cleanSvg = sanitizeSvgMarkup(dirtySvg);
  assert.ok(!cleanSvg.includes('<script'));
  assert.ok(!cleanSvg.includes('onload'));
  assert.ok(!cleanSvg.includes('onclick'));
  assert.ok(cleanSvg.includes('xmlns="http://www.w3.org/2000/svg"'));

  assert.equal(isAllowedClipboardImageUrl('https://example.com/photo.png'), true);
  assert.equal(isAllowedClipboardImageUrl('data:image/png;base64,AAAA'), true);
  assert.equal(isAllowedClipboardImageUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedClipboardImageUrl('file:///C:/secret.txt'), false);

  const html = '<div><img src="https://cdn.example.com/hero_banner.webp" alt="Hero Banner"><img src="javascript:evil()"></div>';
  const parsed = sanitizeAndExtractImageSourcesFromHtml(html);
  assert.equal(parsed.imageUrls.length, 1);
  assert.equal(parsed.imageUrls[0].alt, 'Hero Banner');

  assert.equal(deriveClipboardLayerName({ altText: 'Hero Banner', origin: 'html' }), 'Hero Banner');
  assert.equal(deriveClipboardLayerName({ fileName: 'C:\\Temp\\product_shot_01.png' }), 'product shot 01');
});

test('computePastePlacement & createPastedImageLayer fit oversized clipboard images cleanly and support Paste Into masks', () => {
  const exact = computePastePlacement(800, 600, 200, 100, { inPlace: true, offsetX: 45, offsetY: 60 });
  assert.equal(exact.x, 45);
  assert.equal(exact.y, 60);
  assert.equal(exact.wasScaledToFit, false);

  const oversized = computePastePlacement(1000, 500, 4000, 2000);
  assert.equal(oversized.wasScaledToFit, true);
  assert.ok(oversized.scaleX < 0.25 && oversized.scaleY < 0.25);

  const buf = createPixelBuffer(100, 80, '#22c55e');
  const sel = createRectSelection(400, 400, 50, 50, 100, 100, 'replace', null);
  const { layer } = createPastedImageLayer(buf, 400, 400, { name: 'Pasted Clip', selectionMask: sel });
  assert.equal(layer.name, 'Pasted Clip');
  assert.ok(layer.mask);
  assert.equal(layer.maskEnabled, true);
  assert.equal(layer.pixels?.width, 100);
});
