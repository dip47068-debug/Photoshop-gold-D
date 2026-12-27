import type {
  AdjustmentLayer,
  BezierPath,
  BlendMode as PsdBlendMode,
  Color as PsdColor,
  ColorMode as PsdColorMode,
  LayerEffectsInfo,
  LayerVectorMask,
  TextStyle,
  VectorContent,
} from 'ag-psd';
import type {
  AdjustmentParams,
  AdjustmentType,
  AnchorPoint,
  AppPreferences,
  BlendMode,
  ColorMode,
  DocumentState,
  Layer,
  LayerStyles,
  PixelBuffer,
  TextData,
} from './types';

export interface CompositeComparisonMetrics {
  width: number;
  height: number;
  mae: number; // Mean absolute channel error (0..255)
  rmse: number; // Root mean squared channel error (0..255)
  maxDiff: number; // Worst single channel difference (0..255)
  psnrDb: number; // Peak signal-to-noise ratio (Infinity if identical)
  withinTolerancePct: number; // Percentage of pixels with max channel delta <= 2
  sampleCount: number;
}

export interface UnsupportedFeatureEntry {
  layerName: string;
  feature: string;
  preservation: string;
}

export interface PsdCompatibilityReport {
  sourceFormat: 'psd' | 'psb' | 'tiff' | 'bigtiff' | 'pdf' | 'psd_d' | 'psdl';
  fileName: string;
  width: number;
  height: number;
  dpi: number;
  colorMode: ColorMode;
  bitDepth: 8 | 16 | 32;
  iccProfileName: string;
  hasEmbeddedIcc: boolean;
  layerCount: number;
  groupCount: number;
  textLayerCount: number;
  adjustmentLayerCount: number;
  smartObjectCount: number;
  maskedLayerCount: number;
  styledLayerCount: number;
  alphaChannelCount: number;
  guideCount: number;
  missingFonts: string[];
  installedFonts: string[];
  unsupportedFeatures: UnsupportedFeatureEntry[];
  warnings: string[];
  compositeMetrics?: CompositeComparisonMetrics;
  usedLosslessXmp: boolean;
}

export interface RoundTripValidationResult {
  passed: boolean;
  checkedItems: Array<{ label: string; ok: boolean; detail: string }>;
  differences: string[];
  compositeMetrics?: CompositeComparisonMetrics;
}

