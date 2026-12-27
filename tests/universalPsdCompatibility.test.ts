import test from 'node:test';
import assert from 'node:assert/strict';
import { writePsd, Layer as PsdLayer } from 'ag-psd';
import { createPixelBuffer, defaultTransform } from '../src/engine/compositor';
import {
  exportDocumentToPsd,
  getExportCompatibilityWarnings,
  importPsdBuffer,
} from '../src/engine/fileFormats';
import {
  comparePixelBuffers,
  extractIccProfileSummary,
  getPsdCompatibilitySettingsFromPrefs,
  mapAdjustmentParamsToPsd,
  mapLayerStylesToPsdEffects,
  mapPsdAdjustmentToParams,
  mapPsdBlendModeToNative,
  mapPsdEffectsToLayerStyles,
  validateRoundTripCompatibility,
} from '../src/engine/psdCompatibility';
import { DEFAULT_PREFERENCES } from '../src/engine/storage';
import type { DocumentState, Layer, LayerStyles } from '../src/engine/types';

function makeMinimalIccProfile(descText: string): Uint8Array {
  const descAscii = Array.from(descText).map((ch) => ch.charCodeAt(0));
  const tagOff = 132 + 12; // 1 tag entry
  const descBlockSize = 12 + descAscii.length + 1;
  const total = tagOff + descBlockSize;
  const bytes = new Uint8Array(total);
  const dv = new DataView(bytes.buffer);
  const writeAscii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) bytes[off + i] = s.charCodeAt(i);
  };
  writeAscii(16, 'RGB ');
  dv.setUint32(128, 1, false); // tagCount = 1
  writeAscii(132, 'desc');
  dv.setUint32(136, tagOff, false);
  dv.setUint32(140, descBlockSize, false);
  writeAscii(tagOff, 'desc');
  dv.setUint32(tagOff + 8, descAscii.length + 1, false);
  bytes.set(descAscii, tagOff + 12);
  return bytes;
}

