import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStreamingJpegBlobFromStrips,
  buildStreamingPngBlobFromStrips,
} from '../src/engine/streamingEncoders';
import {
  buildStreamingBigTiffBlobFromStrips,
  buildStreamingTiffBlobFromStrips,
} from '../src/engine/tiledExporter';
import {
  assessFormatExportFeasibility,
  detectBrowserCanvasLimits,
  validateLargeFormatDocument,
} from '../src/engine/largeFormatEngine';
import { exportDocumentToSvg } from '../src/engine/fileFormats';
import { defaultTransform } from '../src/engine/compositor';
import { createDocumentFromDimensions } from '../src/engine/templates';
import type { Layer } from '../src/engine/types';

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePatternStrip(width: number, rows: number, startY: number): Uint8Array {
  const buf = new Uint8Array(width * rows * 4);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      buf[idx] = (x + startY + y) & 0xff;
      buf[idx + 1] = ((x >> 2) ^ (startY + y)) & 0xff;
      buf[idx + 2] = (200 - (y * 5)) & 0xff;
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

function parsePngChunks(bytes: Uint8Array): Array<{ type: string; data: Uint8Array; crcValid: boolean }> {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) assert.equal(bytes[i], sig[i], `PNG signature byte ${i}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: Array<{ type: string; data: Uint8Array; crcValid: boolean }> = [];
  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const len = view.getUint32(pos, false);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    const storedCrc = view.getUint32(pos + 8 + len, false);
    const computedCrc = crc32(bytes.subarray(pos + 4, pos + 8 + len));
    chunks.push({ type, data, crcValid: storedCrc === computedCrc });
    pos += 12 + len;
    if (type === 'IEND') break;
  }
  return chunks;
}

describe('Streaming single-file PNG, JPEG, TIFF, BigTIFF & SVG export', () => {
  it('encodes multi-strip >16,384 px wide PNG with valid CRC32 chunks and exact 100 DPI pHYs', async () => {
    const W = 16_400;
    const H = 16;
    const dpi = 100;
    const strips = [
      { data: makePatternStrip(W, 6, 0), rows: 6 },
      { data: makePatternStrip(W, 5, 6), rows: 5 },
      { data: makePatternStrip(W, 5, 11), rows: 5 },
    ];
    const blob = await buildStreamingPngBlobFromStrips(W, H, strips, dpi, true);
    assert.equal(blob.type, 'image/png');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const chunks = parsePngChunks(bytes);

    assert.ok(chunks.length >= 4, 'Must contain IHDR, pHYs, IDAT, IEND');
    for (const ch of chunks) {
      assert.equal(ch.crcValid, true, `Chunk ${ch.type} CRC32 must be valid`);
    }

    const ihdr = chunks.find((c) => c.type === 'IHDR')!;
    const iView = new DataView(ihdr.data.buffer, ihdr.data.byteOffset, ihdr.data.byteLength);
    assert.equal(iView.getUint32(0, false), W);
    assert.equal(iView.getUint32(4, false), H);
    assert.equal(ihdr.data[8], 8); // 8-bit
    assert.equal(ihdr.data[9], 6); // RGBA

    const phys = chunks.find((c) => c.type === 'pHYs')!;
    const pView = new DataView(phys.data.buffer, phys.data.byteOffset, phys.data.byteLength);
    const expectedPpm = Math.round(dpi / 0.0254);
    assert.equal(pView.getUint32(0, false), expectedPpm);
    assert.equal(pView.getUint32(4, false), expectedPpm);
    assert.equal(phys.data[8], 1); // meters

    assert.ok(chunks.some((c) => c.type === 'IDAT'));
    assert.equal(chunks[chunks.length - 1].type, 'IEND');
  });

  it('encodes multi-strip >16,384 px wide Baseline JPEG with JFIF 100 DPI & exact SOF0 dimensions', async () => {
    const W = 16_400;
    const H = 16;
    const dpi = 100;
    const strips = [
      { data: makePatternStrip(W, 6, 0), rows: 6 },
      { data: makePatternStrip(W, 5, 6), rows: 5 },
      { data: makePatternStrip(W, 5, 11), rows: 5 },
    ];
    const blob = buildStreamingJpegBlobFromStrips(W, H, strips, 0.92, dpi);
    assert.equal(blob.type, 'image/jpeg');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    assert.equal(view.getUint16(0, false), 0xffd8, 'Must start with SOI');
    assert.equal(view.getUint16(bytes.length - 2, false), 0xffd9, 'Must end with EOI');

    // Parse markers for APP0 (JFIF) and SOF0
    let pos = 2;
    let foundApp0Dpi = false;
    let foundSof0Dims = false;
    while (pos + 4 < bytes.length) {
      const marker = view.getUint16(pos, false);
      if (marker === 0xffda || marker === 0xffd9) break;
      const segLen = view.getUint16(pos + 2, false);
      if (marker === 0xffe0 && segLen >= 16) {
        const units = bytes[pos + 11];
        const xDens = view.getUint16(pos + 12, false);
        const yDens = view.getUint16(pos + 14, false);
        assert.equal(units, 1, 'JFIF units must be DPI (1)');
        assert.equal(xDens, dpi);
        assert.equal(yDens, dpi);
        foundApp0Dpi = true;
      } else if (marker === 0xffc0 && segLen >= 17) {
        const sofH = view.getUint16(pos + 5, false);
        const sofW = view.getUint16(pos + 7, false);
        assert.equal(sofW, W);
        assert.equal(sofH, H);
        foundSof0Dims = true;
      }
      pos += 2 + segLen;
    }

    assert.equal(foundApp0Dpi, true, 'Must contain JFIF APP0 DPI segment');
    assert.equal(foundSof0Dims, true, 'Must contain SOF0 exact dimensions');
  });

  it('writes exact 100 DPI rational tags and ascending 13-tag IFD in classic TIFF and 64-bit BigTIFF', async () => {
    const W = 16_400;
    const H = 16;
    const dpi = 100;
    const stripChunks = [makePatternStrip(W, 8, 0), makePatternStrip(W, 8, 8)];

    // Classic TIFF
    const tiffRes = buildStreamingTiffBlobFromStrips(W, H, 8, stripChunks, dpi);
    assert.equal(tiffRes.upgradedToBigTiff, false);
    const tBytes = new Uint8Array(await tiffRes.blob.arrayBuffer());
    const tView = new DataView(tBytes.buffer, tBytes.byteOffset, tBytes.byteLength);
    assert.equal(tView.getUint16(2, true), 42);
    const tIfdOff = tView.getUint32(4, true);
    const tNumTags = tView.getUint16(tIfdOff, true);
    assert.equal(tNumTags, 13);
    const tTags: Record<number, number> = {};
    let prevTag = -1;
    for (let i = 0; i < tNumTags; i++) {
      const base = tIfdOff + 2 + i * 12;
      const tag = tView.getUint16(base, true);
      assert.ok(tag > prevTag, 'Classic TIFF tags must be strictly ascending');
      prevTag = tag;
      tTags[tag] = tView.getUint32(base + 8, true);
    }
    assert.equal(tTags[256], W);
    assert.equal(tTags[257], H);
    assert.equal(tTags[296], 2);
    assert.equal(tView.getUint32(tTags[282], true), dpi);
    assert.equal(tView.getUint32(tTags[282] + 4, true), 1);
    assert.equal(tView.getUint32(tTags[283], true), dpi);

    // 64-bit BigTIFF
    const btfBlob = buildStreamingBigTiffBlobFromStrips(W, H, 8, stripChunks, dpi);
    const bBytes = new Uint8Array(await btfBlob.arrayBuffer());
    const bView = new DataView(bBytes.buffer, bBytes.byteOffset, bBytes.byteLength);
    assert.equal(bView.getUint16(2, true), 43);
    const bIfdOff = Number(bView.getBigUint64(8, true));
    const bNumTags = Number(bView.getBigUint64(bIfdOff, true));
    assert.equal(bNumTags, 13);
    const bTags: Record<number, number> = {};
    let prevBTag = -1;
    for (let i = 0; i < bNumTags; i++) {
      const base = bIfdOff + 8 + i * 20;
      const tag = bView.getUint16(base, true);
      assert.ok(tag > prevBTag, 'BigTIFF tags must be strictly ascending');
      prevBTag = tag;
      bTags[tag] = Number(bView.getBigUint64(base + 12, true));
    }
    assert.equal(bTags[256], W);
    assert.equal(bTags[257], H);
    assert.equal(bTags[296], 2);
    assert.equal(bView.getUint32(bTags[282], true), dpi);
    assert.equal(bView.getUint32(bTags[282] + 4, true), 1);
    assert.equal(bView.getUint32(bTags[283], true), dpi);
  });

  it('exports SVG with exact 115.2 MP dimensions, escaped XML attributes, and multi-line tspan', () => {
    const doc = createDocumentFromDimensions('Banner 10x8ft', 12_000, 9_600, 100, '#ffffff', undefined, 'RGB');
    const txt: Layer = {
      id: 'txt-headline',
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
      transform: { ...defaultTransform(), x: 400, y: 500 },
      text: {
        text: 'Line "1" & <2>\nSecond Line',
        fontFamily: 'Arial "Black" & Sans',
        fontSize: 120,
        fontWeight: 700,
        italic: true,
        underline: true,
        strikethrough: false,
        allCaps: false,
        color: '#112233',
        align: 'center',
        lineHeight: 1.2,
        letterSpacing: 0,
        orientation: 'horizontal',
      },
    };
    doc.layers.push(txt);

    const svg = exportDocumentToSvg(doc);
    assert.ok(svg.includes('width="12000" height="9600" viewBox="0 0 12000 9600"'));
    assert.ok(svg.includes('font-family="Arial &quot;Black&quot; &amp; Sans"'));
    assert.ok(svg.includes('font-style="italic"'));
    assert.ok(svg.includes('text-decoration="underline"'));
    assert.ok(svg.includes('text-anchor="middle"'));
    assert.ok(svg.includes('<tspan x="0" dy="0">Line "1" &amp; &lt;2&gt;</tspan>'));
    assert.ok(svg.includes('<tspan x="0" dy="144">Second Line</tspan>'));
  });

  it('reports honest streaming export feasibility and safe browser canvas limit detection', () => {
    const limits = detectBrowserCanvasLimits();
    assert.equal(limits.maxDim, 16_384);
    assert.equal(limits.source, 'default');

    const v115 = validateLargeFormatDocument(10, 8, 'ft', 100, 'RGB');
    assert.equal(v115.finalPixelWidth, 12_000);
    assert.equal(v115.finalPixelHeight, 9_600);
    assert.equal(v115.megapixels, 115.2);
    assert.equal(v115.virtualBgBytes, 0);
    assert.equal(v115.singleCanvasExportSupported, false);
    assert.ok(v115.warnings.some((w) => w.includes('Streaming Strip-Based Encoding')));

    const pngFeas = assessFormatExportFeasibility(12_000, 9_600, 100, 'png');
    assert.equal(pngFeas.mode, 'strip-tiles');
    assert.equal(pngFeas.singleSupported, false);
    assert.ok(pngFeas.message.includes('ONE full-resolution'));
    assert.ok(pngFeas.message.includes('Original-Resolution Export — No Silent Downscaling'));

    const jpgFeas = assessFormatExportFeasibility(20_000, 10_000, 100, 'jpg');
    assert.equal(jpgFeas.mode, 'strip-tiles');
    assert.ok(jpgFeas.message.includes('ONE full-resolution'));

    const jpgHuge = assessFormatExportFeasibility(70_000, 10_000, 72, 'jpg');
    assert.ok(jpgHuge.message.includes('65,535 px'));

    const psdFeas = assessFormatExportFeasibility(12_000, 9_600, 100, 'psd');
    assert.equal(psdFeas.singleSupported, false);
    assert.ok(psdFeas.message.includes('.psdl'));
  });
});
