import test from 'node:test';
import assert from 'node:assert/strict';
import { readPsd, writePsd, Layer as PsdLayer } from 'ag-psd';
import { createPixelBuffer, defaultTransform } from '../src/engine/compositor';
import {
  decodeTIFF,
  decodeTIFFAllPages,
  decodeTIFFWithLayers,
  encodeTIFF,
  exportDocumentToPsd,
  importPsdBuffer,
  inspectFileForCompatibility,
  inspectPdfBytes,
} from '../src/engine/fileFormats';
import {
  detectUnicodeScripts,
  validateDocumentForExport,
  validateRoundTripCompatibility,
} from '../src/engine/psdCompatibility';
import type { DocumentState, Layer } from '../src/engine/types';

function makeMinimalIccProfile(descText: string, colorSpace = 'RGB '): Uint8Array {
  const descAscii = Array.from(descText).map((ch) => ch.charCodeAt(0));
  const tagOff = 132 + 12;
  const descBlockSize = 12 + descAscii.length + 1;
  const bytes = new Uint8Array(tagOff + descBlockSize);
  const dv = new DataView(bytes.buffer);
  const writeAscii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) bytes[off + i] = s.charCodeAt(i);
  };
  writeAscii(16, colorSpace.padEnd(4, ' ').slice(0, 4));
  dv.setUint32(128, 1, false);
  writeAscii(132, 'desc');
  dv.setUint32(136, tagOff, false);
  dv.setUint32(140, descBlockSize, false);
  writeAscii(tagOff, 'desc');
  dv.setUint32(tagOff + 8, descAscii.length + 1, false);
  bytes.set(descAscii, tagOff + 12);
  return bytes;
}