function makeComplexDoc(): DocumentState {
  const bg = createPixelBuffer(16, 12, '#1e293b');
  const fg = createPixelBuffer(16, 12, '#38bdf8');
  const mask = createPixelBuffer(16, 12, '#ffffff');
  mask.data[0] = 0;
  mask.data[1] = 0;
  mask.data[2] = 0;

  const styles: LayerStyles = {
    dropShadow: {
      enabled: true,
      blendMode: 'multiply',
      color: '#000000',
      opacity: 65,
      angle: 135,
      distance: 6,
      spread: 10,
      size: 12,
      blur: 12,
    },
    stroke: {
      enabled: true,
      size: 3,
      position: 'outside',
      blendMode: 'normal',
      opacity: 100,
      fillType: 'color',
      color: '#ff3366',
    },
    colorOverlay: {
      enabled: true,
      blendMode: 'overlay',
      color: '#22c55e',
      opacity: 40,
    },
  };

  const layers: Layer[] = [
    {
      id: 'l_bg',
      name: 'Background Plate',
      type: 'pixel',
      visible: true,
      locked: false,
      opacity: 100,
      fillOpacity: 100,
      blendMode: 'normal',
      parentId: null,
      clippingMask: false,
      transform: defaultTransform(),
      pixels: bg,
      styles: {},
    },
    {
      id: 'l_grp',
      name: 'Hero Group',
      type: 'group',
      visible: true,
      locked: false,
      opacity: 90,
      fillOpacity: 100,
      blendMode: 'normal',
      parentId: null,
      clippingMask: false,
      transform: defaultTransform(),
      styles: {},
    },
    {
      id: 'l_card',
      name: 'Card Artwork',
      type: 'pixel',
      visible: true,
      locked: false,
      opacity: 85,
      fillOpacity: 100,
      blendMode: 'multiply',
      parentId: 'l_grp',
      clippingMask: false,
      transform: defaultTransform(),
      pixels: fg,
      mask,
      maskEnabled: true,
      vectorMask: [
        { x: 0, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 },
        { x: 16, y: 0, inX: 16, inY: 0, outX: 16, outY: 0 },
        { x: 16, y: 12, inX: 16, inY: 12, outX: 16, outY: 12 },
        { x: 0, y: 12, inX: 0, inY: 12, outX: 0, outY: 12 },
      ],
      vectorMaskClosed: true,
      vectorMaskEnabled: true,
      styles,
    },
    {
      id: 'l_adj',
      name: 'Levels Boost',
      type: 'adjustment',
      visible: true,
      locked: false,
      opacity: 100,
      fillOpacity: 100,
      blendMode: 'normal',
      parentId: 'l_grp',
      clippingMask: true,
      transform: defaultTransform(),
      adjustment: {
        type: 'levels',
        levelsChannel: 'rgb',
        levelsInBlack: 10,
        levelsInGamma: 1.15,
        levelsInWhite: 245,
        levelsOutBlack: 0,
        levelsOutWhite: 255,
      },
      styles: {},
    },
    {
      id: 'l_text',
      name: 'Headline',
      type: 'text',
      visible: true,
      locked: false,
      opacity: 100,
      fillOpacity: 100,
      blendMode: 'screen',
      parentId: 'l_grp',
      clippingMask: false,
      transform: { ...defaultTransform(), x: 4, y: 8 },
      text: {
        text: 'Adobe Ready',
        fontFamily: 'CustomBrandFont-Bold',
        fontSize: 28,
        fontWeight: 700,
        italic: true,
        underline: true,
        letterSpacing: 1.4,
        lineHeight: 1.2,
        align: 'center',
        orientation: 'horizontal',
        color: '#facc15',
      },
      styles: {},
    },
  ];

  const icc = makeMinimalIccProfile('Adobe RGB (1998)');
  const iccB64 = Buffer.from(icc).toString('base64');

  return {
    id: 'doc_compat_test',
    name: 'Campaign_Master',
    width: 16,
    height: 12,
    dpi: 300,
    colorMode: 'RGB',
    bitDepth: 8,
    colorProfile: 'Adobe RGB (1998)',
    softProofing: false,
    iccProfileBytesBase64: iccB64,
    alphaChannelNames: ['Spot Gold', 'Die Cut'],
    layers,
    activeLayerId: 'l_text',
    selection: null,
    lastSelection: null,
    savedSelections: [],
    paths: [],
    activePathId: null,
    guides: [{ id: 'g1', orientation: 'vertical', position: 8 }],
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

test('Bidirectional PSD effects, adjustments, blend modes, and ICC profile parsing', () => {
  const styles: LayerStyles = {
    dropShadow: { enabled: true, blendMode: 'multiply', color: '#112233', opacity: 50, angle: 90, distance: 4, size: 8, spread: 0, blur: 8 },
    innerShadow: { enabled: true, blendMode: 'multiply', color: '#000000', opacity: 40, angle: 120, distance: 2, choke: 5, size: 6, blur: 6 },
    outerGlow: { enabled: true, blendMode: 'screen', color: '#ffff00', opacity: 75, size: 10, spread: 0, blur: 10 },
    innerGlow: { enabled: true, blendMode: 'screen', color: '#ffffff', opacity: 60, noise: 0, technique: 'softer', source: 'edge', choke: 0, size: 5 },
    stroke: { enabled: true, size: 2, position: 'outside', opacity: 100, fillType: 'color', color: '#ff0000' },
    colorOverlay: { enabled: true, blendMode: 'normal', color: '#00ff00', opacity: 50 },
  };
  const psdFx = mapLayerStylesToPsdEffects(styles);
  assert.ok(psdFx);
  const backFx = mapPsdEffectsToLayerStyles(psdFx);
  assert.equal(backFx.styles.dropShadow?.color, '#112233');
  assert.equal(backFx.styles.outerGlow?.color, '#ffff00');
  assert.equal(backFx.styles.stroke?.size, 2);
  assert.equal(backFx.styles.colorOverlay?.opacity, 50);

  const adjTypes = [
    { type: 'brightness-contrast' as const, brightness: 20, contrast: -10 },
    { type: 'levels' as const, levelsInBlack: 5, levelsInGamma: 1.2, levelsInWhite: 250, levelsOutBlack: 0, levelsOutWhite: 255 },
    { type: 'exposure' as const, exposure: 0.5, offset: 0.02, gamma: 1.1 },
    { type: 'vibrance' as const, vibrance: 30, saturation: -5 },
    { type: 'hue-saturation' as const, hue: 15, saturation: 10, lightness: -5 },
    { type: 'invert' as const },
    { type: 'posterize' as const, posterizeLevels: 6 },
    { type: 'threshold' as const, thresholdLevel: 140 },
  ];
  for (const a of adjTypes) {
    const psdAdj = mapAdjustmentParamsToPsd(a);
    assert.ok(psdAdj, `Should map ${a.type} to PSD`);
    const roundTripped = mapPsdAdjustmentToParams(psdAdj);
    assert.equal(roundTripped?.type, a.type);
  }

  assert.deepEqual(mapPsdBlendModeToNative('color dodge'), { blendMode: 'color-dodge', exact: true });
  assert.equal(mapPsdBlendModeToNative('vivid light').exact, false);

  const icc = makeMinimalIccProfile('Display P3');
  const summary = extractIccProfileSummary(icc);
  assert.equal(summary.present, true);
  assert.equal(summary.colorSpace, 'RGB');
  assert.equal(summary.description, 'Display P3');
});

test('Native Adobe Photoshop PSD round-trip WITHOUT XMP preserves groups, text, masks, vector masks, adjustments, fx, ICC, guides & alpha channels', () => {
  const doc = makeComplexDoc();
  // Export genuine Photoshop-native PSD with embedXmp: false to prove native interoperability
  const psdBytes = exportDocumentToPsd(doc, true, false, {
    embedXmp: false,
    exportNativeLayers: true,
    compression: 'rle',
  });
  assert.equal(String.fromCharCode(...psdBytes.subarray(0, 4)), '8BPS');
  assert.equal((psdBytes[4] << 8) | psdBytes[5], 1); // PSD v1

  const ab = psdBytes.buffer.slice(psdBytes.byteOffset, psdBytes.byteOffset + psdBytes.byteLength);
  const report = importPsdBuffer(ab as ArrayBuffer, 'Campaign_Master.psd', {
    preserveUnsupportedData: true,
    autoCompareComposite: false,
    warnOnMissingFonts: true,
  });

  const rt = report.document;
  assert.equal(report.compatibility?.usedLosslessXmp, false);
  assert.equal(rt.width, 16);
  assert.equal(rt.height, 12);
  assert.equal(rt.dpi, 300);
  assert.equal(rt.colorProfile, 'Adobe RGB (1998)');
  assert.ok(rt.iccProfileBytesBase64, 'ICC profile bytes should be preserved');
  assert.deepEqual(rt.alphaChannelNames, ['Spot Gold', 'Die Cut']);
  assert.equal(rt.guides.length, 1);
  assert.equal(rt.guides[0].orientation, 'vertical');
  assert.equal(rt.guides[0].position, 8);

  const group = rt.layers.find((l) => l.name === 'Hero Group');
  assert.ok(group && group.type === 'group');
  const card = rt.layers.find((l) => l.name === 'Card Artwork');
  assert.ok(card && card.parentId === group!.id);
  assert.equal(card!.blendMode, 'multiply');
  assert.ok(card!.mask, 'Raster mask should round-trip');
  assert.ok(card!.vectorMask && card!.vectorMask.length === 4, 'Vector mask should round-trip');
  assert.equal(card!.styles.dropShadow?.enabled, true);
  assert.equal(card!.styles.stroke?.color, '#ff3366');
  assert.equal(card!.styles.colorOverlay?.color, '#22c55e');

  const adj = rt.layers.find((l) => l.name === 'Levels Boost');
  assert.ok(adj && adj.type === 'adjustment' && adj.adjustment?.type === 'levels');
  assert.equal(adj!.clippingMask, true);

  const text = rt.layers.find((l) => l.name === 'Headline');
  assert.ok(text && text.type === 'text');
  assert.equal(text!.text?.text, 'Adobe Ready');
  assert.equal(text!.text?.fontFamily, 'CustomBrandFont-Bold');
  assert.equal(text!.text?.fontSize, 28);
  assert.equal(text!.text?.italic, true);
  assert.equal(text!.text?.underline, true);
  assert.equal(text!.text?.align, 'center');
  assert.equal(text!.text?.color, '#facc15');

  const validation = validateRoundTripCompatibility(doc, rt);
  assert.equal(validation.passed, true, `Round-trip differences: ${validation.differences.join('; ')}`);
});

test('Lossless XMP + PSB v2 round-trip and Smart Object / unsupported blend mode warning handling', () => {
  const doc = makeComplexDoc();
  doc.colorMode = 'Lab'; // Verify safe fallback export without throwing in ag-psd
  const psbBytes = exportDocumentToPsd(doc, true, true, {
    embedXmp: true,
    exportNativeLayers: true,
    compression: 'zip',
  });
  assert.equal(String.fromCharCode(...psbBytes.subarray(0, 4)), '8BPS');
  assert.equal((psbBytes[4] << 8) | psbBytes[5], 2); // PSB v2

  const ab = psbBytes.buffer.slice(psbBytes.byteOffset, psbBytes.byteOffset + psbBytes.byteLength);
  const report = importPsdBuffer(ab as ArrayBuffer, 'Huge_Billboard.psb', { autoCompareComposite: false });
  assert.equal(report.compatibility?.sourceFormat, 'psb');
  assert.equal(report.compatibility?.usedLosslessXmp, true);
  assert.equal(report.document.colorMode, 'Lab');
  assert.equal(report.document.layers.length, doc.layers.length);

  // Synthetic external PSD with Smart Object + extended blend mode ('vivid light')
  const imgData = { width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4).fill(200) };
  const smartGuid = '20953ddb-9391-11ec-b4f1-c15674f50bc4';
  const externalPsd: PsdLayer = {
    name: 'Smart Graphic',
    blendMode: 'vivid light',
    placedLayer: {
      id: smartGuid,
      type: 'raster',
      width: 8,
      height: 8,
      transform: [0, 0, 8, 0, 8, 8, 0, 8],
      filter: {
        enabled: true,
        validAtPosition: true,
        maskEnabled: false,
        maskLinked: false,
        maskExtendWithWhite: true,
        list: [],
      },
    },
    imageData: imgData as unknown as ImageData,
  };
  const extBuf = writePsd({ width: 8, height: 8, children: [externalPsd], imageData: imgData as unknown as ImageData });
  const extReport = importPsdBuffer(extBuf, 'External.psd', { preserveUnsupportedData: true, autoCompareComposite: false });
  const soLayer = extReport.document.layers.find((l) => l.name === 'Smart Graphic');
  assert.ok(soLayer);
  assert.equal(soLayer!.type, 'smart');
  assert.ok(soLayer!.smartSource);
  assert.equal(soLayer!.psdSourceMeta?.smartObjectId, smartGuid);
  assert.equal(soLayer!.psdSourceMeta?.originalBlendMode, 'vivid light');
  assert.ok((extReport.compatibility?.unsupportedFeatures.length ?? 0) >= 1);
});

test('Composite pixel comparison metrics and compatibility preferences defaults work accurately', () => {
  const a = createPixelBuffer(8, 8, '#3b82f6');
  const b = createPixelBuffer(8, 8, '#3b82f6');
  const exact = comparePixelBuffers(a, b);
  assert.equal(exact.rmse, 0);
  assert.equal(exact.maxDiff, 0);
  assert.equal(exact.psnrDb, Infinity);
  assert.equal(exact.withinTolerancePct, 100);

  b.data[0] = 0;
  const diff = comparePixelBuffers(a, b);
  assert.ok(diff.rmse > 0 && diff.maxDiff > 0 && diff.withinTolerancePct < 100);

  const compatPrefs = getPsdCompatibilitySettingsFromPrefs(DEFAULT_PREFERENCES);
  assert.equal(compatPrefs.preserveUnsupportedPsdData, true);
  assert.equal(compatPrefs.embedXmpProjectInPsd, true);
  assert.equal(compatPrefs.exportPsdNativeLayers, true);
  assert.equal(compatPrefs.iccProfilePolicy, 'preserve');
  assert.equal(compatPrefs.warnOnMissingFonts, true);

  const labWarnings = getExportCompatibilityWarnings({ ...makeComplexDoc(), colorMode: 'Lab' }, 'psd', true);
  assert.ok(labWarnings.some((w) => w.includes('Lab')));
});