export interface ExportValidationCheck {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface DocumentExportValidationReport {
  format: string;
  includeLayers: boolean;
  isEditableFormat: boolean;
  canProceed: boolean;
  checks: ExportValidationCheck[];
  warnings: string[];
  errors: string[];
  detectedScripts: string[];
  layerSummary: {
    layerCount: number;
    groupCount: number;
    textLayerCount: number;
    shapeLayerCount: number;
    fillLayerCount: number;
    adjustmentLayerCount: number;
    smartObjectCount: number;
    maskedLayerCount: number;
    styledLayerCount: number;
    transparentLayerCount: number;
  };
}

export interface FileInspectionSummary {
  format: 'psd' | 'psb' | 'tiff' | 'bigtiff' | 'pdf' | 'psd_d' | 'psdl' | 'unknown';
  fileName: string;
  byteLength: number;
  width: number;
  height: number;
  dpi: number;
  colorMode: ColorMode;
  bitDepth: 8 | 16 | 32;
  iccProfileName: string;
  hasEmbeddedIcc: boolean;
  layerCount: number;
  groupCount: number;
  textLayerCount: number;
  adjustmentLayerCount: number;
  smartObjectCount: number;
  maskedLayerCount: number;
  styledLayerCount: number;
  pageCount: number;
  hasEditableLayers: boolean;
  hasSeparableObjects: boolean;
  unsupportedFeatures: UnsupportedFeatureEntry[];
  warnings: string[];
}

const SUPPORTED_BLEND_MODES = new Set<BlendMode>([
  'normal',
  'multiply',
  'screen',
  'overlay',
  'darken',
  'lighten',
  'color-dodge',
  'color-burn',
  'hard-light',
  'soft-light',
  'difference',
  'exclusion',
  'hue',
  'saturation',
  'color',
  'luminosity',
]);

export function mapPsdBlendModeToNative(mode: PsdBlendMode | string | undefined): {
  blendMode: BlendMode;
  exact: boolean;
} {
  switch (mode) {
    case undefined:
    case 'normal':
    case 'pass through':
      return { blendMode: 'normal', exact: mode !== 'pass through' };
    case 'color dodge':
      return { blendMode: 'color-dodge', exact: true };
    case 'color burn':
      return { blendMode: 'color-burn', exact: true };
    case 'hard light':
      return { blendMode: 'hard-light', exact: true };
    case 'soft light':
      return { blendMode: 'soft-light', exact: true };
    case 'linear dodge':
      return { blendMode: 'color-dodge', exact: false };
    case 'linear burn':
      return { blendMode: 'color-burn', exact: false };
    case 'darker color':
      return { blendMode: 'darken', exact: false };
    case 'lighter color':
      return { blendMode: 'lighten', exact: false };
    case 'vivid light':
    case 'linear light':
    case 'pin light':
      return { blendMode: 'hard-light', exact: false };
    case 'hard mix':
      return { blendMode: 'overlay', exact: false };
    case 'subtract':
      return { blendMode: 'difference', exact: false };
    case 'divide':
      return { blendMode: 'color-dodge', exact: false };
    case 'dissolve':
      return { blendMode: 'normal', exact: false };
    default:
      if (SUPPORTED_BLEND_MODES.has(mode as BlendMode)) {
        return { blendMode: mode as BlendMode, exact: true };
      }
      return { blendMode: 'normal', exact: false };
  }
}

export function mapNativeBlendModeToPsd(mode: BlendMode): PsdBlendMode {
  switch (mode) {
    case 'color-dodge':
      return 'color dodge';
    case 'color-burn':
      return 'color burn';
    case 'hard-light':
      return 'hard light';
    case 'soft-light':
      return 'soft light';
    default:
      return mode;
  }
}

export function mapPsdColorMode(code: PsdColorMode | number | undefined): {
  mode: ColorMode;
  exact: boolean;
  label: string;
} {
  switch (code) {
    case 1:
      return { mode: 'Grayscale', exact: true, label: 'Grayscale' };
    case 3:
    case undefined:
      return { mode: 'RGB', exact: true, label: 'RGB' };
    case 4:
      return { mode: 'CMYK', exact: true, label: 'CMYK' };
    case 9:
      return { mode: 'Lab', exact: true, label: 'Lab' };
    case 0:
      return { mode: 'Grayscale', exact: false, label: 'Bitmap' };
    case 2:
      return { mode: 'RGB', exact: false, label: 'Indexed Color' };
    case 7:
      return { mode: 'RGB', exact: false, label: 'Multichannel' };
    case 8:
      return { mode: 'Grayscale', exact: false, label: 'Duotone' };
    default:
      return { mode: 'RGB', exact: false, label: `ColorMode(${code})` };
  }
}

export function mapNativeColorModeToPsd(mode: ColorMode): PsdColorMode {
  switch (mode) {
    case 'Grayscale':
      return 1 as PsdColorMode;
    case 'CMYK':
      return 4 as PsdColorMode;
    case 'Lab':
      return 9 as PsdColorMode;
    default:
      return 3 as PsdColorMode;
  }
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toHex2(n: number): string {
  return clampByte(n).toString(16).padStart(2, '0');
}

export function psdColorToHex(color: PsdColor | undefined, fallback = '#000000'): string {
  if (!color || typeof color !== 'object') return fallback;
  if ('r' in color && 'g' in color && 'b' in color) {
    return `#${toHex2(color.r)}${toHex2(color.g)}${toHex2(color.b)}`;
  }
  if ('fr' in color && 'fg' in color && 'fb' in color) {
    return `#${toHex2(color.fr * 255)}${toHex2(color.fg * 255)}${toHex2(color.fb * 255)}`;
  }
  if ('c' in color && 'm' in color && 'y' in color && 'k' in color) {
    const c = color.c > 1 ? color.c / 100 : color.c;
    const m = color.m > 1 ? color.m / 100 : color.m;
    const y = color.y > 1 ? color.y / 100 : color.y;
    const k = color.k > 1 ? color.k / 100 : color.k;
    return `#${toHex2(255 * (1 - c) * (1 - k))}${toHex2(255 * (1 - m) * (1 - k))}${toHex2(255 * (1 - y) * (1 - k))}`;
  }
  if ('k' in color && !('c' in color)) {
    const gray = color.k > 1 ? 255 - color.k * 2.55 : 255 * (1 - color.k);
    const h = toHex2(gray);
    return `#${h}${h}${h}`;
  }
  if ('l' in color && 'a' in color && 'b' in color) {
    const L = color.l;
    const a = color.a;
    const b = color.b;
    const y = (L + 16) / 116;
    const x = a / 500 + y;
    const z = y - b / 200;
    const f = (t: number) => (t * t * t > 0.008856 ? t * t * t : (t - 16 / 116) / 7.787);
    const X = 0.95047 * f(x);
    const Y = 1.0 * f(y);
    const Z = 1.08883 * f(z);
    const gamma = (v: number) => (v > 0.0031308 ? 1.055 * Math.pow(v, 1 / 2.4) - 0.055 : 12.92 * v);
    return `#${toHex2(gamma(X * 3.2406 - Y * 1.5372 - Z * 0.4986) * 255)}${toHex2(
      gamma(-X * 0.9689 + Y * 1.8758 + Z * 0.0415) * 255
    )}${toHex2(gamma(X * 0.0557 - Y * 0.204 + Z * 1.057) * 255)}`;
  }
  return fallback;
}

export function hexToPsdColor(hex: string | undefined): { r: number; g: number; b: number } {
  const clean = (hex || '#000000').replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((ch) => ch + ch).join('') : clean.padEnd(6, '0').slice(0, 6);
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return {
    r: Number.isFinite(r) ? r : 0,
    g: Number.isFinite(g) ? g : 0,
    b: Number.isFinite(b) ? b : 0,
  };
}

export interface IccProfileSummary {
  present: boolean;
  byteLength: number;
  colorSpace: string;
  description: string;
}

export function extractIccProfileSummary(iccProfile?: Uint8Array): IccProfileSummary {
  if (!iccProfile || iccProfile.length < 132) {
    return { present: false, byteLength: 0, colorSpace: '', description: '' };
  }
  const readAscii = (start: number, len: number) => {
    let s = '';
    for (let i = start; i < start + len && i < iccProfile.length; i++) {
      const c = iccProfile[i];
      if (c >= 32 && c < 127) s += String.fromCharCode(c);
    }
    return s.trim();
  };
  const colorSpace = readAscii(16, 4);
  let description = '';
  try {
    const view = new DataView(iccProfile.buffer, iccProfile.byteOffset, iccProfile.byteLength);
    const tagCount = view.getUint32(128, false);
    const limit = Math.min(tagCount, 64);
    for (let i = 0; i < limit; i++) {
      const off = 132 + i * 12;
      if (off + 12 > iccProfile.length) break;
      const sig = readAscii(off, 4);
      if (sig === 'desc') {
        const tagOff = view.getUint32(off + 4, false);
        const tagSize = view.getUint32(off + 8, false);
        if (tagOff + 12 <= iccProfile.length && tagSize >= 12) {
          const typeSig = readAscii(tagOff, 4);
          if (typeSig === 'desc') {
            const len = view.getUint32(tagOff + 8, false);
            description = readAscii(tagOff + 12, Math.min(len, 128)).replace(/\0+$/, '').trim();
          } else if (typeSig === 'mluc' && tagOff + 28 <= iccProfile.length) {
            const strLen = view.getUint32(tagOff + 20, false);
            const strOff = tagOff + view.getUint32(tagOff + 24, false);
            if (strOff + strLen <= iccProfile.length) {
              let out = '';
              for (let k = 0; k + 1 < Math.min(strLen, 256); k += 2) {
                const code = view.getUint16(strOff + k, false);
                if (code >= 32 && code < 127) out += String.fromCharCode(code);
              }
              description = out.trim();
            }
          }
        }
        break;
      }
    }
  } catch {
    // Graceful fallback if ICC table is non-standard
  }
  return {
    present: true,
    byteLength: iccProfile.byteLength,
    colorSpace,
    description: description || `${colorSpace || 'Embedded'} ICC Profile`,
  };
}

export function mapPsdEffectsToLayerStyles(
  effects: LayerEffectsInfo | undefined
): { styles: LayerStyles; unsupported: string[] } {
  const styles: LayerStyles = {};
  const unsupported: string[] = [];
  if (!effects || effects.disabled) return { styles, unsupported };

  const ds = effects.dropShadow?.find((item) => item.enabled !== false && item.present !== false);
  if (ds) {
    styles.dropShadow = {
      enabled: true,
      blendMode: mapPsdBlendModeToNative(ds.blendMode).blendMode,
      color: psdColorToHex(ds.color, '#000000'),
      opacity: Math.round((ds.opacity ?? 0.75) * 100),
      angle: Math.round(ds.angle ?? 120),
      distance: Math.round(ds.distance?.value ?? 6),
      spread: Math.round(ds.choke?.value ?? 0),
      size: Math.round(ds.size?.value ?? 8),
      blur: Math.round(ds.size?.value ?? 8),
    };
    if ((effects.dropShadow?.length || 0) > 1) {
      unsupported.push('Multiple stacked Drop Shadows (first preserved natively)');
    }
  }

  const is = effects.innerShadow?.find((item) => item.enabled !== false && item.present !== false);
  if (is) {
    styles.innerShadow = {
      enabled: true,
      blendMode: mapPsdBlendModeToNative(is.blendMode).blendMode,
      color: psdColorToHex(is.color, '#000000'),
      opacity: Math.round((is.opacity ?? 0.75) * 100),
      angle: Math.round(is.angle ?? 120),
      distance: Math.round(is.distance?.value ?? 4),
      choke: Math.round(is.choke?.value ?? 0),
      size: Math.round(is.size?.value ?? 6),
      blur: Math.round(is.size?.value ?? 6),
    };
  }

  if (effects.outerGlow && effects.outerGlow.enabled !== false && effects.outerGlow.present !== false) {
    styles.outerGlow = {
      enabled: true,
      blendMode: mapPsdBlendModeToNative(effects.outerGlow.blendMode).blendMode,
      opacity: Math.round((effects.outerGlow.opacity ?? 0.75) * 100),
      noise: Math.round((effects.outerGlow.noise ?? 0) * 100),
      color: psdColorToHex(effects.outerGlow.color, '#ffffbe'),
      spread: Math.round(effects.outerGlow.choke?.value ?? 0),
      size: Math.round(effects.outerGlow.size?.value ?? 10),
      blur: Math.round(effects.outerGlow.size?.value ?? 10),
    };
  }

  if (effects.innerGlow && effects.innerGlow.enabled !== false && effects.innerGlow.present !== false) {
    styles.innerGlow = {
      enabled: true,
      blendMode: mapPsdBlendModeToNative(effects.innerGlow.blendMode).blendMode,
      opacity: Math.round((effects.innerGlow.opacity ?? 0.75) * 100),
      noise: Math.round((effects.innerGlow.noise ?? 0) * 100),
      color: psdColorToHex(effects.innerGlow.color, '#ffffbe'),
      technique: effects.innerGlow.technique === 'precise' ? 'precise' : 'softer',
      source: effects.innerGlow.source === 'center' ? 'center' : 'edge',
      choke: Math.round(effects.innerGlow.choke?.value ?? 0),
      size: Math.round(effects.innerGlow.size?.value ?? 8),
    };
  }

  if (effects.bevel && effects.bevel.enabled !== false && effects.bevel.present !== false) {
    const bevelStyleMap: Record<string, NonNullable<LayerStyles['bevelEmboss']>['style']> = {
      'outer bevel': 'outer-bevel',
      'inner bevel': 'inner-bevel',
      emboss: 'emboss',
      'pillow emboss': 'pillow-emboss',
      'stroke emboss': 'stroke-emboss',
    };
    const techMap: Record<string, NonNullable<LayerStyles['bevelEmboss']>['technique']> = {
      smooth: 'smooth',
      'chisel hard': 'chisel-hard',
      'chisel soft': 'chisel-soft',
    };
    styles.bevelEmboss = {
      enabled: true,
      style: bevelStyleMap[effects.bevel.style || 'inner bevel'] || 'inner-bevel',
      technique: techMap[effects.bevel.technique || 'smooth'] || 'smooth',
      depth: Math.round((effects.bevel.strength ?? 1) * 100),
      direction: effects.bevel.direction === 'down' ? 'down' : 'up',
      size: Math.round(effects.bevel.size?.value ?? 5),
      soften: Math.round(effects.bevel.soften?.value ?? 0),
      angle: Math.round(effects.bevel.angle ?? 120),
      altitude: Math.round(effects.bevel.altitude ?? 30),
      highlightMode: mapPsdBlendModeToNative(effects.bevel.highlightBlendMode).blendMode,
      highlightColor: psdColorToHex(effects.bevel.highlightColor, '#ffffff'),
      highlightOpacity: Math.round((effects.bevel.highlightOpacity ?? 0.75) * 100),
      shadowMode: mapPsdBlendModeToNative(effects.bevel.shadowBlendMode).blendMode,
      shadowColor: psdColorToHex(effects.bevel.shadowColor, '#000000'),
      shadowOpacity: Math.round((effects.bevel.shadowOpacity ?? 0.75) * 100),
    };
  }

  if (effects.satin && effects.satin.enabled !== false && effects.satin.present !== false) {
    styles.satin = {
      enabled: true,
      blendMode: mapPsdBlendModeToNative(effects.satin.blendMode).blendMode,
      color: psdColorToHex(effects.satin.color, '#000000'),
      opacity: Math.round((effects.satin.opacity ?? 0.5) * 100),
      angle: Math.round(effects.satin.angle ?? 19),
      distance: Math.round(effects.satin.distance?.value ?? 11),
      size: Math.round(effects.satin.size?.value ?? 14),
      invert: Boolean(effects.satin.invert),
    };
  }

  const sf = effects.solidFill?.find((item) => item.enabled !== false && item.present !== false);
  if (sf) {
    styles.colorOverlay = {
      enabled: true,
      blendMode: mapPsdBlendModeToNative(sf.blendMode).blendMode,
      color: psdColorToHex(sf.color, '#ff0000'),
      opacity: Math.round((sf.opacity ?? 1) * 100),
    };
  }

  const go = effects.gradientOverlay?.find((item) => item.enabled !== false && item.present !== false);
  if (go) {
    let color1 = '#000000';
    let color2 = '#ffffff';
    if (go.gradient && go.gradient.type === 'solid' && go.gradient.colorStops.length >= 2) {
      color1 = psdColorToHex(go.gradient.colorStops[0].color, '#000000');
      color2 = psdColorToHex(go.gradient.colorStops[go.gradient.colorStops.length - 1].color, '#ffffff');
    } else if (go.gradient?.type === 'noise') {
      unsupported.push('Noise Gradient Overlay (approximated as solid two-stop gradient)');
    }
    const styleMap: Record<string, NonNullable<LayerStyles['gradientOverlay']>['style']> = {
      linear: 'linear',
      radial: 'radial',
      angle: 'angle',
      reflected: 'reflected',
      diamond: 'diamond',
    };
    styles.gradientOverlay = {
      enabled: true,
      blendMode: mapPsdBlendModeToNative(go.blendMode).blendMode,
      opacity: Math.round((go.opacity ?? 1) * 100),
      color1,
      color2,
      style: styleMap[go.type || 'linear'] || 'linear',
      angle: Math.round(go.angle ?? 90),
      scale: Math.round((go.scale ?? 1) * 100),
      reverse: Boolean(go.reverse),
    };
  }

  const st = effects.stroke?.find((item) => item.enabled !== false && item.present !== false);
  if (st) {
    let color2: string | undefined;
    if (st.fillType === 'gradient' && st.gradient?.type === 'solid' && st.gradient.colorStops.length >= 2) {
      color2 = psdColorToHex(st.gradient.colorStops[st.gradient.colorStops.length - 1].color, '#ffffff');
    }
    styles.stroke = {
      enabled: true,
      size: Math.round(st.size?.value ?? 3),
      position: st.position || 'outside',
      blendMode: mapPsdBlendModeToNative(st.blendMode).blendMode,
      opacity: Math.round((st.opacity ?? 1) * 100),
      fillType: st.fillType || 'color',
      color: psdColorToHex(st.color, '#000000'),
      color2,
    };
  }

  if (effects.patternOverlay) {
    const po = Array.isArray(effects.patternOverlay)
      ? effects.patternOverlay.find((item) => item.enabled !== false && item.present !== false)
      : effects.patternOverlay.enabled !== false && effects.patternOverlay.present !== false
      ? effects.patternOverlay
      : undefined;
    if (po) {
      styles.patternOverlay = {
        enabled: true,
        blendMode: mapPsdBlendModeToNative(po.blendMode).blendMode,
        opacity: Math.round((po.opacity ?? 1) * 100),
        pattern: 'grid',
        scale: Math.round((po.scale ?? 1) * 100),
      };
      unsupported.push('Custom Pattern Overlay bitmap (preserved with studio grid fallback)');
    }
  }

  return { styles, unsupported };
}

export function mapLayerStylesToPsdEffects(styles: LayerStyles | undefined): LayerEffectsInfo | undefined {
  if (!styles) return undefined;
  const effects: LayerEffectsInfo = {};
  let hasAny = false;

  if (styles.dropShadow?.enabled) {
    hasAny = true;
    effects.dropShadow = [
      {
        present: true,
        showInDialog: true,
        enabled: true,
        blendMode: mapNativeBlendModeToPsd(styles.dropShadow.blendMode || 'multiply'),
        color: hexToPsdColor(styles.dropShadow.color),
        opacity: Math.max(0, Math.min(1, styles.dropShadow.opacity / 100)),
        angle: styles.dropShadow.angle,
        distance: { units: 'Pixels', value: styles.dropShadow.distance },
        choke: { units: 'Pixels', value: styles.dropShadow.spread ?? 0 },
        size: { units: 'Pixels', value: styles.dropShadow.size ?? styles.dropShadow.blur ?? 8 },
        useGlobalLight: false,
      },
    ];
  }

  if (styles.innerShadow?.enabled) {
    hasAny = true;
    effects.innerShadow = [
      {
        present: true,
        showInDialog: true,
        enabled: true,
        blendMode: mapNativeBlendModeToPsd(styles.innerShadow.blendMode || 'multiply'),
        color: hexToPsdColor(styles.innerShadow.color),
        opacity: Math.max(0, Math.min(1, styles.innerShadow.opacity / 100)),
        angle: styles.innerShadow.angle ?? 120,
        distance: { units: 'Pixels', value: styles.innerShadow.distance },
        choke: { units: 'Pixels', value: styles.innerShadow.choke ?? 0 },
        size: { units: 'Pixels', value: styles.innerShadow.size ?? styles.innerShadow.blur ?? 6 },
        useGlobalLight: false,
      },
    ];
  }

  if (styles.outerGlow?.enabled) {
    hasAny = true;
    effects.outerGlow = {
      present: true,
      showInDialog: true,
      enabled: true,
      blendMode: mapNativeBlendModeToPsd(styles.outerGlow.blendMode || 'screen'),
      color: hexToPsdColor(styles.outerGlow.color),
      opacity: Math.max(0, Math.min(1, styles.outerGlow.opacity / 100)),
      noise: (styles.outerGlow.noise ?? 0) / 100,
      choke: { units: 'Pixels', value: styles.outerGlow.spread ?? 0 },
      size: { units: 'Pixels', value: styles.outerGlow.size ?? styles.outerGlow.blur ?? 10 },
    };
  }

  if (styles.innerGlow?.enabled) {
    hasAny = true;
    effects.innerGlow = {
      present: true,
      showInDialog: true,
      enabled: true,
      blendMode: mapNativeBlendModeToPsd(styles.innerGlow.blendMode || 'screen'),
      color: hexToPsdColor(styles.innerGlow.color),
      opacity: Math.max(0, Math.min(1, styles.innerGlow.opacity / 100)),
      noise: (styles.innerGlow.noise ?? 0) / 100,
      technique: styles.innerGlow.technique,
      source: styles.innerGlow.source,
      choke: { units: 'Pixels', value: styles.innerGlow.choke ?? 0 },
      size: { units: 'Pixels', value: styles.innerGlow.size ?? 8 },
    };
  }

  if (styles.bevelEmboss?.enabled) {
    hasAny = true;
    const styleRev: Record<string, 'outer bevel' | 'inner bevel' | 'emboss' | 'pillow emboss' | 'stroke emboss'> = {
      'outer-bevel': 'outer bevel',
      'inner-bevel': 'inner bevel',
      emboss: 'emboss',
      'pillow-emboss': 'pillow emboss',
      'stroke-emboss': 'stroke emboss',
    };
    const techRev: Record<string, 'smooth' | 'chisel hard' | 'chisel soft'> = {
      smooth: 'smooth',
      'chisel-hard': 'chisel hard',
      'chisel-soft': 'chisel soft',
    };
    effects.bevel = {
      present: true,
      showInDialog: true,
      enabled: true,
      style: styleRev[styles.bevelEmboss.style] || 'inner bevel',
      technique: techRev[styles.bevelEmboss.technique] || 'smooth',
      strength: styles.bevelEmboss.depth / 100,
      direction: styles.bevelEmboss.direction,
      size: { units: 'Pixels', value: styles.bevelEmboss.size },
      soften: { units: 'Pixels', value: styles.bevelEmboss.soften },
      angle: styles.bevelEmboss.angle,
      altitude: styles.bevelEmboss.altitude,
      highlightBlendMode: mapNativeBlendModeToPsd(styles.bevelEmboss.highlightMode),
      highlightColor: hexToPsdColor(styles.bevelEmboss.highlightColor),
      highlightOpacity: Math.max(0, Math.min(1, styles.bevelEmboss.highlightOpacity / 100)),
      shadowBlendMode: mapNativeBlendModeToPsd(styles.bevelEmboss.shadowMode),
      shadowColor: hexToPsdColor(styles.bevelEmboss.shadowColor),
      shadowOpacity: Math.max(0, Math.min(1, styles.bevelEmboss.shadowOpacity / 100)),
    };
  }

  if (styles.satin?.enabled) {
    hasAny = true;
    effects.satin = {
      present: true,
      showInDialog: true,
      enabled: true,
      blendMode: mapNativeBlendModeToPsd(styles.satin.blendMode),
      color: hexToPsdColor(styles.satin.color),
      opacity: Math.max(0, Math.min(1, styles.satin.opacity / 100)),
      angle: styles.satin.angle,
      distance: { units: 'Pixels', value: styles.satin.distance },
      size: { units: 'Pixels', value: styles.satin.size },
      invert: styles.satin.invert,
    };
  }

  if (styles.colorOverlay?.enabled) {
    hasAny = true;
    effects.solidFill = [
      {
        present: true,
        showInDialog: true,
        enabled: true,
        blendMode: mapNativeBlendModeToPsd(styles.colorOverlay.blendMode),
        color: hexToPsdColor(styles.colorOverlay.color),
        opacity: Math.max(0, Math.min(1, styles.colorOverlay.opacity / 100)),
      },
    ];
  }

  if (styles.gradientOverlay?.enabled) {
    hasAny = true;
    effects.gradientOverlay = [
      {
        present: true,
        showInDialog: true,
        enabled: true,
        blendMode: mapNativeBlendModeToPsd(styles.gradientOverlay.blendMode),
        opacity: Math.max(0, Math.min(1, styles.gradientOverlay.opacity / 100)),
        type: styles.gradientOverlay.style,
        angle: styles.gradientOverlay.angle,
        scale: styles.gradientOverlay.scale / 100,
        reverse: styles.gradientOverlay.reverse,
        gradient: {
          name: 'Custom',
          type: 'solid',
          colorStops: [
            { color: hexToPsdColor(styles.gradientOverlay.color1), location: 0, midpoint: 0.5 },
            { color: hexToPsdColor(styles.gradientOverlay.color2), location: 1, midpoint: 0.5 },
          ],
          opacityStops: [
            { opacity: 1, location: 0, midpoint: 0.5 },
            { opacity: 1, location: 1, midpoint: 0.5 },
          ],
        },
      },
    ];
  }

  if (styles.stroke?.enabled) {
    hasAny = true;
    effects.stroke = [
      {
        present: true,
        showInDialog: true,
        enabled: true,
        size: { units: 'Pixels', value: styles.stroke.size },
        position: styles.stroke.position,
        fillType: styles.stroke.fillType || 'color',
        blendMode: mapNativeBlendModeToPsd(styles.stroke.blendMode || 'normal'),
        opacity: Math.max(0, Math.min(1, styles.stroke.opacity / 100)),
        color: hexToPsdColor(styles.stroke.color),
        ...(styles.stroke.fillType === 'gradient' && styles.stroke.color2
          ? {
              angle: styles.stroke.angle ?? 90,
              gradient: {
                name: 'Stroke Gradient',
                type: 'solid',
                colorStops: [
                  { color: hexToPsdColor(styles.stroke.color), location: 0, midpoint: 0.5 },
                  { color: hexToPsdColor(styles.stroke.color2), location: 1, midpoint: 0.5 },
                ],
                opacityStops: [
                  { opacity: 1, location: 0, midpoint: 0.5 },
                  { opacity: 1, location: 1, midpoint: 0.5 },
                ],
              },
            }
          : {}),
      },
    ];
  }

  return hasAny ? effects : undefined;
}

export function mapPsdAdjustmentToParams(adj: AdjustmentLayer | undefined): AdjustmentParams | null {
  if (!adj) return null;
  switch (adj.type) {
    case 'brightness/contrast':
      return {
        type: 'brightness-contrast',
        brightness: adj.brightness ?? 0,
        contrast: adj.contrast ?? 0,
        useLegacy: Boolean(adj.useLegacy),
      };
    case 'levels': {
      const ch = adj.channels?.[0];
      return {
        type: 'levels',
        levelsChannel: 'rgb',
        levelsInBlack: ch?.shadowInput ?? 0,
        levelsInGamma: ch?.midtoneInput ?? 1,
        levelsInWhite: ch?.highlightInput ?? 255,
        levelsOutBlack: ch?.shadowOutput ?? 0,
        levelsOutWhite: ch?.highlightOutput ?? 255,
      };
    }
    case 'curves': {
      const pts = adj.channels?.[0];
      return {
        type: 'curves',
        curveChannel: 'rgb',
        curvePoints: pts && pts.length >= 2 ? pts.map((p) => ({ x: p.input, y: p.output })) : [{ x: 0, y: 0 }, { x: 255, y: 255 }],
      };
    }
    case 'exposure':
      return {
        type: 'exposure',
        exposure: adj.exposure ?? 0,
        offset: adj.offset ?? 0,
        gamma: adj.gamma ?? 1,
      };
    case 'vibrance':
      return {
        type: 'vibrance',
        vibrance: adj.vibrance ?? 0,
        saturation: adj.saturation ?? 0,
      };
    case 'hue/saturation':
      return {
        type: 'hue-saturation',
        hueTarget: 'master',
        hue: adj.colorize ? adj.colorization?.hue ?? 0 : adj.master?.hue ?? 0,
        saturation: adj.colorize ? adj.colorization?.saturation ?? 25 : adj.master?.saturation ?? 0,
        lightness: adj.colorize ? adj.colorization?.lightness ?? 0 : adj.master?.lightness ?? 0,
        colorize: Boolean(adj.colorize),
      };
    case 'color balance':
      return {
        type: 'color-balance',
        balanceShadows: adj.shadows ? [adj.shadows.cyanRed, adj.shadows.magentaGreen, adj.shadows.yellowBlue] : [0, 0, 0],
        balanceMidtones: adj.midtones ? [adj.midtones.cyanRed, adj.midtones.magentaGreen, adj.midtones.yellowBlue] : [0, 0, 0],
        balanceHighlights: adj.highlights ? [adj.highlights.cyanRed, adj.highlights.magentaGreen, adj.highlights.yellowBlue] : [0, 0, 0],
        balancePreserveLum: adj.preserveLuminosity !== false,
      };
    case 'black & white':
      return {
        type: 'black-white',
        bwWeights: [adj.reds ?? 40, adj.greens ?? 40, adj.blues ?? 20],
        bwTintEnabled: Boolean(adj.useTint),
        bwTintColor: psdColorToHex(adj.tintColor, '#e5d3b3'),
      };
    case 'photo filter':
      return {
        type: 'photo-filter',
        photoFilterColor: psdColorToHex(adj.color, '#ec8a00'),
        photoFilterDensity: adj.density ?? 25,
        photoFilterPreserveLum: adj.preserveLuminosity !== false,
      };
    case 'channel mixer':
      return {
        type: 'channel-mixer',
        channelMixerMono: Boolean(adj.monochrome),
        channelMixerR: adj.red ? [adj.red.red, adj.red.green, adj.red.blue] : [100, 0, 0],
        channelMixerG: adj.green ? [adj.green.red, adj.green.green, adj.green.blue] : [0, 100, 0],
        channelMixerB: adj.blue ? [adj.blue.red, adj.blue.green, adj.blue.blue] : [0, 0, 100],
      };
    case 'color lookup':
      return {
        type: 'color-lookup',
        lutPreset: 'none',
      };
    case 'invert':
      return { type: 'invert' };
    case 'posterize':
      return { type: 'posterize', posterizeLevels: adj.levels ?? 4 };
    case 'threshold':
      return { type: 'threshold', thresholdLevel: adj.level ?? 128 };
    case 'gradient map': {
      const stops = adj.colorStops || [];
      return {
        type: 'gradient-map',
        gradientStart: stops[0] ? psdColorToHex(stops[0].color, '#000000') : '#000000',
        gradientEnd: stops.length >= 2 ? psdColorToHex(stops[stops.length - 1].color, '#ffffff') : '#ffffff',
        gradientReverse: Boolean(adj.reverse),
      };
    }
    case 'selective color':
      return {
        type: 'selective-color',
        selectiveTarget: 'reds',
        selectiveCyan: adj.reds?.c ?? 0,
        selectiveMagenta: adj.reds?.m ?? 0,
        selectiveYellow: adj.reds?.y ?? 0,
        selectiveBlack: adj.reds?.k ?? 0,
      };
    default:
      return null;
  }
}

export function mapAdjustmentParamsToPsd(adj: AdjustmentParams | undefined): AdjustmentLayer | undefined {
  if (!adj) return undefined;
  const typeMap: Partial<Record<AdjustmentType, () => AdjustmentLayer | undefined>> = {
    'brightness-contrast': () => ({
      type: 'brightness/contrast',
      brightness: adj.brightness ?? 0,
      contrast: adj.contrast ?? 0,
      useLegacy: Boolean(adj.useLegacy),
    }),
    levels: () => ({
      type: 'levels',
      channels: [
        {
          shadowInput: adj.levelsInBlack ?? 0,
          midtoneInput: adj.levelsInGamma ?? 1,
          highlightInput: adj.levelsInWhite ?? 255,
          shadowOutput: adj.levelsOutBlack ?? 0,
          highlightOutput: adj.levelsOutWhite ?? 255,
        },
      ],
    }),
    curves: () => ({
      type: 'curves',
      channels: [
        (adj.curvePoints && adj.curvePoints.length >= 2
          ? adj.curvePoints
          : [{ x: 0, y: 0 }, { x: 255, y: 255 }]
        ).map((p) => ({ input: p.x, output: p.y })),
      ],
    }),
    exposure: () => ({
      type: 'exposure',
      exposure: adj.exposure ?? 0,
      offset: adj.offset ?? 0,
      gamma: adj.gamma ?? 1,
    }),
    vibrance: () => ({
      type: 'vibrance',
      vibrance: adj.vibrance ?? 0,
      saturation: adj.saturation ?? 0,
    }),
    'hue-saturation': () => ({
      type: 'hue/saturation',
      colorize: Boolean(adj.colorize),
      master: {
        hue: adj.hue ?? 0,
        saturation: adj.saturation ?? 0,
        lightness: adj.lightness ?? 0,
      },
      ...(adj.colorize
        ? {
            colorization: {
              hue: adj.hue ?? 0,
              saturation: adj.saturation ?? 25,
              lightness: adj.lightness ?? 0,
            },
          }
        : {}),
    }),
    'color-balance': () => ({
      type: 'color balance',
      shadows: {
        cyanRed: adj.balanceShadows?.[0] ?? 0,
        magentaGreen: adj.balanceShadows?.[1] ?? 0,
        yellowBlue: adj.balanceShadows?.[2] ?? 0,
      },
      midtones: {
        cyanRed: adj.balanceMidtones?.[0] ?? 0,
        magentaGreen: adj.balanceMidtones?.[1] ?? 0,
        yellowBlue: adj.balanceMidtones?.[2] ?? 0,
      },
      highlights: {
        cyanRed: adj.balanceHighlights?.[0] ?? 0,
        magentaGreen: adj.balanceHighlights?.[1] ?? 0,
        yellowBlue: adj.balanceHighlights?.[2] ?? 0,
      },
      preserveLuminosity: adj.balancePreserveLum !== false,
    }),
    'black-white': () => ({
      type: 'black & white',
      reds: adj.bwWeights?.[0] ?? 40,
      yellows: 60,
      greens: adj.bwWeights?.[1] ?? 40,
      cyans: 60,
      blues: adj.bwWeights?.[2] ?? 20,
      magentas: 80,
      useTint: Boolean(adj.bwTintEnabled),
      tintColor: hexToPsdColor(adj.bwTintColor || '#e5d3b3'),
    }),
    'photo-filter': () => ({
      type: 'photo filter',
      color: hexToPsdColor(adj.photoFilterColor || '#ec8a00'),
      density: adj.photoFilterDensity ?? 25,
      preserveLuminosity: adj.photoFilterPreserveLum !== false,
    }),
    'channel-mixer': () => ({
      type: 'channel mixer',
      monochrome: Boolean(adj.channelMixerMono),
      red: {
        red: adj.channelMixerR?.[0] ?? 100,
        green: adj.channelMixerR?.[1] ?? 0,
        blue: adj.channelMixerR?.[2] ?? 0,
        constant: 0,
      },
      green: {
        red: adj.channelMixerG?.[0] ?? 0,
        green: adj.channelMixerG?.[1] ?? 100,
        blue: adj.channelMixerG?.[2] ?? 0,
        constant: 0,
      },
      blue: {
        red: adj.channelMixerB?.[0] ?? 0,
        green: adj.channelMixerB?.[1] ?? 0,
        blue: adj.channelMixerB?.[2] ?? 100,
        constant: 0,
      },
    }),
    invert: () => ({ type: 'invert' }),
    posterize: () => ({ type: 'posterize', levels: adj.posterizeLevels ?? 4 }),
    threshold: () => ({ type: 'threshold', level: adj.thresholdLevel ?? 128 }),
    'gradient-map': () => ({
      type: 'gradient map',
      gradientType: 'solid',
      reverse: Boolean(adj.gradientReverse),
      colorStops: [
        { color: hexToPsdColor(adj.gradientStart || '#000000'), location: 0, midpoint: 0.5 },
        { color: hexToPsdColor(adj.gradientEnd || '#ffffff'), location: 1, midpoint: 0.5 },
      ],
      opacityStops: [
        { opacity: 1, location: 0, midpoint: 0.5 },
        { opacity: 1, location: 1, midpoint: 0.5 },
      ],
    }),
    'selective-color': () => ({
      type: 'selective color',
      mode: 'relative',
      reds: {
        c: adj.selectiveCyan ?? 0,
        m: adj.selectiveMagenta ?? 0,
        y: adj.selectiveYellow ?? 0,
        k: adj.selectiveBlack ?? 0,
      },
    }),
  };
  return typeMap[adj.type]?.();
}

export function mapPsdVectorMaskToAnchors(
  vectorMask: LayerVectorMask | undefined,
  docWidth: number,
  docHeight: number
): { points: AnchorPoint[]; closed: boolean; inverted: boolean; enabled: boolean } | null {
  if (!vectorMask || !vectorMask.paths || vectorMask.paths.length === 0) return null;
  const first = vectorMask.paths[0];
  if (!first || !first.knots || first.knots.length === 0) return null;
  const points: AnchorPoint[] = first.knots.map((k) => {
    const pts = k.points; // [inX, inY, anchorX, anchorY, outX, outY] in normalized or doc units
    const looksNorm = pts.every((v) => v >= -2 && v <= 2);
    const sx = looksNorm ? docWidth : 1;
    const sy = looksNorm ? docHeight : 1;
    return {
      x: pts[2] * sx,
      y: pts[3] * sy,
      inX: pts[0] * sx,
      inY: pts[1] * sy,
      outX: pts[4] * sx,
      outY: pts[5] * sy,
    };
  });
  return {
    points,
    closed: first.open === false,
    inverted: Boolean(vectorMask.invert),
    enabled: !vectorMask.disable,
  };
}

export function mapAnchorsToPsdVectorMask(
  anchors: AnchorPoint[] | undefined,
  docWidth: number,
  docHeight: number,
  closed = true,
  inverted = false,
  enabled = true
): LayerVectorMask | undefined {
  if (!anchors || anchors.length < 2) return undefined;
  const safeW = Math.max(1, docWidth);
  const safeH = Math.max(1, docHeight);
  const bezierPath: BezierPath = {
    open: !closed,
    operation: 'combine',
    fillRule: 'non-zero',
    knots: anchors.map((a) => ({
      linked: !a.handlesBroken && a.pointType === 'smooth',
      points: [
        (a.inX ?? a.x) / safeW,
        (a.inY ?? a.y) / safeH,
        a.x / safeW,
        a.y / safeH,
        (a.outX ?? a.x) / safeW,
        (a.outY ?? a.y) / safeH,
      ],
    })),
  };
  return {
    paths: [bezierPath],
    invert: inverted,
    disable: !enabled,
  };
}

/** Generate a genuine Adobe Photoshop vectorMask for a native Photoshop D shape layer. */
export function buildPsdVectorMaskForShape(
  layer: Layer,
  docWidth: number,
  docHeight: number
): LayerVectorMask | undefined {
  if (layer.vectorMask && layer.vectorMask.length >= 2) {
    return mapAnchorsToPsdVectorMask(
      layer.vectorMask,
      docWidth,
      docHeight,
      layer.vectorMaskClosed !== false,
      Boolean(layer.vectorMaskInverted),
      layer.vectorMaskEnabled !== false
    );
  }
  const s = layer.shape;
  if (!s) return undefined;
  const tx = layer.transform?.x ?? 0;
  const ty = layer.transform?.y ?? 0;
  const sx = layer.transform?.scaleX ?? 1;
  const sy = layer.transform?.scaleY ?? 1;
  const rotRad = ((layer.transform?.rotation ?? 0) * Math.PI) / 180;
  const cosR = Math.cos(rotRad);
  const sinR = Math.sin(rotRad);
  const toDoc = (px: number, py: number) => {
    const lx = px * sx;
    const ly = py * sy;
    return {
      x: tx + lx * cosR - ly * sinR,
      y: ty + lx * sinR + ly * cosR,
    };
  };

  if (s.points && s.points.length >= 2) {
    const worldPts: AnchorPoint[] = s.points.map((a) => {
      const p = toDoc(a.x, a.y);
      const pin = toDoc(a.inX ?? a.x, a.inY ?? a.y);
      const pout = toDoc(a.outX ?? a.x, a.outY ?? a.y);
      return { ...a, x: p.x, y: p.y, inX: pin.x, inY: pin.y, outX: pout.x, outY: pout.y };
    });
    return mapAnchorsToPsdVectorMask(worldPts, docWidth, docHeight, s.closed !== false, false, true);
  }

  const w = s.width;
  const h = s.height;
  if (!Number.isFinite(w) || !Number.isFinite(h) || (Math.abs(w) < 0.5 && Math.abs(h) < 0.5)) {
    return undefined;
  }

  const corner = (x: number, y: number): AnchorPoint => {
    const p = toDoc(x, y);
    return { x: p.x, y: p.y, inX: p.x, inY: p.y, outX: p.x, outY: p.y, pointType: 'corner' };
  };

  if (s.kind === 'ellipse') {
    const rx = w / 2;
    const ry = h / 2;
    const cx = rx;
    const cy = ry;
    const k = 0.5522847498;
    const mk = (ax: number, ay: number, ix: number, iy: number, ox: number, oy: number): AnchorPoint => {
      const a = toDoc(ax, ay);
      const i = toDoc(ix, iy);
      const o = toDoc(ox, oy);
      return { x: a.x, y: a.y, inX: i.x, inY: i.y, outX: o.x, outY: o.y, pointType: 'smooth' };
    };
    const pts: AnchorPoint[] = [
      mk(cx, cy - ry, cx - rx * k, cy - ry, cx + rx * k, cy - ry),
      mk(cx + rx, cy, cx + rx, cy - ry * k, cx + rx, cy + ry * k),
      mk(cx, cy + ry, cx + rx * k, cy + ry, cx - rx * k, cy + ry),
      mk(cx - rx, cy, cx - rx, cy + ry * k, cx - rx, cy - ry * k),
    ];
    return mapAnchorsToPsdVectorMask(pts, docWidth, docHeight, true, false, true);
  }

  if (s.kind === 'line') {
    return mapAnchorsToPsdVectorMask([corner(0, 0), corner(w, h)], docWidth, docHeight, false, false, true);
  }

  if (s.kind === 'polygon' || s.kind === 'star') {
    const sides = Math.max(3, Math.round(s.sides ?? (s.kind === 'star' ? 5 : 6)));
    const cx = w / 2;
    const cy = h / 2;
    const rx = w / 2;
    const ry = h / 2;
    const count = s.kind === 'star' ? sides * 2 : sides;
    const pts: AnchorPoint[] = [];
    for (let i = 0; i < count; i++) {
      const ang = -Math.PI / 2 + (i * 2 * Math.PI) / count;
      const rScale = s.kind === 'star' && i % 2 === 1 ? 0.45 : 1;
      pts.push(corner(cx + Math.cos(ang) * rx * rScale, cy + Math.sin(ang) * ry * rScale));
    }
    return mapAnchorsToPsdVectorMask(pts, docWidth, docHeight, true, false, true);
  }

  if (s.kind === 'rounded-rect' && (s.cornerRadius ?? 0) > 0) {
    const r = Math.max(0, Math.min(s.cornerRadius, Math.abs(w) / 2, Math.abs(h) / 2));
    const kr = r * 0.5522847498;
    const mk = (ax: number, ay: number, ix: number, iy: number, ox: number, oy: number): AnchorPoint => {
      const a = toDoc(ax, ay);
      const i = toDoc(ix, iy);
      const o = toDoc(ox, oy);
      return { x: a.x, y: a.y, inX: i.x, inY: i.y, outX: o.x, outY: o.y, pointType: 'smooth' };
    };
    const pts: AnchorPoint[] = [
      mk(r, 0, r - kr, 0, r, 0),
      mk(w - r, 0, w - r, 0, w - r + kr, 0),
      mk(w, r, w, r - kr, w, r),
      mk(w, h - r, w, h - r, w, h - r + kr),
      mk(w - r, h, w - r + kr, h, w - r, h),
      mk(r, h, r, h, r - kr, h),
      mk(0, h - r, 0, h - r + kr, 0, h - r),
      mk(0, r, 0, r, 0, r - kr),
    ];
    return mapAnchorsToPsdVectorMask(pts, docWidth, docHeight, true, false, true);
  }

  // Default rectangle (or fallback bounding box)
  return mapAnchorsToPsdVectorMask(
    [corner(0, 0), corner(w, 0), corner(w, h), corner(0, h)],
    docWidth,
    docHeight,
    true,
    false,
    true
  );
}

/** Generate a genuine Adobe Photoshop vectorFill descriptor for fill/shape layers. */
export function buildPsdVectorFillForLayer(layer: Layer): VectorContent | undefined {
  if (layer.type === 'fill' && layer.fill) {
    if (layer.fill.kind === 'solid') {
      return {
        type: 'color',
        color: hexToPsdColor(layer.fill.color),
      };
    }
    if (layer.fill.kind === 'gradient' && layer.fill.color2) {
      return {
        name: 'Gradient Fill',
        type: 'solid',
        angle: layer.fill.angle ?? 90,
        style: 'linear',
        scale: 1,
        align: true,
        colorStops: [
          { color: hexToPsdColor(layer.fill.color), location: 0, midpoint: 0.5 },
          { color: hexToPsdColor(layer.fill.color2), location: 1, midpoint: 0.5 },
        ],
        opacityStops: [
          { opacity: 1, location: 0, midpoint: 0.5 },
          { opacity: 1, location: 1, midpoint: 0.5 },
        ],
      };
    }
  }
  if (layer.type === 'shape' && layer.shape && layer.shape.kind !== 'line' && (layer.shape.fillOpacity ?? 0) > 0) {
    return {
      type: 'color',
      color: hexToPsdColor(layer.shape.fillColor),
    };
  }
  return undefined;
}

/** Detect human writing scripts in text layers (e.g. Bengali, Hindi/Devanagari, Arabic, CJK, English/Latin). */
export function detectUnicodeScripts(text: string): string[] {
  const scripts: string[] = [];
  if (!text) return scripts;
  if (/[\u0980-\u09FF]/.test(text)) scripts.push('Bengali');
  if (/[\u0900-\u097F]/.test(text)) scripts.push('Hindi/Devanagari');
  if (/[\u0600-\u06FF]/.test(text)) scripts.push('Arabic');
  if (/[\u0A80-\u0AFF]/.test(text)) scripts.push('Gujarati');
  if (/[\u0B80-\u0BFF]/.test(text)) scripts.push('Tamil');
  if (/[\u0C00-\u0C7F]/.test(text)) scripts.push('Telugu');
  if (/[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/.test(text)) scripts.push('CJK');
  if (/[A-Za-z]/.test(text)) scripts.push('Latin/English');
  return scripts;
}

export function detectInstalledFonts(fontFamilies: string[]): {
  installed: string[];
  missing: string[];
  checkedViaBrowser: boolean;
} {
  const unique = Array.from(new Set(fontFamilies.map((f) => f.trim()).filter(Boolean)));
  if (unique.length === 0) return { installed: [], missing: [], checkedViaBrowser: false };

  // Safe browser check via document.fonts + canvas fallback
  if (typeof document === 'undefined' || !document.createElement) {
    return { installed: unique, missing: [], checkedViaBrowser: false };
  }

  const loadedFamilies = new Set<string>();
  if (document.fonts && typeof document.fonts.forEach === 'function') {
    document.fonts.forEach((ff) => {
      if (ff.status === 'loaded') {
        loadedFamilies.add(ff.family.replace(/^['"]|['"]$/g, '').toLowerCase());
      }
    });
  }

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const testStr = 'mmmmmmmmmmlli1234567890';
  const baseFonts = ['monospace', 'sans-serif', 'serif'];
  const baseWidths: Record<string, number> = {};
  if (ctx) {
    for (const bf of baseFonts) {
      ctx.font = `48px ${bf}`;
      baseWidths[bf] = ctx.measureText(testStr).width;
    }
  }

  const generic = new Set(['sans-serif', 'serif', 'monospace', 'system-ui', 'cursive', 'fantasy']);
  const installed: string[] = [];
  const missing: string[] = [];

  for (const raw of unique) {
    const clean = raw.replace(/^['"]|['"]$/g, '');
    const lower = clean.toLowerCase();
    if (generic.has(lower) || loadedFamilies.has(lower)) {
      installed.push(clean);
      continue;
    }
    if (!ctx) {
      missing.push(clean);
      continue;
    }
    let found = false;
    for (const bf of baseFonts) {
      ctx.font = `48px "${clean}", ${bf}`;
      const width = ctx.measureText(testStr).width;
      if (Math.abs(width - baseWidths[bf]) > 0.5) {
        found = true;
        break;
      }
    }
    if (found) installed.push(clean);
    else missing.push(clean);
  }
  canvas.width = 0;
  canvas.height = 0;
  return { installed, missing, checkedViaBrowser: true };
}

export function mapTextStyleFromPsd(
  style: TextStyle | undefined,
  fontSizeFallback = 36
): Partial<TextData> {
  if (!style) return {};
  const fontName = style.font?.name || '';
  const lower = fontName.toLowerCase();
  const isItalic = Boolean(style.fauxItalic) || lower.includes('italic') || lower.includes('oblique');
  const isBold =
    Boolean(style.fauxBold) || lower.includes('bold') || lower.includes('black') || lower.includes('heavy');
  const isSemi = lower.includes('semibold') || lower.includes('demibold');
  const isMedium = lower.includes('medium');
  const isLight = lower.includes('light') || lower.includes('thin');
  const fontWeight = isBold ? 700 : isSemi ? 600 : isMedium ? 500 : isLight ? 300 : 400;
  const fontSize = style.fontSize && Number.isFinite(style.fontSize) ? style.fontSize : fontSizeFallback;
  const lineHeight =
    style.leading && Number.isFinite(style.leading) && fontSize > 0
      ? Math.max(0.6, Math.min(4, Number((style.leading / fontSize).toFixed(2))))
      : 1.25;
  const letterSpacing =
    style.tracking && Number.isFinite(style.tracking)
      ? Number(((style.tracking / 1000) * fontSize).toFixed(2))
      : 0;
  const scaleX =
    style.horizontalScale && Number.isFinite(style.horizontalScale) && style.horizontalScale > 0
      ? Math.round(style.horizontalScale * 100)
      : undefined;
  const scaleY =
    style.verticalScale && Number.isFinite(style.verticalScale) && style.verticalScale > 0
      ? Math.round(style.verticalScale * 100)
      : undefined;
  return {
    ...(fontName ? { fontFamily: fontName } : {}),
    fontSize,
    fontWeight,
    italic: isItalic,
    underline: Boolean(style.underline),
    strikethrough: Boolean(style.strikethrough),
    ...(style.fontCaps === 2 ? { allCaps: true } : {}),
    ...(style.fontCaps === 1 ? { smallCaps: true } : {}),
    ...(style.baselineShift && Number.isFinite(style.baselineShift) ? { baselineShift: style.baselineShift } : {}),
    ...(scaleX !== undefined && scaleX !== 100 ? { scaleX } : {}),
    ...(scaleY !== undefined && scaleY !== 100 ? { scaleY } : {}),
    letterSpacing,
    lineHeight,
    color: psdColorToHex(style.fillColor, '#FFFFFF'),
  };
}

export function comparePixelBuffers(
  original: PixelBuffer,
  rendered: PixelBuffer,
  maxSamples = 160_000
): CompositeComparisonMetrics {
  const w = Math.min(original.width, rendered.width);
  const h = Math.min(original.height, rendered.height);
  if (w <= 0 || h <= 0) {
    return {
      width: 0,
      height: 0,
      mae: 0,
      rmse: 0,
      maxDiff: 0,
      psnrDb: 0,
      withinTolerancePct: 0,
      sampleCount: 0,
    };
  }
  const totalPixels = w * h;
  const step = Math.max(1, Math.ceil(Math.sqrt(totalPixels / maxSamples)));
  let absSum = 0;
  let sqSum = 0;
  let maxDiff = 0;
  let withinTol = 0;
  let sampleCount = 0;

  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const i1 = (y * original.width + x) * 4;
      const i2 = (y * rendered.width + x) * 4;
      let pixMax = 0;
      for (let c = 0; c < 4; c++) {
        const d = Math.abs(original.data[i1 + c] - rendered.data[i2 + c]);
        absSum += d;
        sqSum += d * d;
        if (d > pixMax) pixMax = d;
        if (d > maxDiff) maxDiff = d;
      }
      if (pixMax <= 2) withinTol++;
      sampleCount++;
    }
  }

  const channelCount = Math.max(1, sampleCount * 4);
  const mae = absSum / channelCount;
  const mse = sqSum / channelCount;
  const rmse = Math.sqrt(mse);
  const psnrDb = mse === 0 ? Infinity : Number((20 * Math.log10(255 / rmse)).toFixed(2));
  const withinTolerancePct = Number(((withinTol / Math.max(1, sampleCount)) * 100).toFixed(2));

  return {
    width: w,
    height: h,
    mae: Number(mae.toFixed(2)),
    rmse: Number(rmse.toFixed(2)),
    maxDiff,
    psnrDb,
    withinTolerancePct,
    sampleCount,
  };
}

export function summarizeDocumentLayers(doc: DocumentState) {
  let groupCount = 0;
  let textLayerCount = 0;
  let shapeLayerCount = 0;
  let fillLayerCount = 0;
  let adjustmentLayerCount = 0;
  let smartObjectCount = 0;
  let maskedLayerCount = 0;
  let styledLayerCount = 0;
  let transparentLayerCount = 0;
  for (const l of doc.layers) {
    if (l.type === 'group') groupCount++;
    if (l.type === 'text') textLayerCount++;
    if (l.type === 'shape') shapeLayerCount++;
    if (l.type === 'fill') fillLayerCount++;
    if (l.type === 'adjustment') adjustmentLayerCount++;
    if (l.type === 'smart' || l.smartSource) smartObjectCount++;
    if (l.mask || (l.vectorMask && l.vectorMask.length > 0)) maskedLayerCount++;
    if (Object.values(l.styles || {}).some((s) => Boolean(s && typeof s === 'object' && 'enabled' in s && (s as { enabled?: boolean }).enabled))) {
      styledLayerCount++;
    }
    if ((l.opacity ?? 100) < 100 || (l.fillOpacity ?? 100) < 100) transparentLayerCount++;
  }
  return {
    layerCount: doc.layers.length,
    groupCount,
    textLayerCount,
    shapeLayerCount,
    fillLayerCount,
    adjustmentLayerCount,
    smartObjectCount,
    maskedLayerCount,
    styledLayerCount,
    transparentLayerCount,
  };
}

/**
 * Comprehensive pre-export document integrity check covering structure, hierarchy,
 * typography & Unicode scripts, embedded assets, color profile/mode, transparency,
 * canvas dimensions, and format-specific limitations.
 */
export function validateDocumentForExport(
  doc: DocumentState,
  format: string,
  includeLayers = true
): DocumentExportValidationReport {
  const summary = summarizeDocumentLayers(doc);
  const checks: ExportValidationCheck[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const isEditableFormat =
    includeLayers &&
    (format === 'psd' ||
      format === 'psb' ||
      format === 'tiff' ||
      format === 'bigtiff' ||
      format === 'pdf' ||
      format === 'pdf-unmerged' ||
      format === 'psd_d' ||
      format === 'psdl');

  // 1. Canvas dimensions & resolution check
  const dimsValid = Number.isFinite(doc.width) && Number.isFinite(doc.height) && doc.width > 0 && doc.height > 0;
  if (!dimsValid) {
    errors.push('Invalid canvas dimensions (must be positive width and height).');
    checks.push({ id: 'dims', label: 'Canvas Dimensions', status: 'fail', detail: `${doc.width}×${doc.height}` });
  } else if (format === 'psd' && (doc.width > 30_000 || doc.height > 30_000 || doc.width * doc.height * 4 > 1.8e9)) {
    warnings.push('Canvas exceeds standard PSD limit (30,000 px / 2 GB). Use PSB (.psb) or .psdl instead.');
    checks.push({ id: 'dims', label: 'Canvas Dimensions', status: 'warn', detail: `${doc.width}×${doc.height} px exceeds PSD limit` });
  } else if (format === 'psb' && (doc.width > 300_000 || doc.height > 300_000)) {
    errors.push('Canvas exceeds PSB maximum dimension (300,000 × 300,000 px).');
    checks.push({ id: 'dims', label: 'Canvas Dimensions', status: 'fail', detail: `${doc.width}×${doc.height} px exceeds PSB limit` });
  } else {
    checks.push({ id: 'dims', label: 'Canvas Dimensions', status: 'pass', detail: `${doc.width.toLocaleString()}×${doc.height.toLocaleString()} px @ ${doc.dpi || 72} DPI` });
  }

  // 2. Layer structure & hierarchy integrity (detect orphans & circular parents)
  const layerMap = new Map<string, Layer>(doc.layers.map((l) => [l.id, l]));
  let orphanCount = 0;
  let cycleCount = 0;
  for (const l of doc.layers) {
    if (l.parentId && (!layerMap.has(l.parentId) || layerMap.get(l.parentId)?.type !== 'group')) {
      orphanCount++;
    }
    const seen = new Set<string>([l.id]);
    let cur = l.parentId;
    while (cur) {
      if (seen.has(cur)) {
        cycleCount++;
        break;
      }
      seen.add(cur);
      cur = layerMap.get(cur)?.parentId ?? null;
    }
  }
  if (cycleCount > 0) {
    errors.push(`Detected ${cycleCount} circular layer group reference(s).`);
    checks.push({ id: 'hierarchy', label: 'Layer Hierarchy', status: 'fail', detail: `${cycleCount} cycle(s) detected` });
  } else if (orphanCount > 0) {
    warnings.push(`${orphanCount} layer(s) reference a missing parent group and will be exported at root level.`);
    checks.push({ id: 'hierarchy', label: 'Layer Hierarchy', status: 'warn', detail: `${orphanCount} orphan parentId(s)` });
  } else {
    checks.push({
      id: 'hierarchy',
      label: 'Layer Structure',
      status: 'pass',
      detail: isEditableFormat
        ? `${summary.layerCount} layers · ${summary.groupCount} groups (unflattened)`
        : `${summary.layerCount} layers → flattened output`,
    });
  }

  // 3. Text & Unicode script preservation check
  const scriptSet = new Set<string>();
  const textFonts = new Set<string>();
  for (const l of doc.layers) {
    if (l.type === 'text' && l.text) {
      for (const s of detectUnicodeScripts(l.text.text)) scriptSet.add(s);
      if (l.text.fontFamily) textFonts.add(l.text.fontFamily);
    }
  }
  const detectedScripts = Array.from(scriptSet);
  const missingFonts = doc.psdCompatibility?.missingFonts ?? [];
  if (summary.textLayerCount > 0) {
    if (!isEditableFormat) {
      warnings.push(`${summary.textLayerCount} editable text layer(s) will be rasterized in ${format.toUpperCase()}.`);
      checks.push({ id: 'text', label: 'Typography', status: 'warn', detail: `${summary.textLayerCount} text layer(s) flattened` });
    } else if (missingFonts.length > 0) {
      warnings.push(`Missing font reference(s) preserved without substitution: ${missingFonts.join(', ')}.`);
      checks.push({
        id: 'text',
        label: 'Typography',
        status: 'warn',
        detail: `${summary.textLayerCount} editable · ${missingFonts.length} missing font(s)`,
      });
    } else {
      checks.push({
        id: 'text',
        label: 'Typography',
        status: 'pass',
        detail: `${summary.textLayerCount} editable (${detectedScripts.join(', ') || 'Unicode'})`,
      });
    }
  }

  // 4. Color mode & ICC profile check
  const hasIcc = Boolean(doc.iccProfileBytesBase64);
  if ((format === 'psd' || format === 'psb') && doc.colorMode === 'Lab') {
    warnings.push('Lab color mode preview exports as RGB inside PSD/PSB; original Lab mode & ICC profile stay preserved in XMP.');
    checks.push({ id: 'color', label: 'Color & ICC Profile', status: 'warn', detail: `Lab → RGB preview · ${doc.colorProfile}` });
  } else if (format === 'jpg') {
    warnings.push('JPEG discards transparency and applies lossy compression.');
    checks.push({ id: 'color', label: 'Color & ICC Profile', status: 'warn', detail: `${doc.colorMode} · ${doc.colorProfile} (lossy, no alpha)` });
  } else {
    checks.push({
      id: 'color',
      label: 'Color & ICC Profile',
      status: 'pass',
      detail: `${doc.colorMode} ${doc.bitDepth || 8}-bit · ${doc.colorProfile}${hasIcc ? ' (ICC embedded)' : ''}`,
    });
  }

  // 5. Embedded assets / Smart Objects / Masks / Effects check
  if (summary.smartObjectCount > 0 || summary.maskedLayerCount > 0 || summary.styledLayerCount > 0) {
    if (!isEditableFormat) {
      warnings.push(`Masks, layer effects, and Smart Objects will be baked into a flat ${format.toUpperCase()} image.`);
      checks.push({
        id: 'assets',
        label: 'Masks, Effects & Assets',
        status: 'warn',
        detail: 'Flattened into composite',
      });
    } else {
      checks.push({
        id: 'assets',
        label: 'Masks, Effects & Assets',
        status: 'pass',
        detail: `${summary.maskedLayerCount} masks · ${summary.styledLayerCount} fx · ${summary.smartObjectCount} Smart Obj`,
      });
    }
  }

  // 6. Transparency check
  if (format === 'jpg' || format === 'bmp') {
    checks.push({ id: 'alpha', label: 'Transparency', status: 'warn', detail: `${format.toUpperCase()} flattens transparency` });
  } else {
    checks.push({
      id: 'alpha',
      label: 'Transparency',
      status: 'pass',
      detail: `${summary.transparentLayerCount} translucent layer(s) preserved`,
    });
  }

  return {
    format,
    includeLayers,
    isEditableFormat,
    canProceed: errors.length === 0,
    checks,
    warnings,
    errors,
    detectedScripts,
    layerSummary: summary,
  };
}

export function validateRoundTripCompatibility(
  originalDoc: DocumentState,
  roundTrippedDoc: DocumentState,
  compositeMetrics?: CompositeComparisonMetrics
): RoundTripValidationResult {
  const checkedItems: Array<{ label: string; ok: boolean; detail: string }> = [];
  const differences: string[] = [];

  const dimsOk = originalDoc.width === roundTrippedDoc.width && originalDoc.height === roundTrippedDoc.height;
  checkedItems.push({
    label: 'Canvas Dimensions',
    ok: dimsOk,
    detail: `${roundTrippedDoc.width}×${roundTrippedDoc.height} (expected ${originalDoc.width}×${originalDoc.height})`,
  });
  if (!dimsOk) differences.push(`Dimensions changed: ${originalDoc.width}×${originalDoc.height} → ${roundTrippedDoc.width}×${roundTrippedDoc.height}`);

  const dpiOk = Math.abs((originalDoc.dpi || 72) - (roundTrippedDoc.dpi || 72)) < 0.5;
  checkedItems.push({
    label: 'Resolution (DPI)',
    ok: dpiOk,
    detail: `${roundTrippedDoc.dpi} DPI (expected ${originalDoc.dpi})`,
  });
  if (!dpiOk) differences.push(`DPI changed: ${originalDoc.dpi} → ${roundTrippedDoc.dpi}`);

  const colorOk = originalDoc.colorMode === roundTrippedDoc.colorMode;
  checkedItems.push({
    label: 'Color Mode',
    ok: colorOk,
    detail: `${roundTrippedDoc.colorMode} (expected ${originalDoc.colorMode})`,
  });
  if (!colorOk) differences.push(`Color mode changed: ${originalDoc.colorMode} → ${roundTrippedDoc.colorMode}`);

  const profileOk = originalDoc.colorProfile === roundTrippedDoc.colorProfile;
  checkedItems.push({
    label: 'Color Profile',
    ok: profileOk,
    detail: `${roundTrippedDoc.colorProfile}`,
  });
  if (!profileOk) differences.push(`Color profile changed: ${originalDoc.colorProfile} → ${roundTrippedDoc.colorProfile}`);

  const countOk = originalDoc.layers.length === roundTrippedDoc.layers.length;
  checkedItems.push({
    label: 'Layer Count',
    ok: countOk,
    detail: `${roundTrippedDoc.layers.length} (expected ${originalDoc.layers.length})`,
  });
  if (!countOk) differences.push(`Layer count changed: ${originalDoc.layers.length} → ${roundTrippedDoc.layers.length}`);

  const checkCount = Math.min(originalDoc.layers.length, roundTrippedDoc.layers.length);
  let nameMismatches = 0;
  let visMismatches = 0;
  let opacityMismatches = 0;
  let blendMismatches = 0;
  let hierarchyMismatches = 0;
  let textMismatches = 0;
  let fontMismatches = 0;
  let effectMismatches = 0;
  let maskMismatches = 0;

  const origById = new Map<string, Layer>(originalDoc.layers.map((l) => [l.id, l]));
  const rtById = new Map<string, Layer>(roundTrippedDoc.layers.map((l) => [l.id, l]));

  for (let i = 0; i < checkCount; i++) {
    const a = originalDoc.layers[i];
    const b = roundTrippedDoc.layers[i];
    if (a.name !== b.name) nameMismatches++;
    if (a.visible !== b.visible) visMismatches++;
    if (Math.abs((a.opacity ?? 100) - (b.opacity ?? 100)) > 1 || Math.abs((a.fillOpacity ?? 100) - (b.fillOpacity ?? 100)) > 1) {
      opacityMismatches++;
    }
    if (a.blendMode !== b.blendMode) blendMismatches++;
    const aParentName = a.parentId ? origById.get(a.parentId)?.name ?? null : null;
    const bParentName = b.parentId ? rtById.get(b.parentId)?.name ?? null : null;
    if (aParentName !== bParentName) hierarchyMismatches++;
    if (a.type === 'text' && (b.type !== 'text' || a.text?.text !== b.text?.text)) {
      textMismatches++;
    } else if (a.type === 'text' && b.type === 'text' && a.text && b.text) {
      if (a.text.fontFamily !== b.text.fontFamily || a.text.color.toLowerCase() !== b.text.color.toLowerCase()) {
        fontMismatches++;
      }
    }
    const expectedVectorMask = Boolean(a.vectorMask?.length) || (a.type === 'shape' && Boolean(a.shape));
    if (Boolean(a.mask) !== Boolean(b.mask) || expectedVectorMask !== Boolean(b.vectorMask?.length)) {
      maskMismatches++;
    }
    const aFxCount = Object.values(a.styles || {}).filter((s) => Boolean(s && typeof s === 'object' && 'enabled' in s && (s as { enabled?: boolean }).enabled)).length;
    const bFxCount = Object.values(b.styles || {}).filter((s) => Boolean(s && typeof s === 'object' && 'enabled' in s && (s as { enabled?: boolean }).enabled)).length;
    if (aFxCount !== bFxCount) effectMismatches++;
  }

  checkedItems.push({ label: 'Layer Names & Order', ok: nameMismatches === 0, detail: nameMismatches === 0 ? 'Matched' : `${nameMismatches} mismatch(es)` });
  checkedItems.push({ label: 'Layer Visibility', ok: visMismatches === 0, detail: visMismatches === 0 ? 'Matched' : `${visMismatches} mismatch(es)` });
  checkedItems.push({ label: 'Opacity & Fill Opacity', ok: opacityMismatches === 0, detail: opacityMismatches === 0 ? 'Matched' : `${opacityMismatches} mismatch(es)` });
  checkedItems.push({ label: 'Blend Modes', ok: blendMismatches === 0, detail: blendMismatches === 0 ? 'Matched' : `${blendMismatches} mismatch(es)` });
  checkedItems.push({ label: 'Group Hierarchy', ok: hierarchyMismatches === 0, detail: hierarchyMismatches === 0 ? 'Matched' : `${hierarchyMismatches} mismatch(es)` });
  checkedItems.push({ label: 'Editable Text Content', ok: textMismatches === 0, detail: textMismatches === 0 ? 'Matched' : `${textMismatches} mismatch(es)` });
  checkedItems.push({ label: 'Font & Text Color', ok: fontMismatches === 0, detail: fontMismatches === 0 ? 'Matched' : `${fontMismatches} mismatch(es)` });
  checkedItems.push({ label: 'Masks & Vector Masks', ok: maskMismatches === 0, detail: maskMismatches === 0 ? 'Matched' : `${maskMismatches} mismatch(es)` });
  checkedItems.push({ label: 'Supported Layer Effects', ok: effectMismatches === 0, detail: effectMismatches === 0 ? 'Matched' : `${effectMismatches} mismatch(es)` });

  if (nameMismatches > 0) differences.push(`${nameMismatches} layer name(s)/position(s) differed.`);
  if (visMismatches > 0) differences.push(`${visMismatches} layer visibility state(s) differed.`);
  if (opacityMismatches > 0) differences.push(`${opacityMismatches} layer opacity/fillOpacity value(s) differed.`);
  if (blendMismatches > 0) differences.push(`${blendMismatches} layer blend mode(s) differed.`);
  if (hierarchyMismatches > 0) differences.push(`${hierarchyMismatches} layer group parent(s) differed.`);
  if (textMismatches > 0) differences.push(`${textMismatches} text layer(s) differed or lost editability.`);
  if (fontMismatches > 0) differences.push(`${fontMismatches} text layer(s) differed in font family or color.`);
  if (maskMismatches > 0) differences.push(`${maskMismatches} layer(s) differed in raster/vector mask presence.`);
  if (effectMismatches > 0) differences.push(`${effectMismatches} layer(s) differed in active effect count.`);

  if (compositeMetrics) {
    const compOk = compositeMetrics.rmse <= 3;
    checkedItems.push({
      label: 'Composite Fidelity',
      ok: compOk,
      detail: `RMSE ${compositeMetrics.rmse} · ${compositeMetrics.withinTolerancePct}% match · PSNR ${Number.isFinite(compositeMetrics.psnrDb) ? `${compositeMetrics.psnrDb} dB` : '∞ (Exact)'}`,
    });
    if (!compOk) {
      differences.push(`Composite rendering differed (RMSE ${compositeMetrics.rmse}, max channel delta ${compositeMetrics.maxDiff}).`);
    }
  }

  return {
    passed: differences.length === 0,
    checkedItems,
    differences,
    compositeMetrics,
  };
}

export function getPsdCompatibilitySettingsFromPrefs(prefs: AppPreferences | undefined) {
  const fh = prefs?.fileHandling;
  return {
    confirmBeforeOverwriteOriginal: fh?.confirmBeforeOverwriteOriginal ?? false,
    keepRecoveryBackupOnOverwrite: fh?.keepRecoveryBackupOnOverwrite !== false,
    preserveUnsupportedPsdData: fh?.preserveUnsupportedPsdData !== false,
    embedXmpProjectInPsd: fh?.embedXmpProjectInPsd !== false,
    exportPsdNativeLayers: fh?.exportPsdNativeLayers !== false,
    psdCompression: fh?.psdCompression ?? 'rle',
    autoComparePsdComposite: fh?.autoComparePsdComposite !== false,
    warnOnMissingFonts: fh?.warnOnMissingFonts !== false,
    iccProfilePolicy: fh?.iccProfilePolicy ?? 'preserve',
    showCompatibilityReportOnImport: fh?.showCompatibilityReportOnImport !== false,
  };
}
