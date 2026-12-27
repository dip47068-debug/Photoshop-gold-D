import React, { useMemo, useState } from 'react';
import { Sliders, Save, RotateCcw, X, Printer, Cpu, HardDrive, Plus, CheckCircle2, Trash2 } from 'lucide-react';
import type {
  AppPreferences,
  ColorMode,
  DocumentState,
  FrameworkBorderUnit,
  PrintLayoutType,
  PrintProductionConfig,
} from '../engine/types';
import {
  calculatePhysicalFromPixels,
  clampDpi,
  DIMENSION_UNITS,
  DimensionUnit,
  MAX_CANVAS_AREA_SQ_FT,
  MAX_PROJECT_CAPACITY_GB,
  MAX_SUPPORTED_DPI,
  SELECTABLE_DPI_PRESETS,
  toPixels,
} from '../engine/units';
import { DEFAULT_PRINT_PRODUCTION } from '../engine/frameworkBorders';
import { DragGripIndicator, useDraggableDialog } from './FloatingWindow';

interface SavedDocPreset {
  id: string;
  name: string;
  width: number;
  height: number;
  unit: DimensionUnit;
  dpi: number;
  colorMode: ColorMode;
  backgroundKind: 'white' | 'transparent' | 'custom';
  backgroundColor: string;
  layoutType: PrintLayoutType;
}

const DOC_PRESETS_KEY = 'photoshopd_doc_settings_presets_v1';

function loadDocPresets(): SavedDocPreset[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(DOC_PRESETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveDocPresets(presets: SavedDocPreset[]): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(DOC_PRESETS_KEY, JSON.stringify(presets.slice(0, 40)));
  } catch {
    // Ignore storage errors
  }
}

interface DocumentSettingsModalProps {
  activeDoc: DocumentState;
  prefs: AppPreferences;
  onUpdatePrefs: (next: AppPreferences) => void;
  onCreateDocument: (params: {
    name: string;
    widthPx: number;
    heightPx: number;
    dpi: number;
    colorMode: ColorMode;
    background: string;
    printProduction: PrintProductionConfig;
  }) => void;
  onApplyToActive: (params: {
    widthPx: number;
    heightPx: number;
    dpi: number;
    colorMode: ColorMode;
    printProduction: PrintProductionConfig;
    softProofing: boolean;
  }) => void;
  onOpenPrintExport: () => void;
  onClose: () => void;
}

const LAYOUT_TYPES: Array<{ id: PrintLayoutType; label: string }> = [
  { id: 'billboard', label: 'Billboard' },
  { id: 'banner-flex', label: 'Banner / Flex' },
  { id: 'hoarding', label: 'Hoarding' },
  { id: 'poster', label: 'Large Poster' },
  { id: 'advertising-frame', label: 'Advertising Frame' },
  { id: 'custom', label: 'Custom Layout' },
];