/** Build the 20-layer, 5-nested-group, 5-text (Bengali/Hindi/English), masks, clipping, adjustments, Smart Objects, vector shapes, blends & fx acceptance document. */
function makeAcceptanceDocument(): DocumentState {
  const w = 24;
  const h = 16;
  const mkPx = (hex: string) => createPixelBuffer(w, h, hex);
  const mkMask = () => {
    const m = createPixelBuffer(w, h, '#ffffff');
    m.data[0] = 0;
    m.data[1] = 0;
    m.data[2] = 0;
    return m;
  };
  const base = (overrides: Partial<Layer>): Layer => ({
    id: overrides.id!,
    name: overrides.name || overrides.id!,
    type: overrides.type || 'pixel',
    visible: overrides.visible ?? true,
    locked: overrides.locked ?? false,
    opacity: overrides.opacity ?? 100,
    fillOpacity: overrides.fillOpacity ?? 100,
    blendMode: overrides.blendMode || 'normal',
    parentId: overrides.parentId ?? null,
    clippingMask: overrides.clippingMask ?? false,
    transform: overrides.transform || defaultTransform(),
    styles: overrides.styles || {},
    ...overrides,
  });

  const layers: Layer[] = [
    // 1. Background solid fill
    base({ id: 'l01_bg', name: '01 Background Fill', type: 'fill', fill: { kind: 'solid', color: '#0f172a' } }),
    // 2. Gradient fill
    base({ id: 'l02_grad', name: '02 Gradient Wash', type: 'fill', opacity: 80, blendMode: 'overlay', fill: { kind: 'gradient', color: '#3b82f6', color2: '#ec4899', angle: 135 } }),
    // 3. Group 1 (root)
    base({ id: 'g1', name: 'G1 Master Artwork', type: 'group', opacity: 95 }),
    // 4. Group 2 (nested in G1)
    base({ id: 'g2', name: 'G2 Hero Visuals', type: 'group', parentId: 'g1' }),
    // 5. Group 3 (nested in G2)
    base({ id: 'g3', name: 'G3 Masks & Shapes', type: 'group', parentId: 'g2' }),
    // 6. Masked pixel layer
    base({ id: 'l06_mask', name: '06 Masked Photo', type: 'pixel', parentId: 'g3', pixels: mkPx('#38bdf8'), mask: mkMask(), maskEnabled: true, opacity: 90, fillOpacity: 75, blendMode: 'multiply' }),
    // 7. Clipped adjustment layer (Levels)
    base({ id: 'l07_adj_levels', name: '07 Levels Clip', type: 'adjustment', parentId: 'g3', clippingMask: true, adjustment: { type: 'levels', levelsChannel: 'rgb', levelsInBlack: 8, levelsInGamma: 1.15, levelsInWhite: 248, levelsOutBlack: 0, levelsOutWhite: 255 } }),
    // 8. Vector Shape - Rectangle
    base({ id: 'l08_rect', name: '08 Card Rect', type: 'shape', parentId: 'g3', transform: { ...defaultTransform(), x: 2, y: 2 }, shape: { kind: 'rectangle', width: 12, height: 8, fillColor: '#22c55e', fillOpacity: 100, strokeColor: '#ffffff', strokeWidth: 1, cornerRadius: 0 }, styles: { dropShadow: { enabled: true, blendMode: 'multiply', color: '#000000', opacity: 60, angle: 120, distance: 4, spread: 0, size: 6, blur: 6 } } }),
    // 9. Vector Shape - Rounded Rect
    base({ id: 'l09_rrect', name: '09 Pill Shape', type: 'shape', parentId: 'g3', transform: { ...defaultTransform(), x: 4, y: 4 }, shape: { kind: 'rounded-rect', width: 10, height: 6, fillColor: '#f59e0b', fillOpacity: 100, strokeColor: '#111827', strokeWidth: 1, cornerRadius: 2 } }),
    // 10. Vector Shape - Ellipse
    base({ id: 'l10_ellipse', name: '10 Badge Ellipse', type: 'shape', parentId: 'g2', shape: { kind: 'ellipse', width: 8, height: 8, fillColor: '#a855f7', fillOpacity: 100, strokeColor: '#fde047', strokeWidth: 1, cornerRadius: 0 } }),
    // 11. Smart Object
    base({ id: 'l11_smart', name: '11 Embedded Smart Obj', type: 'smart', parentId: 'g2', pixels: mkPx('#06b6d4'), smartSource: { originalName: 'Logo.psd', pixels: mkPx('#06b6d4'), linked: false }, styles: { outerGlow: { enabled: true, blendMode: 'screen', color: '#67e8f9', opacity: 70, size: 8, spread: 0, blur: 8 } } }),
    // 12. Adjustment - Hue/Saturation
    base({ id: 'l12_adj_hs', name: '12 Hue Sat', type: 'adjustment', parentId: 'g2', adjustment: { type: 'hue-saturation', hue: 15, saturation: 20, lightness: -5 } }),
    // 13. Group 4 (nested in G1)
    base({ id: 'g4', name: 'G4 Typography', type: 'group', parentId: 'g1' }),
    // 14. Group 5 (nested in G4)
    base({ id: 'g5', name: 'G5 Multilingual Titles', type: 'group', parentId: 'g4' }),
    // 15. Text 1 - Bengali Unicode (with scaleX/scaleY = 100 percentage!)
    base({
      id: 'l15_txt_bn',
      name: '15 Text Bengali',
      type: 'text',
      parentId: 'g5',
      blendMode: 'screen',
      transform: { ...defaultTransform(), x: 2, y: 6, rotation: 5 },
      text: { text: 'বাংলা ডিজাইন ২০২৬', fontFamily: 'NotoSansBengali-Bold', fontSize: 32, fontWeight: 700, italic: false, underline: false, scaleX: 100, scaleY: 100, letterSpacing: 0.5, lineHeight: 1.3, align: 'center', orientation: 'horizontal', color: '#facc15' },
    }),
    // 16. Text 2 - English with strikethrough, allCaps & baselineShift
    base({
      id: 'l16_txt_en',
      name: '16 Text English',
      type: 'text',
      parentId: 'g5',
      text: { text: 'Adobe Ready Poster', fontFamily: 'Inter-SemiBold', fontSize: 24, fontWeight: 600, italic: true, underline: true, strikethrough: true, allCaps: true, baselineShift: 2, scaleX: 110, scaleY: 100, letterSpacing: 1.2, lineHeight: 1.2, align: 'left', orientation: 'horizontal', color: '#ffffff' },
    }),
    // 17. Text 3 - Hindi / Devanagari Unicode
    base({
      id: 'l17_txt_hi',
      name: '17 Text Hindi',
      type: 'text',
      parentId: 'g5',
      text: { text: 'हिन्दी पोस्टर', fontFamily: 'NotoSansDevanagari-Regular', fontSize: 26, fontWeight: 400, italic: false, underline: false, letterSpacing: 0, lineHeight: 1.25, align: 'right', orientation: 'horizontal', color: '#38bdf8' },
    }),
    // 18. Text 4 - Mixed Bengali + English
    base({
      id: 'l18_txt_mix',
      name: '18 Text Bilingual',
      type: 'text',
      parentId: 'g4',
      text: { text: 'অফার Offer 50%', fontFamily: 'HindSiliguri-Bold', fontSize: 20, fontWeight: 700, italic: false, underline: false, letterSpacing: 0, lineHeight: 1.2, align: 'center', orientation: 'horizontal', color: '#fb7185' },
    }),
    // 19. Text 5 - Hidden subtitle text with stroke & color overlay fx
    base({
      id: 'l19_txt_sub',
      name: '19 Text Hidden Sub',
      type: 'text',
      parentId: 'g4',
      visible: false,
      text: { text: 'Subtitle Backup', fontFamily: 'Roboto-Regular', fontSize: 16, fontWeight: 400, italic: false, underline: false, letterSpacing: 0.4, lineHeight: 1.2, align: 'left', orientation: 'horizontal', color: '#cbd5e1' },
      styles: {
        stroke: { enabled: true, size: 2, position: 'outside', blendMode: 'normal', opacity: 100, fillType: 'gradient', color: '#ff0066', color2: '#ffcc00', angle: 90 },
        colorOverlay: { enabled: true, blendMode: 'overlay', color: '#22c55e', opacity: 45 },
      },
    }),
    // 20. Adjustment - Curves on root
    base({ id: 'l20_adj_curves', name: '20 Final Curves', type: 'adjustment', adjustment: { type: 'curves', curveChannel: 'rgb', curvePoints: [{ x: 0, y: 0 }, { x: 128, y: 145 }, { x: 255, y: 255 }] } }),
  ];

  const icc = makeMinimalIccProfile('Adobe RGB (1998)');
  return {
    id: 'doc_acceptance_20l',
    name: 'Acceptance_Master',
    width: w,
    height: h,
    dpi: 300,
    colorMode: 'RGB',
    bitDepth: 8,
    colorProfile: 'Adobe RGB (1998)',
    softProofing: false,
    iccProfileBytesBase64: Buffer.from(icc).toString('base64'),
    alphaChannelNames: ['Spot Gold'],
    layers,
    activeLayerId: 'l15_txt_bn',
    selection: null,
    lastSelection: null,
    savedSelections: [],
    paths: [],
    activePathId: null,
    guides: [{ id: 'g_v1', orientation: 'vertical', position: 12 }],
    slices: [],
    history: [],
    historyIndex: 0,
    dirty: false,
    zoom: 1,
    panX: 0,
    panY: 0,
    rotation: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeMultiPageAndSpecialTiff(): { multiPage: Uint8Array; cmyk: Uint8Array; float32: Uint8Array; grayWhiteIsZero: Uint8Array } {
  // Multi-page 2x1 RGBA TIFF (2 IFDs)
  const w = 2, h = 1;
  const p1 = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]);
  const p2 = new Uint8Array([0, 0, 255, 255, 255, 255, 0, 255]);
  const buildIfd = (stripOff: number, stripLen: number, nextOff: number, bitsOff: number, extra: { photo: number; spp: number; bps: number; sf?: number }) => {
    const numTags = extra.sf ? 9 : 8;
    const buf = new Uint8Array(2 + numTags * 12 + 4);
    const dv = new DataView(buf.buffer);
    dv.setUint16(0, numTags, true);
    let pos = 2;
    const wt = (t: number, ty: number, c: number, v: number) => {
      dv.setUint16(pos, t, true); dv.setUint16(pos + 2, ty, true); dv.setUint32(pos + 4, c, true); dv.setUint32(pos + 8, v, true); pos += 12;
    };
    wt(256, 4, 1, w);
    wt(257, 4, 1, h);
    wt(258, 3, extra.spp > 2 ? extra.spp : 1, extra.spp > 2 ? bitsOff : extra.bps);
    wt(259, 3, 1, 1);
    wt(262, 3, 1, extra.photo);
    wt(273, 4, 1, stripOff);
    wt(277, 3, 1, extra.spp);
    wt(279, 4, 1, stripLen);
    if (extra.sf) wt(339, 3, 1, extra.sf);
    dv.setUint32(pos, nextOff, true);
    return buf;
  };
  const ifd1Off = 8;
  const ifd1Size = 2 + 8 * 12 + 4;
  const ifd2Off = ifd1Off + ifd1Size;
  const bitsOff = ifd2Off + ifd1Size;
  const p1Off = bitsOff + 8;
  const p2Off = p1Off + p1.length;
  const multiPage = new Uint8Array(p2Off + p2.length);
  multiPage[0] = 0x49; multiPage[1] = 0x49;
  new DataView(multiPage.buffer).setUint16(2, 42, true);
  new DataView(multiPage.buffer).setUint32(4, ifd1Off, true);
  multiPage.set(buildIfd(p1Off, p1.length, ifd2Off, bitsOff, { photo: 2, spp: 4, bps: 8 }), ifd1Off);
  multiPage.set(buildIfd(p2Off, p2.length, 0, bitsOff, { photo: 2, spp: 4, bps: 8 }), ifd2Off);
  const bdv = new DataView(multiPage.buffer, bitsOff, 8);
  bdv.setUint16(0, 8, true); bdv.setUint16(2, 8, true); bdv.setUint16(4, 8, true); bdv.setUint16(6, 8, true);
  multiPage.set(p1, p1Off); multiPage.set(p2, p2Off);

  // CMYK 1x1 TIFF (Photometric=5, pure cyan: C=255, M=0, Y=0, K=0 => RGB 0,255,255)
  const cmykPx = new Uint8Array([255, 0, 0, 0]);
  const cmyk = new Uint8Array(8 + ifd1Size + 8 + cmykPx.length);
  cmyk[0] = 0x49; cmyk[1] = 0x49;
  new DataView(cmyk.buffer).setUint16(2, 42, true);
  new DataView(cmyk.buffer).setUint32(4, 8, true);
  cmyk.set(buildIfd(8 + ifd1Size + 8, cmykPx.length, 0, 8 + ifd1Size, { photo: 5, spp: 4, bps: 8 }), 8);
  new DataView(cmyk.buffer, 8 + ifd1Size, 8).setUint16(0, 8, true);
  cmyk.set(cmykPx, 8 + ifd1Size + 8);

  // 32-bit float RGB 1x1 TIFF (0.5, 1.0, 0.0)
  const fPx = new Uint8Array(12);
  const fdv = new DataView(fPx.buffer);
  fdv.setFloat32(0, 0.5, true); fdv.setFloat32(4, 1.0, true); fdv.setFloat32(8, 0.0, true);
  const fIfdSize = 2 + 9 * 12 + 4;
  const float32 = new Uint8Array(8 + fIfdSize + 6 + fPx.length);
  float32[0] = 0x49; float32[1] = 0x49;
  new DataView(float32.buffer).setUint16(2, 42, true);
  new DataView(float32.buffer).setUint32(4, 8, true);
  float32.set(buildIfd(8 + fIfdSize + 6, fPx.length, 0, 8 + fIfdSize, { photo: 2, spp: 3, bps: 32, sf: 3 }), 8);
  const fbdv = new DataView(float32.buffer, 8 + fIfdSize, 6);
  fbdv.setUint16(0, 32, true); fbdv.setUint16(2, 32, true); fbdv.setUint16(4, 32, true);
  float32.set(fPx, 8 + fIfdSize + 6);

  // Grayscale WhiteIsZero 1x1 TIFF (0 => white 255)
  const gPx = new Uint8Array([0]);
  const grayWhiteIsZero = new Uint8Array(8 + ifd1Size + gPx.length);
  grayWhiteIsZero[0] = 0x49; grayWhiteIsZero[1] = 0x49;
  new DataView(grayWhiteIsZero.buffer).setUint16(2, 42, true);
  new DataView(grayWhiteIsZero.buffer).setUint32(4, 8, true);
  grayWhiteIsZero.set(buildIfd(8 + ifd1Size, gPx.length, 0, 0, { photo: 0, spp: 1, bps: 8 }), 8);
  grayWhiteIsZero.set(gPx, 8 + ifd1Size);

  return { multiPage, cmyk, float32, grayWhiteIsZero };
}

test('Acceptance Test: 20 layers, 5 nested groups, 5 editable Bengali/Hindi/English text layers, masks, clipping, adjustments, shapes & fx round-trip via native PSD (NO XMP)', () => {
  const doc = makeAcceptanceDocument();
  assert.equal(doc.layers.length, 20);
  assert.equal(doc.layers.filter((l) => l.type === 'group').length, 5);
  assert.equal(doc.layers.filter((l) => l.type === 'text').length, 5);

  // Pre-export integrity check
  const validation = validateDocumentForExport(doc, 'psd', true);
  assert.equal(validation.canProceed, true);
  assert.equal(validation.isEditableFormat, true);
  assert.ok(validation.detectedScripts.includes('Bengali'));
  assert.ok(validation.detectedScripts.includes('Hindi/Devanagari'));
  assert.ok(validation.detectedScripts.includes('Latin/English'));

  // Export genuine Photoshop-native PSD with embedXmp: false
  const psdBytes = exportDocumentToPsd(doc, true, false, {
    embedXmp: false,
    exportNativeLayers: true,
    compression: 'rle',
  });
  const ab = psdBytes.buffer.slice(psdBytes.byteOffset, psdBytes.byteOffset + psdBytes.byteLength) as ArrayBuffer;

  // Verify raw PSD structure contains genuine Adobe Photoshop vectorFill/vectorMask/text transform scale (~1.0, NOT 100!)
  const rawPsd = readPsd(ab, { skipLayerImageData: true, skipCompositeImageData: true, skipThumbnail: true });
  const findRaw = (nodes: PsdLayer[] | undefined, name: string): PsdLayer | undefined => {
    for (const n of nodes || []) {
      if (n.name === name) return n;
      const found = findRaw(n.children, name);
      if (found) return found;
    }
    return undefined;
  };
  const rawBn = findRaw(rawPsd.children, '15 Text Bengali');
  assert.ok(rawBn?.text, 'Bengali text must be stored natively in PSD');
  const bnScale = Math.hypot(rawBn!.text!.transform![0], rawBn!.text!.transform![1]);
  assert.ok(bnScale > 0.9 && bnScale < 1.1, `Expected PSD text transform scale ~1.0, got ${bnScale}`);
  assert.equal(rawBn!.text!.text.replace(/\r/g, '\n'), 'বাংলা ডিজাইন ২০২৬');

  const rawRect = findRaw(rawPsd.children, '08 Card Rect');
  assert.ok(rawRect?.vectorMask && rawRect?.vectorFill, 'Shape layer must export native PSD vectorMask + vectorFill');

  const rawGrad = findRaw(rawPsd.children, '02 Gradient Wash');
  assert.ok(rawGrad?.vectorFill && rawGrad.vectorFill.type === 'solid', 'Gradient fill layer must export native PSD vectorFill');

  const rawMasked = findRaw(rawPsd.children, '06 Masked Photo');
  assert.ok(Math.abs((rawMasked?.fillOpacity ?? 1) - 0.75) < 0.02, 'fillOpacity must export natively to PSD');

  // Re-import back into Photoshop D
  const report = importPsdBuffer(ab, 'Acceptance_Master.psd', { autoCompareComposite: false, warnOnMissingFonts: false });
  assert.equal(report.compatibility?.usedLosslessXmp, false);
  const rt = report.document;
  assert.equal(rt.layers.length, 20);
  assert.equal(rt.layers.filter((l) => l.type === 'group').length, 5);
  assert.equal(rt.layers.filter((l) => l.type === 'text').length, 5);

  const rtBn = rt.layers.find((l) => l.name === '15 Text Bengali');
  assert.equal(rtBn?.text?.text, 'বাংলা ডিজাইন ২০২৬');
  assert.equal(rtBn?.text?.fontFamily, 'NotoSansBengali-Bold');
  assert.equal(rtBn?.text?.scaleX, undefined); // 100% normalized cleanly

  const rtEn = rt.layers.find((l) => l.name === '16 Text English');
  assert.equal(rtEn?.text?.strikethrough, true);
  assert.equal(rtEn?.text?.allCaps, true);
  assert.equal(rtEn?.text?.baselineShift, 2);
  assert.equal(rtEn?.text?.scaleX, 110);

  const rtHi = rt.layers.find((l) => l.name === '17 Text Hindi');
  assert.equal(rtHi?.text?.text, 'हिन्दी पोस्टर');

  const rtMasked = rt.layers.find((l) => l.name === '06 Masked Photo');
  assert.equal(rtMasked?.fillOpacity, 75);
  assert.equal(rtMasked?.opacity, 90);

  const rtSub = rt.layers.find((l) => l.name === '19 Text Hidden Sub');
  assert.equal(rtSub?.visible, false);
  assert.equal(rtSub?.styles.stroke?.fillType, 'gradient');
  assert.equal(rtSub?.styles.stroke?.color2, '#ffcc00');

  // Strict round-trip validation
  const check = validateRoundTripCompatibility(doc, rt);
  assert.equal(check.passed, true, `Round-trip differences: ${check.differences.join('; ')}`);
});