export const DocumentSettingsModal: React.FC<DocumentSettingsModalProps> = ({
  activeDoc,
  prefs,
  onUpdatePrefs,
  onCreateDocument,
  onApplyToActive,
  onOpenPrintExport,
  onClose,
}) => {
  const { windowRef, dragging, resetPosition, headerProps } = useDraggableDialog();

  const [name, setName] = useState('Large Format 100x100ft');
  const [unit, setUnit] = useState<DimensionUnit>('ft');
  const [widthVal, setWidthVal] = useState(100);
  const [heightVal, setHeightVal] = useState(100);
  const [dpi, setDpi] = useState(300);
  const [colorMode, setColorMode] = useState<ColorMode>('CMYK');
  const [orientation, setOrientation] = useState<'portrait' | 'landscape'>('landscape');
  const [bgKind, setBgKind] = useState<'white' | 'transparent' | 'custom'>('white');
  const [bgCustom, setBgCustom] = useState('#ffffff');
  const [layoutType, setLayoutType] = useState<PrintLayoutType>(
    activeDoc.printProduction?.layoutType ?? 'billboard'
  );
  const [bleedValue, setBleedValue] = useState(
    activeDoc.printProduction?.bleedValue ?? DEFAULT_PRINT_PRODUCTION.bleedValue
  );
  const [bleedUnit, setBleedUnit] = useState<FrameworkBorderUnit>(
    activeDoc.printProduction?.bleedUnit ?? DEFAULT_PRINT_PRODUCTION.bleedUnit
  );
  const [safeMarginValue, setSafeMarginValue] = useState(
    activeDoc.printProduction?.safeMarginValue ?? DEFAULT_PRINT_PRODUCTION.safeMarginValue
  );
  const [safeMarginUnit, setSafeMarginUnit] = useState<FrameworkBorderUnit>(
    activeDoc.printProduction?.safeMarginUnit ?? DEFAULT_PRINT_PRODUCTION.safeMarginUnit
  );
  const [showBleed, setShowBleed] = useState(activeDoc.printProduction?.showBleed ?? false);
  const [showCropMarks, setShowCropMarks] = useState(activeDoc.printProduction?.showCropMarks ?? false);
  const [showSafeMargin, setShowSafeMargin] = useState(activeDoc.printProduction?.showSafeMargin ?? false);
  const [showTileGrid, setShowTileGrid] = useState(activeDoc.printProduction?.showTileGrid ?? false);
  const [tileCols, setTileCols] = useState(activeDoc.printProduction?.tileSectionCols ?? 2);
  const [tileRows, setTileRows] = useState(activeDoc.printProduction?.tileSectionRows ?? 2);
  const [softProof, setSoftProof] = useState(activeDoc.softProofing);
  const [presetName, setPresetName] = useState('');
  const [presets, setPresets] = useState<SavedDocPreset[]>(() => loadDocPresets());
  const [notice, setNotice] = useState<string | null>(null);

  const safeDpi = clampDpi(dpi, 300);
  const widthPx = Math.max(16, Math.round(toPixels(widthVal, unit, safeDpi)));
  const heightPx = Math.max(16, Math.round(toPixels(heightVal, unit, safeDpi)));
  const phys = useMemo(() => calculatePhysicalFromPixels(widthPx, heightPx, safeDpi), [widthPx, heightPx, safeDpi]);
  const areaSqFt = Number((phys.widthFt * phys.heightFt).toFixed(1));
  const exceedsArea = areaSqFt > MAX_CANVAS_AREA_SQ_FT;

  const printCfg: PrintProductionConfig = {
    layoutType,
    orientation,
    bleedValue,
    bleedUnit,
    safeMarginValue,
    safeMarginUnit,
    showBleed,
    showCropMarks,
    showSafeMargin,
    showTileGrid,
    tileSectionCols: Math.max(1, Math.min(32, Math.round(tileCols))),
    tileSectionRows: Math.max(1, Math.min(32, Math.round(tileRows))),
    maxProjectCapacityGb: MAX_PROJECT_CAPACITY_GB,
    backgroundKind: bgKind,
    backgroundColor: bgKind === 'white' ? '#ffffff' : bgKind === 'transparent' ? 'transparent' : bgCustom,
  };

  const handleSetOrientation = (next: 'portrait' | 'landscape') => {
    setOrientation(next);
    if (next === 'portrait' && widthVal > heightVal) {
      setWidthVal(heightVal);
      setHeightVal(widthVal);
    } else if (next === 'landscape' && heightVal > widthVal) {
      setWidthVal(heightVal);
      setHeightVal(widthVal);
    }
  };

  const handleResetDefaults = () => {
    setName('Large Format 100x100ft');
    setUnit('ft');
    setWidthVal(100);
    setHeightVal(100);
    setDpi(300);
    setColorMode('CMYK');
    setOrientation('landscape');
    setBgKind('white');
    setBgCustom('#ffffff');
    setLayoutType('billboard');
    setBleedValue(DEFAULT_PRINT_PRODUCTION.bleedValue);
    setBleedUnit(DEFAULT_PRINT_PRODUCTION.bleedUnit);
    setSafeMarginValue(DEFAULT_PRINT_PRODUCTION.safeMarginValue);
    setSafeMarginUnit(DEFAULT_PRINT_PRODUCTION.safeMarginUnit);
    setShowBleed(false);
    setShowCropMarks(false);
    setShowSafeMargin(false);
    setShowTileGrid(false);
    setTileCols(2);
    setTileRows(2);
    setNotice('Reset to 100 × 100 ft · 300 DPI · CMYK · 100 GB capacity defaults.');
  };

  const handleSavePreset = () => {
    const label = presetName.trim() || `${widthVal}×${heightVal}${unit} @ ${safeDpi} DPI`;
    const next: SavedDocPreset[] = [
      {
        id: `dpreset_${Date.now()}`,
        name: label,
        width: widthVal,
        height: heightVal,
        unit,
        dpi: safeDpi,
        colorMode,
        backgroundKind: bgKind,
        backgroundColor: bgCustom,
        layoutType,
      },
      ...presets.filter((p) => p.name !== label),
    ];
    setPresets(next);
    saveDocPresets(next);
    setPresetName('');
    setNotice(`Saved document preset "${label}".`);
  };

  const handleApplyWindows8GbArcProfile = () => {
    onUpdatePrefs({
      ...prefs,
      performance: {
        ...prefs.performance,
        performanceMode: '8gb',
        lowMemoryMode: true,
        gpuAcceleration: true,
        memoryLimitMb: 2048,
        tileCacheBudgetMb: 256,
        historyRamBudgetMb: 256,
        tileSize: 512,
        enableVirtualCanvas: true,
        enableTiledRendering: true,
        preferStreamingExport: true,
        preserveOriginalResolution: true,
        backgroundTileRendering: true,
      },
    });
    setNotice('Applied Windows 10/11 8GB RAM · 256GB SSD · Intel Arc safe profile.');
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4">
      <div
        ref={windowRef}
        className="bg-[#1c1e24] border border-[#323640] rounded-lg shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden text-[#e5e7eb] text-[12px]"
      >
        <div
          {...headerProps}
          className={`px-4 py-2.5 bg-[#22252c] border-b border-[#2f333d] flex items-center justify-between select-none shrink-0 ${
            dragging ? 'cursor-grabbing' : 'cursor-grab'
          }`}
        >
          <div className="flex items-center gap-2">
            <Sliders className="w-4 h-4 text-[#60a5fa]" />
            <h3 className="text-[13.5px] font-semibold">
              Document Settings &amp; Large-Format Print Production (Up to 100 GB)
            </h3>
          </div>
          <div className="flex items-center gap-1.5">
            <DragGripIndicator onReset={resetPosition} />
            <button type="button" onClick={onClose} className="text-[#9ca3af] hover:text-white" aria-label="Close">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-4 grid grid-cols-1 lg:grid-cols-12 gap-4 flex-1 min-h-0 overflow-y-auto overscroll-contain">
          {/* Left: Dimensions, DPI, Color Mode, Background */}
          <div className="lg:col-span-6 space-y-3">
            <div className="bg-[#14161a] border border-[#2c303a] rounded p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9ca3af]">
                  Canvas Dimensions (Max 100 × 100 ft · 10,000 sq ft)
                </span>
                <div className="flex gap-1 text-[10.5px]">
                  <button
                    type="button"
                    onClick={() => handleSetOrientation('landscape')}
                    className={`px-2 py-0.5 rounded border cursor-pointer ${
                      orientation === 'landscape' ? 'bg-[#2563eb] border-[#3b82f6] text-white' : 'bg-[#1c1e24] border-[#323640] text-[#9ca3af]'
                    }`}
                  >
                    Landscape
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSetOrientation('portrait')}
                    className={`px-2 py-0.5 rounded border cursor-pointer ${
                      orientation === 'portrait' ? 'bg-[#2563eb] border-[#3b82f6] text-white' : 'bg-[#1c1e24] border-[#323640] text-[#9ca3af]'
                    }`}
                  >
                    Portrait
                  </button>
                </div>
              </div>

              <label className="block space-y-1">
                <span className="text-[10.5px] text-[#cbd5e1]">Document Name</span>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2.5 py-1.5"
                />
              </label>

              <div className="grid grid-cols-12 gap-2">
                <label className="col-span-4 space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Width</span>
                  <input
                    type="number"
                    min={0.1}
                    value={widthVal}
                    onChange={(e) => setWidthVal(Math.max(0.1, Number(e.target.value) || 0.1))}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1.5 font-mono tabular-nums"
                  />
                </label>
                <label className="col-span-4 space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Height</span>
                  <input
                    type="number"
                    min={0.1}
                    value={heightVal}
                    onChange={(e) => setHeightVal(Math.max(0.1, Number(e.target.value) || 0.1))}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1.5 font-mono tabular-nums"
                  />
                </label>
                <label className="col-span-4 space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Unit</span>
                  <select
                    value={unit}
                    onChange={(e) => setUnit(e.target.value as DimensionUnit)}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1.5"
                  >
                    {DIMENSION_UNITS.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.label} ({u.short})
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[10.5px]">
                  <span className="text-[#cbd5e1]">Resolution (DPI / PPI)</span>
                  <span className="font-mono text-sky-300">Max {MAX_SUPPORTED_DPI} DPI</span>
                </div>
                <div className="flex flex-wrap gap-1 items-center">
                  {SELECTABLE_DPI_PRESETS.map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setDpi(p)}
                      className={`px-2 py-1 rounded border font-mono text-[10.5px] cursor-pointer ${
                        safeDpi === p
                          ? 'bg-[#2563eb] border-[#3b82f6] text-white'
                          : 'bg-[#1c1e24] border-[#323640] text-[#cbd5e1] hover:border-[#3b82f6]'
                      }`}
                    >
                      {p} DPI
                    </button>
                  ))}
                  <input
                    type="number"
                    min={1}
                    max={MAX_SUPPORTED_DPI}
                    value={dpi}
                    onChange={(e) => setDpi(Number(e.target.value) || 72)}
                    onBlur={() => setDpi(clampDpi(dpi, 300))}
                    aria-label="Custom DPI"
                    className="w-20 bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 font-mono text-[11px]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Color Mode</span>
                  <select
                    value={colorMode}
                    onChange={(e) => setColorMode(e.target.value as ColorMode)}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1.5"
                  >
                    <option value="CMYK">CMYK (Print Default)</option>
                    <option value="RGB">RGB Color</option>
                    <option value="Grayscale">Grayscale</option>
                    <option value="Lab">Lab Color</option>
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Background Contents</span>
                  <div className="flex gap-1.5">
                    <select
                      value={bgKind}
                      onChange={(e) => setBgKind(e.target.value as 'white' | 'transparent' | 'custom')}
                      className="flex-1 bg-[#1c1e24] border border-[#323640] rounded px-2 py-1.5"
                    >
                      <option value="white">White</option>
                      <option value="transparent">Transparent</option>
                      <option value="custom">Custom Color</option>
                    </select>
                    {bgKind === 'custom' && (
                      <input
                        type="color"
                        value={bgCustom}
                        onChange={(e) => setBgCustom(e.target.value)}
                        className="w-8 h-8 rounded bg-transparent border border-[#323640] cursor-pointer"
                      />
                    )}
                  </div>
                </label>
              </div>

              <div className={`rounded border p-2 font-mono text-[10.5px] space-y-0.5 ${exceedsArea ? 'bg-amber-950/40 border-amber-700/60 text-amber-200' : 'bg-[#121926] border-sky-700/60 text-sky-100'}`}>
                <div>Logical Pixels: {widthPx.toLocaleString()} × {heightPx.toLocaleString()} px ({((widthPx * heightPx) / 1_000_000).toLocaleString()} MP)</div>
                <div>Physical Size: {phys.widthFt} × {phys.heightFt} ft ({areaSqFt.toLocaleString()} sq ft) · {phys.widthMm} × {phys.heightMm} mm</div>
                <div>Project Capacity: Up to {MAX_PROJECT_CAPACITY_GB} GB (Disk-Backed Tiled .psdl / BigTIFF — bounded RAM)</div>
              </div>
            </div>

            {/* Saved Document Presets */}
            <div className="bg-[#14161a] border border-[#2c303a] rounded p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9ca3af]">Saved Document Presets</span>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    placeholder="Preset name..."
                    value={presetName}
                    onChange={(e) => setPresetName(e.target.value)}
                    className="bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 text-[11px] w-36"
                  />
                  <button
                    type="button"
                    onClick={handleSavePreset}
                    className="px-2 py-1 rounded bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-[10.5px] flex items-center gap-1 cursor-pointer"
                  >
                    <Save className="w-3 h-3" /> Save Preset
                  </button>
                </div>
              </div>
              {presets.length === 0 ? (
                <div className="text-[10.5px] text-[#9ca3af]">No saved presets yet. Configure dimensions above and click Save Preset.</div>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {presets.map((p) => (
                    <div key={p.id} className="flex items-center rounded bg-[#1d2028] border border-[#2f3442] overflow-hidden">
                      <button
                        type="button"
                        onClick={() => {
                          setUnit(p.unit);
                          setWidthVal(p.width);
                          setHeightVal(p.height);
                          setDpi(p.dpi);
                          setColorMode(p.colorMode);
                          setBgKind(p.backgroundKind);
                          setBgCustom(p.backgroundColor);
                          setLayoutType(p.layoutType);
                        }}
                        className="px-2 py-1 text-[10.5px] text-[#cbd5e1] hover:bg-[#272b36] cursor-pointer"
                      >
                        {p.name}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const next = presets.filter((x) => x.id !== p.id);
                          setPresets(next);
                          saveDocPresets(next);
                        }}
                        className="px-1.5 py-1 text-[#9ca3af] hover:text-red-400 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Right: Print Production & Hardware Profile */}
          <div className="lg:col-span-6 space-y-3">
            <div className="bg-[#14161a] border border-[#2c303a] rounded p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9ca3af] flex items-center gap-1.5">
                  <Printer className="w-3.5 h-3.5 text-[#60a5fa]" /> Large-Format Print Production
                </span>
                <button
                  type="button"
                  onClick={() => {
                    onOpenPrintExport();
                    onClose();
                  }}
                  className="px-2 py-0.5 rounded bg-sky-700/60 hover:bg-sky-600/70 text-white text-[10.5px] cursor-pointer"
                >
                  Open PDF / TIFF Export
                </button>
              </div>

              <label className="block space-y-1">
                <span className="text-[10.5px] text-[#cbd5e1]">Print Layout Type</span>
                <select
                  value={layoutType}
                  onChange={(e) => setLayoutType(e.target.value as PrintLayoutType)}
                  className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1.5"
                >
                  {LAYOUT_TYPES.map((lt) => (
                    <option key={lt.id} value={lt.id}>{lt.label}</option>
                  ))}
                </select>
              </label>

              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Bleed</span>
                  <div className="flex gap-1">
                    <input
                      type="number"
                      min={0}
                      step={0.5}
                      value={bleedValue}
                      onChange={(e) => setBleedValue(Math.max(0, Number(e.target.value) || 0))}
                      className="flex-1 min-w-0 bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 font-mono"
                    />
                    <select
                      value={bleedUnit}
                      onChange={(e) => setBleedUnit(e.target.value as FrameworkBorderUnit)}
                      className="w-14 bg-[#1c1e24] border border-[#323640] rounded px-1 py-1 font-mono text-[10.5px]"
                    >
                      <option value="in">in</option>
                      <option value="mm">mm</option>
                      <option value="cm">cm</option>
                      <option value="ft">ft</option>
                      <option value="px">px</option>
                    </select>
                  </div>
                </label>
                <label className="space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Safe Margin</span>
                  <div className="flex gap-1">
                    <input
                      type="number"
                      min={0}
                      step={0.5}
                      value={safeMarginValue}
                      onChange={(e) => setSafeMarginValue(Math.max(0, Number(e.target.value) || 0))}
                      className="flex-1 min-w-0 bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 font-mono"
                    />
                    <select
                      value={safeMarginUnit}
                      onChange={(e) => setSafeMarginUnit(e.target.value as FrameworkBorderUnit)}
                      className="w-14 bg-[#1c1e24] border border-[#323640] rounded px-1 py-1 font-mono text-[10.5px]"
                    >
                      <option value="in">in</option>
                      <option value="mm">mm</option>
                      <option value="cm">cm</option>
                      <option value="ft">ft</option>
                      <option value="px">px</option>
                    </select>
                  </div>
                </label>
              </div>

              <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={showBleed} onChange={(e) => setShowBleed(e.target.checked)} className="accent-[#3b82f6]" />
                  <span>Show Bleed Guide</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={showCropMarks} onChange={(e) => setShowCropMarks(e.target.checked)} className="accent-[#3b82f6]" />
                  <span>Show Crop Marks</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={showSafeMargin} onChange={(e) => setShowSafeMargin(e.target.checked)} className="accent-[#3b82f6]" />
                  <span>Show Safe Margin</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={softProof} onChange={(e) => setSoftProof(e.target.checked)} className="accent-[#3b82f6]" />
                  <span>CMYK Print Preview</span>
                </label>
              </div>

              <div className="pt-1 border-t border-[#23262f] space-y-1.5">
                <label className="flex items-center gap-2 text-[11px] cursor-pointer">
                  <input type="checkbox" checked={showTileGrid} onChange={(e) => setShowTileGrid(e.target.checked)} className="accent-[#3b82f6]" />
                  <span>Show Section-Based Tiled Print Grid</span>
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <label className="flex items-center justify-between gap-2 text-[10.5px]">
                    <span className="text-[#9ca3af]">Columns</span>
                    <input
                      type="number"
                      min={1}
                      max={32}
                      value={tileCols}
                      onChange={(e) => setTileCols(Math.max(1, Math.min(32, Number(e.target.value) || 1)))}
                      className="w-16 bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 font-mono"
                    />
                  </label>
                  <label className="flex items-center justify-between gap-2 text-[10.5px]">
                    <span className="text-[#9ca3af]">Rows</span>
                    <input
                      type="number"
                      min={1}
                      max={32}
                      value={tileRows}
                      onChange={(e) => setTileRows(Math.max(1, Math.min(32, Number(e.target.value) || 1)))}
                      className="w-16 bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 font-mono"
                    />
                  </label>
                </div>
                <div className="text-[10px] font-mono text-[#9ca3af]">
                  Each section: {(phys.widthFt / Math.max(1, tileCols)).toFixed(1)} × {(phys.heightFt / Math.max(1, tileRows)).toFixed(1)} ft ({tileCols * tileRows} print panels)
                </div>
              </div>
            </div>

            {/* Hardware-Aware Windows 10/11 8GB / 256GB SSD / Intel Arc Profile */}
            <div className="bg-[#14161a] border border-[#2c303a] rounded p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9ca3af] flex items-center gap-1.5">
                  <Cpu className="w-3.5 h-3.5 text-emerald-400" /> Hardware-Aware Profile
                </span>
                <span className="text-[10px] font-mono text-emerald-300">
                  Mode: {prefs.performance.performanceMode ?? 'auto'}
                </span>
              </div>
              <div className="text-[10.5px] text-[#cbd5e1] flex items-start gap-2">
                <HardDrive className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" />
                <span>
                  Target desktop tuning for <strong>Windows 10/11 64-bit · 8 GB RAM · 256 GB SSD · Intel Arc GPU</strong>: caps working RAM at 2 GB, uses 512 px tiled cache (256 MB), enables GPU acceleration + streaming exports, and never loads 100 GB files into RAM.
                </span>
              </div>
              <button
                type="button"
                onClick={handleApplyWindows8GbArcProfile}
                className="w-full py-1.5 rounded bg-emerald-700/70 hover:bg-emerald-600/80 text-white text-[11px] font-medium cursor-pointer"
              >
                Apply Windows 8GB RAM · 256GB SSD · Intel Arc Profile
              </button>
            </div>

            {notice && (
              <div className="rounded bg-emerald-950/50 border border-emerald-700/60 px-3 py-1.5 text-[11px] text-emerald-200">
                {notice}
              </div>
            )}
          </div>
        </div>

        {/* Pinned Footer */}
        <div className="px-4 py-2.5 bg-[#22252c] border-t border-[#2f333d] flex flex-wrap items-center justify-between gap-2 shrink-0">
          <button
            type="button"
            onClick={handleResetDefaults}
            className="px-2.5 py-1.5 rounded bg-[#272a33] hover:bg-[#323640] text-[11px] flex items-center gap-1 cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" /> Reset
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded bg-[#272a33] hover:bg-[#323640] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                onApplyToActive({
                  widthPx,
                  heightPx,
                  dpi: safeDpi,
                  colorMode,
                  printProduction: printCfg,
                  softProofing: softProof,
                });
                onClose();
              }}
              className="px-3 py-1.5 rounded bg-[#0284c7] hover:bg-[#0369a1] text-white font-medium flex items-center gap-1.5 cursor-pointer"
            >
              <CheckCircle2 className="w-3.5 h-3.5" /> Apply
            </button>
            <button
              type="button"
              onClick={() => {
                onCreateDocument({
                  name: name.trim() || 'Large Format 100x100ft',
                  widthPx,
                  heightPx,
                  dpi: safeDpi,
                  colorMode,
                  background: printCfg.backgroundColor,
                  printProduction: printCfg,
                });
                onClose();
              }}
              className="px-3.5 py-1.5 rounded bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-medium flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" /> Create Document
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