test('Reverse compatibility: empty groups, extended blend modes, ICC preservation & pre-import inspection', () => {
  const emptyGroupPsd = writePsd({
    width: 8,
    height: 8,
    children: [
      { name: 'Empty Folder', children: [] },
      { name: 'Vivid Layer', blendMode: 'vivid light', imageData: { width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4).fill(180) } as unknown as ImageData },
    ],
    imageResources: { iccProfile: makeMinimalIccProfile('Display P3') },
  });
  const inspection = inspectFileForCompatibility(emptyGroupPsd, 'FromAdobe.psd');
  assert.equal(inspection.format, 'psd');
  assert.equal(inspection.groupCount, 1);
  assert.equal(inspection.layerCount, 2);
  assert.equal(inspection.iccProfileName, 'Display P3');

  const imported = importPsdBuffer(emptyGroupPsd, 'FromAdobe.psd', { autoCompareComposite: false, warnOnMissingFonts: false });
  const grp = imported.document.layers.find((l) => l.name === 'Empty Folder');
  assert.ok(grp && grp.type === 'group', 'Empty PSD group must stay a group layer');
  const vivid = imported.document.layers.find((l) => l.name === 'Vivid Layer');
  assert.equal(vivid?.psdSourceMeta?.originalBlendMode, 'vivid light');
});

test('TIFF compatibility: ICC embedding, multi-page unflattened import, CMYK, Grayscale WhiteIsZero, and 32-bit float', () => {
  const icc = makeMinimalIccProfile('ProPhoto RGB');
  const px = createPixelBuffer(4, 4, '#22d3ee');
  const encoded = encodeTIFF(px, undefined, { dpi: 300, iccProfileBytes: icc });
  const decodedMeta = decodeTIFFAllPages(encoded);
  assert.equal(decodedMeta.meta.dpi, 300);
  assert.equal(decodedMeta.meta.iccProfileName, 'ProPhoto RGB');
  assert.ok(decodedMeta.meta.iccProfileBytes && decodedMeta.meta.iccProfileBytes.length === icc.length);

  const specials = makeMultiPageAndSpecialTiff();
  const mp = decodeTIFFWithLayers(specials.multiPage, 'ScanBundle.tiff');
  assert.ok(mp.document, 'Multi-page TIFF must return layered DocumentState, not flattened pixels');
  assert.equal(mp.document!.layers.length, 2);
  assert.equal(mp.document!.layers[0].name, 'TIFF Page 1');
  assert.equal(mp.document!.layers[1].name, 'TIFF Page 2');

  const cmykBuf = decodeTIFF(specials.cmyk);
  assert.deepEqual(Array.from(cmykBuf.data.subarray(0, 4)), [0, 255, 255, 255]); // Pure Cyan -> RGB (0,255,255)

  const f32Buf = decodeTIFF(specials.float32);
  assert.ok(Math.abs(f32Buf.data[0] - 128) <= 1);
  assert.equal(f32Buf.data[1], 255);
  assert.equal(f32Buf.data[2], 0);

  const grayBuf = decodeTIFF(specials.grayWhiteIsZero);
  assert.deepEqual(Array.from(grayBuf.data.subarray(0, 4)), [255, 255, 255, 255]); // WhiteIsZero: 0 -> white
});

test('PDF honesty & pre-export integrity guard detect flattened PDFs, Unicode scripts, and circular group cycles', () => {
  const flatPdf = new TextEncoder().encode('%PDF-1.7\n1 0 obj << /Type /Page /MediaBox [0 0 800 600] /BaseFont /Helvetica >> endobj\n%%EOF');
  const flatInfo = inspectPdfBytes(flatPdf, 'External.pdf');
  assert.equal(flatInfo.hasEditablePhotoshopDLayers, false);
  assert.equal(flatInfo.widthPt, 800);
  assert.equal(flatInfo.heightPt, 600);
  assert.equal(flatInfo.orientation, 'landscape');
  assert.ok(flatInfo.warnings[0].includes('flattened'));

  const scripts = detectUnicodeScripts('বাংলা এবং हिन्दी and English');
  assert.deepEqual(scripts.sort(), ['Bengali', 'Hindi/Devanagari', 'Latin/English'].sort());

  const broken = makeAcceptanceDocument();
  broken.layers[2].parentId = 'g2'; // g1 -> g2 -> g1 circular cycle
  const report = validateDocumentForExport(broken, 'psd', true);
  assert.equal(report.canProceed, false);
  assert.ok(report.errors.some((e) => e.includes('circular')));
});
