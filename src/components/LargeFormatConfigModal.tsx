import React, { useEffect, useMemo, useState } from 'react';
import { X, Layers, Download, Sliders, CheckCircle2, AlertTriangle, RefreshCw, Activity } from 'lucide-react';
import { AppPreferences, DocumentState, ResolutionScaleMode } from '../engine/types';
import { ExportFormat, getExportCompatibilityWarnings } from '../engine/fileFormats';
import {
  assessFormatExportFeasibility,
  BROWSER_SINGLE_CANVAS_MAX_DIM,
  detectBrowserCanvasLimits,
  resolveLargeFormatScaleMode,
  validateLargeFormatDocument,
} from '../engine/largeFormatEngine';
import {
  formatBytesCompact,
  getLargeFormatEngineStatus,
  LargeFormatEngineStatus,
} from '../engine/performanceEngine';
import {
  clampDpi,
  DIMENSION_UNITS,
  DimensionUnit,
  fromPixels,
  MAX_SUPPORTED_DPI,
  SELECTABLE_DPI_PRESETS,
} from '../engine/units';
import { RESAMPLING_ALGORITHMS, ResamplingAlgorithm } from '../engine/resampler';
import { buildOptimizedExportDocument, ExportPreFlightResult, loadLastExportCheckpoint, validateExportPreFlight } from '../engine/tiledExporter';
import { getDesktopRuntimeLabel, isTauriDesktop } from '../desktop/tauriBridge';
import { DragGripIndicator, useDraggableDialog } from './FloatingWindow';

interface LargeFormatConfigModalProps {
  doc: DocumentState;
  prefs: AppPreferences;
  onUpdatePrefs: (next: AppPreferences) => void;
  onApplyDocumentResolution: (params: {
    widthPx: number;
    heightPx: number;
    dpi: number;
    scaleMode: ResolutionScaleMode;
    resample: boolean;
    algorithm?: ResamplingAlgorithm;
  }) => void;
  onTriggerExport: (params: {
    format: ExportFormat;
    quality: number;
    strategy: 'original' | 'optimized';
    optimizedDpi?: number;
    useServerSession?: boolean;
    resumeSessionId?: string;
    maxTileDim?: 1024 | 2048 | 4096;
    preferStreaming?: boolean;
  }) => void;
  onClose: () => void;
}

const SCALE_MODES: Array<{ id: ResolutionScaleMode; label: string; desc: string }> = [
  {
    id: 'preserve-quality',
    label: 'Preserve original image quality',
    desc: 'Keep exact logical pixels & DPI intact using Virtual Canvas + Tiled Pyramid.',
  },
  {
    id: 'preserve-physical',
    label: 'Preserve physical dimensions (Resample Pixels)',
    desc: 'Lock physical print size (ft / in / m) and resample raster pixel count from DPI.',
  },
  {
    id: 'preserve-pixels',
    label: 'Preserve pixel dimensions (Print DPI Only)',
    desc: 'Change print DPI without resampling; keeps exact pixel dimensions intact.',
  },
  {
    id: 'custom-dpi',
    label: 'Custom DPI',
    desc: 'Specify custom print DPI (up to 300 DPI) and choose whether to resample pixels.',
  },
];

const EXPORT_FORMAT_OPTIONS: Array<{ value: ExportFormat; label: string }> = [
  { value: 'png', label: 'PNG — Lossless Streaming' },
  { value: 'jpg', label: 'JPEG — Streaming 4:4:4 (≤65,535 px)' },
  { value: 'tiff', label: 'TIFF — Streaming RGBA' },
  { value: 'bigtiff', label: 'BigTIFF — 64-bit Large Image (.btf)' },
  { value: 'svg', label: 'SVG — Resolution-Independent Vector' },
  { value: 'pdf', label: 'PDF — Print Document' },
  { value: 'psd', label: 'PSD — Photoshop Layers (≤30,000 px)' },
  { value: 'psb', label: 'PSB — Large Document Format (≤300,000 px)' },
  { value: 'psd_d', label: 'Native Virtual Master (.psd_d)' },
  { value: 'psdl', label: 'Tiled Large Project (.psdl)' },
];

export const LargeFormatConfigModal: React.FC<LargeFormatConfigModalProps> = ({
  doc,
  prefs,
  onUpdatePrefs,
  onApplyDocumentResolution,
  onTriggerExport,
  onClose,
}) => {
  const { windowRef, dragging, resetPosition, headerProps } = useDraggableDialog();

  const [unit, setUnit] = useState<DimensionUnit>('ft');
  const [scaleMode, setScaleMode] = useState<ResolutionScaleMode>(
    doc.largeFormatConfig?.resolutionMode ?? 'preserve-quality'
  );
  const [dpiInput, setDpiInput] = useState<string>(String(clampDpi(doc.dpi || 72)));
  const [resampleEnabled, setResampleEnabled] = useState<boolean>(
    (doc.largeFormatConfig?.resolutionMode ?? 'preserve-quality') === 'preserve-physical'
  );
  const [resamplingAlgo, setResamplingAlgo] = useState<ResamplingAlgorithm>(
    prefs.tools.interpolation ?? 'bicubic'
  );
  const [maxPhysicalFeet, setMaxPhysicalFeet] = useState<number>(
    prefs.performance.maxPhysicalFeet ?? 100
  );
  const [maxVirtualPx, setMaxVirtualPx] = useState<number>(
    prefs.performance.maxVirtualPx ?? 360_000
  );
  const [virtualCanvasEnabled, setVirtualCanvasEnabled] = useState<boolean>(
    prefs.performance.enableVirtualCanvas !== false
  );
  const [tiledRenderingEnabled, setTiledRenderingEnabled] = useState<boolean>(
    prefs.performance.enableTiledRendering !== false
  );
  const [tileSize, setTileSize] = useState<'auto' | 256 | 512 | 1024 | 2048>(
    prefs.performance.tileSize ?? 'auto'
  );
  const [exportTileSize, setExportTileSize] = useState<1024 | 2048 | 4096>(
    prefs.performance.exportTileSize ?? 4096
  );
  const [preferStreamingExport, setPreferStreamingExport] = useState<boolean>(
    prefs.performance.preferStreamingExport !== false
  );
  const [preserveOriginalResolution, setPreserveOriginalResolution] = useState<boolean>(
    prefs.performance.preserveOriginalResolution !== false
  );
  const [exportFormat, setExportFormat] = useState<ExportFormat>('png');
  const [useServerSession, setUseServerSession] = useState<boolean>(false);
  const [optimizedMaxDim, setOptimizedMaxDim] = useState<number>(16_384);
  const browserLimits = useMemo(() => detectBrowserCanvasLimits(), []);
  const lastCheckpoint = useMemo(() => loadLastExportCheckpoint(), []);
  const [engineStatus, setEngineStatus] = useState<LargeFormatEngineStatus>(() =>
    getLargeFormatEngineStatus(doc, prefs)
  );
  const [preFlight, setPreFlight] = useState<ExportPreFlightResult | null>(null);
  const runtimeLabel = useMemo(() => getDesktopRuntimeLabel(), []);

  useEffect(() => {
    setEngineStatus(getLargeFormatEngineStatus(doc, prefs));
    const timer = window.setInterval(() => {
      setEngineStatus(getLargeFormatEngineStatus(doc, prefs));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [doc, prefs]);

  const parsedDpi = clampDpi(Number(dpiInput) || doc.dpi || 72);

  const resolutionPreview = useMemo(() => {
    const effectiveMode: ResolutionScaleMode =
      scaleMode === 'custom-dpi'
        ? resampleEnabled
          ? 'preserve-physical'
          : 'preserve-pixels'
        : scaleMode;
    return resolveLargeFormatScaleMode({
      widthPx: doc.width,
      heightPx: doc.height,
      currentDpi: clampDpi(doc.dpi || 72),
      mode: effectiveMode,
      targetDpi: parsedDpi,
    });
  }, [doc.width, doc.height, doc.dpi, scaleMode, resampleEnabled, parsedDpi]);

  const validation = useMemo(
    () =>
      validateLargeFormatDocument(
        resolutionPreview.widthPx,
        resolutionPreview.heightPx,
        'px',
        resolutionPreview.dpi,
        doc.colorMode,
        3584,
        10_000_000,
        24,
        {
          maxPhysicalFeet,
          maxVirtualPx,
          enableVirtualCanvas: virtualCanvasEnabled,
          enableTiledRendering: tiledRenderingEnabled,
          clampToVirtualLimit: false,
        }
      ),
    [
      resolutionPreview.widthPx,
      resolutionPreview.heightPx,
      resolutionPreview.dpi,
      doc.colorMode,
      maxPhysicalFeet,
      maxVirtualPx,
      virtualCanvasEnabled,
      tiledRenderingEnabled,
    ]
  );

  const exportFeasibility = useMemo(
    () => assessFormatExportFeasibility(validation.finalPixelWidth, validation.finalPixelHeight, validation.dpi, exportFormat),
    [validation.finalPixelWidth, validation.finalPixelHeight, validation.dpi, exportFormat]
  );

  const compatWarnings = useMemo(
    () => getExportCompatibilityWarnings({ ...doc, width: validation.finalPixelWidth, height: validation.finalPixelHeight, dpi: validation.dpi }, exportFormat, true),
    [doc, validation.finalPixelWidth, validation.finalPixelHeight, validation.dpi, exportFormat]
  );

  useEffect(() => {
    let cancelled = false;
    void validateExportPreFlight(
      validation.finalPixelWidth,
      validation.finalPixelHeight,
      validation.dpi,
      exportFormat,
      { hasNativeDiskStream: isTauriDesktop() }
    ).then((res) => {
      if (!cancelled) setPreFlight(res);
    });
    return () => {
      cancelled = true;
    };
  }, [validation.finalPixelWidth, validation.finalPixelHeight, validation.dpi, exportFormat]);

  const optimizedPreview = useMemo(
    () =>
      buildOptimizedExportDocument(
        { ...doc, width: validation.finalPixelWidth, height: validation.finalPixelHeight, dpi: validation.dpi },
        { maxPixelDim: optimizedMaxDim }
      ),
    [doc, validation.finalPixelWidth, validation.finalPixelHeight, validation.dpi, optimizedMaxDim]
  );

  const persistPrefs = (
    nextVirtual: boolean,
    nextTiled: boolean,
    nextTile: 'auto' | 256 | 512 | 1024 | 2048,
    nextMaxFt: number,
    nextMaxPx: number,
    nextExportTile: 1024 | 2048 | 4096 = exportTileSize,
    nextPreferStreaming: boolean = preferStreamingExport,
    nextLockOriginal: boolean = preserveOriginalResolution
  ) => {
    onUpdatePrefs({
      ...prefs,
      performance: {
        ...prefs.performance,
        enableVirtualCanvas: nextVirtual,
        enableTiledRendering: nextTiled,
        tileSize: nextTile,
        maxPhysicalFeet: nextMaxFt,
        maxVirtualPx: nextMaxPx,
        exportTileSize: nextExportTile,
        preferStreamingExport: nextPreferStreaming,
        preserveOriginalResolution: nextLockOriginal,
      },
    });
  };

  const handleApplyRecommended300Dpi = () => {
    if (scaleMode === 'preserve-quality') {
      setScaleMode('preserve-pixels');
      setResampleEnabled(false);
    }
    setDpiInput('300');
  };

  const shouldResample =
    scaleMode === 'preserve-physical' || (scaleMode === 'custom-dpi' && resampleEnabled);

  const hasChangesToDoc =
    resolutionPreview.widthPx !== doc.width ||
    resolutionPreview.heightPx !== doc.height ||
    resolutionPreview.dpi !== doc.dpi;

  const isMultiLayer = doc.layers.length > 1;
  const displayPhysical = `${fromPixels(validation.finalPixelWidth, unit, validation.dpi).toLocaleString()} × ${fromPixels(validation.finalPixelHeight, unit, validation.dpi).toLocaleString()} ${unit}`;

  return (
    <div className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4">
      <div
        ref={windowRef}
        className="bg-[#1c1e24] border border-[#323640] rounded-lg shadow-2xl w-full max-w-4xl overflow-hidden text-[#e5e7eb] text-[12px]"
      >
        <div
          {...headerProps}
          className={`px-4 py-2.5 bg-[#22252c] border-b border-[#2f333d] flex items-center justify-between select-none ${
            dragging ? 'cursor-grabbing' : 'cursor-grab'
          }`}
        >
          <div className="flex items-center gap-2">
            <Sliders className="w-4 h-4 text-[#60a5fa]" />
            <h3 className="text-[13px] font-semibold">Large-Format Document &amp; Virtual Canvas Configuration</h3>
          </div>
          <div className="flex items-center gap-1.5">
            <DragGripIndicator onReset={resetPosition} />
            <button type="button" onClick={onClose} className="text-[#9ca3af] hover:text-white" aria-label="Close">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-4 grid grid-cols-1 lg:grid-cols-12 gap-4 max-h-[82vh] overflow-y-auto">
          {/* Left Column: Live Metrics + Distinctions + Memory Budget */}
          <div className="lg:col-span-6 space-y-3">
            <div className="bg-[#14161a] border border-[#2c303a] rounded p-3 space-y-2">
              <div className="flex items-center justify-between border-b border-[#23262f] pb-1.5">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9ca3af]">Document &amp; Physical Scale</span>
                <select
                  value={unit}
                  onChange={(e) => setUnit(e.target.value as DimensionUnit)}
                  aria-label="Physical Display Unit"
                  className="bg-[#1c1e24] border border-[#323640] rounded px-1.5 py-0.5 text-[11px] text-[#cbd5e1]"
                >
                  {DIMENSION_UNITS.filter((u) => u.id !== 'px').map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.label} ({u.short})
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 font-mono tabular-nums text-[11px]">
                <div className="text-[#9ca3af] font-sans">Logical Dimensions</div>
                <div className="text-right text-white">
                  {validation.finalPixelWidth.toLocaleString()} × {validation.finalPixelHeight.toLocaleString()} px
                </div>

                <div className="text-[#9ca3af] font-sans">Physical Dimensions</div>
                <div className="text-right text-[#cbd5e1]">{displayPhysical}</div>

                <div className="text-[#9ca3af] font-sans">Metric / Imperial</div>
                <div className="text-right text-[#9ca3af]">
                  {validation.widthM.toLocaleString()} × {validation.heightM.toLocaleString()} m · {validation.widthFt.toLocaleString()} × {validation.heightFt.toLocaleString()} ft
                </div>

                <div className="text-[#9ca3af] font-sans">Current DPI / PPI</div>
                <div className="text-right text-sky-300">{validation.dpi} DPI</div>

                <div className="text-[#9ca3af] font-sans">Estimated Pixel Count</div>
                <div className="text-right text-white">
                  {validation.megapixels.toLocaleString()} MP
                </div>

                <div className="text-[#9ca3af] font-sans">Rendering Mode</div>
                <div className="text-right text-emerald-400">
                  {virtualCanvasEnabled
                    ? tiledRenderingEnabled
                      ? 'Virtual Canvas + Tiled Worker'
                      : 'Virtual Canvas'
                    : 'Direct Canvas'}
                </div>

                <div className="text-[#9ca3af] font-sans">Naive Uncompressed RAM</div>
                <div className="text-right text-amber-300">
                  {formatBytesCompact(validation.naiveFullLayerBytes)} / layer
                </div>

                <div className="text-[#9ca3af] font-sans">Memory-Efficient Tiled Processing</div>
                <div className="text-right text-emerald-300">
                  {formatBytesCompact(validation.estActiveTileCacheBytes)} active cache
                </div>
              </div>
            </div>

            {/* Clear Distinction Between Physical Limit vs Virtual Limit vs Browser Canvas Limit */}
            <div className="bg-[#14161a] border border-[#2c303a] rounded p-3 space-y-2 text-[11px]">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[#9ca3af]">
                Limit Diagnostics (Physical vs Pixel vs Browser Canvas)
              </div>

              <div className="flex items-start justify-between gap-2">
                <span className="text-[#cbd5e1]">
                  1. Physical Target ({maxPhysicalFeet} ft max)
                </span>
                <span className={`font-mono tabular-nums ${validation.exceedsMaxFeet ? 'text-amber-300' : 'text-emerald-400'}`}>
                  {validation.widthFt.toLocaleString()} ft {validation.exceedsMaxFeet ? '(Exceeds Target)' : '(OK)'}
                </span>
              </div>

              <div className="flex items-start justify-between gap-2">
                <span className="text-[#cbd5e1]">
                  2. Virtual Pixel Threshold ({maxVirtualPx.toLocaleString()} px)
                </span>
                <span className={`font-mono tabular-nums ${validation.exceedsVirtualLimit ? 'text-sky-300' : 'text-emerald-400'}`}>
                  {Math.max(validation.finalPixelWidth, validation.finalPixelHeight).toLocaleString()} px {validation.exceedsVirtualLimit ? '(Virtual Coordinates Active)' : '(OK)'}
                </span>
              </div>

              <div className="flex items-start justify-between gap-2">
                <span className="text-[#cbd5e1]">
                  3. Browser Single-Canvas Ceiling ({BROWSER_SINGLE_CANVAS_MAX_DIM.toLocaleString()} px / 64 MP)
                </span>
                <span className={`font-mono tabular-nums ${validation.exceedsBrowserCanvasLimit ? 'text-sky-300' : 'text-emerald-400'}`}>
                  {validation.exceedsBrowserCanvasLimit ? 'Tiled / Streaming Required' : 'Single Canvas OK'}
                </span>
              </div>

              {validation.warnings.length > 0 && (() => {
                const isCalmInfo = !validation.exceedsMaxFeet && virtualCanvasEnabled && tiledRenderingEnabled;
                return (
                  <div
                    className={`mt-2 rounded p-2 text-[10.5px] space-y-1 border ${
                      isCalmInfo
                        ? 'bg-[#121926]/95 border-sky-700/60 text-sky-100'
                        : 'bg-amber-950/35 border-amber-700/60 text-amber-200'
                    }`}
                  >
                    {validation.warnings.map((w, i) => (
                      <div key={i} className="flex gap-1.5">
                        {isCalmInfo ? (
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5 text-sky-400" />
                        ) : (
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-400" />
                        )}
                        <span>{w}</span>
                      </div>
                    ))}
                  </div>
                );
              })()}
            </div>

            {/* Live Engine Status */}
            <div className="bg-[#14161a] border border-[#2c303a] rounded p-3 space-y-2">
              <div className="flex items-center justify-between border-b border-[#23262f] pb-1.5">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9ca3af] flex items-center gap-1.5">
                  <Activity className="w-3.5 h-3.5 text-emerald-400" /> Live Engine Status
                </span>
                <span className="text-[10px] font-mono text-emerald-400">
                  Max {engineStatus.maxDpi} DPI · Streaming Active
                </span>
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-1 font-mono tabular-nums text-[10.5px]">
                <div className="text-[#9ca3af] font-sans">Maximum Resolution</div>
                <div className="text-right text-sky-300">{engineStatus.maxDpi} DPI</div>

                <div className="text-[#9ca3af] font-sans">Virtual Canvas</div>
                <div className={`text-right ${engineStatus.virtualCanvasEnabled ? 'text-emerald-400' : 'text-amber-300'}`}>
                  {engineStatus.virtualCanvasEnabled ? 'Enabled' : 'Disabled'}
                </div>

                <div className="text-[#9ca3af] font-sans">Tiled Rendering</div>
                <div className={`text-right ${engineStatus.tiledRenderingEnabled ? 'text-emerald-400' : 'text-amber-300'}`}>
                  {engineStatus.tiledRenderingEnabled ? 'Enabled' : 'Disabled'}
                </div>

                <div className="text-[#9ca3af] font-sans">GPU Acceleration</div>
                <div className={`text-right ${engineStatus.gpuAccelerationAvailable ? 'text-emerald-400' : 'text-amber-300'}`}>
                  {engineStatus.gpuAccelerationAvailable ? 'Available' : 'Unavailable'} ({engineStatus.gpuBackendLabel})
                </div>

                <div className="text-[#9ca3af] font-sans">Memory Management</div>
                <div className="text-right text-emerald-300">
                  Active ({engineStatus.ramUsedMb} / {engineStatus.ramBudgetMb} MB)
                </div>

                <div className="text-[#9ca3af] font-sans">Tile Cache</div>
                <div className={`text-right ${engineStatus.tileCacheActive ? 'text-emerald-400' : 'text-[#9ca3af]'}`}>
                  {engineStatus.tileCacheActive ? 'Active' : 'Idle'} (RAM {engineStatus.ramCachedTiles} · Disk {engineStatus.diskCachedTiles})
                </div>

                <div className="text-[#9ca3af] font-sans">Export Engine</div>
                <div className="text-right text-emerald-400">Active ({engineStatus.exportEngine})</div>

                <div className="text-[#9ca3af] font-sans">Maximum Canvas Dimensions</div>
                <div className="text-right text-[#cbd5e1]">Hardware and Storage Dependent</div>
              </div>
              <div className="text-[10px] font-mono text-[#9ca3af] pt-1 border-t border-[#23262f]">
                {runtimeLabel} · Single-Canvas Probe: {browserLimits.maxDim.toLocaleString()} px ({browserLimits.source}) · Virtual Limit: {maxVirtualPx.toLocaleString()} px
              </div>
            </div>

            {/* Virtual Canvas & Tiled Rendering Controls */}
            <div className="bg-[#14161a] border border-[#2c303a] rounded p-3 space-y-2.5 text-[11px]">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9ca3af] flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-[#60a5fa]" /> Engine &amp; Tile Controls
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      const next = !virtualCanvasEnabled;
                      setVirtualCanvasEnabled(next);
                      persistPrefs(next, tiledRenderingEnabled, tileSize, maxPhysicalFeet, maxVirtualPx);
                    }}
                    className={`px-2 py-1 rounded border text-[10.5px] cursor-pointer ${
                      virtualCanvasEnabled
                        ? 'bg-emerald-950/50 border-emerald-700/70 text-emerald-300'
                        : 'bg-[#2563eb] border-[#3b82f6] text-white'
                    }`}
                  >
                    {virtualCanvasEnabled ? 'Virtual Canvas Enabled' : 'Enable virtual canvas'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const next = !tiledRenderingEnabled;
                      setTiledRenderingEnabled(next);
                      if (next) setVirtualCanvasEnabled(true);
                      persistPrefs(next ? true : virtualCanvasEnabled, next, tileSize, maxPhysicalFeet, maxVirtualPx);
                    }}
                    className={`px-2 py-1 rounded border text-[10.5px] cursor-pointer ${
                      tiledRenderingEnabled
                        ? 'bg-emerald-950/50 border-emerald-700/70 text-emerald-300'
                        : 'bg-[#2563eb] border-[#3b82f6] text-white'
                    }`}
                  >
                    {tiledRenderingEnabled ? 'Tiled Rendering Enabled' : 'Enable tiled rendering'}
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <label className="space-y-1">
                  <span className="text-[10px] text-[#9ca3af]">Tile Dimension</span>
                  <select
                    value={String(tileSize)}
                    onChange={(e) => {
                      const v = e.target.value === 'auto' ? 'auto' : (Number(e.target.value) as 256 | 512 | 1024 | 2048);
                      setTileSize(v);
                      persistPrefs(virtualCanvasEnabled, tiledRenderingEnabled, v, maxPhysicalFeet, maxVirtualPx);
                    }}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 font-mono"
                  >
                    <option value="auto">Auto (RAM-aware)</option>
                    <option value="256">256 × 256 px</option>
                    <option value="512">512 × 512 px</option>
                    <option value="1024">1024 × 1024 px</option>
                    <option value="2048">2048 × 2048 px</option>
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-[10px] text-[#9ca3af]">Max Physical Limit (ft)</span>
                  <input
                    type="number"
                    min={1}
                    max={10000}
                    value={maxPhysicalFeet}
                    onChange={(e) => {
                      const next = Math.max(1, Number(e.target.value) || 100);
                      setMaxPhysicalFeet(next);
                      persistPrefs(virtualCanvasEnabled, tiledRenderingEnabled, tileSize, next, maxVirtualPx);
                    }}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 font-mono tabular-nums"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[10px] text-[#9ca3af]">Virtual Limit (px)</span>
                  <input
                    type="number"
                    min={16384}
                    max={10000000}
                    step={10000}
                    value={maxVirtualPx}
                    onChange={(e) => {
                      const next = Math.max(16384, Number(e.target.value) || 360_000);
                      setMaxVirtualPx(next);
                      persistPrefs(virtualCanvasEnabled, tiledRenderingEnabled, tileSize, maxPhysicalFeet, next);
                    }}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 font-mono tabular-nums"
                  />
                </label>
              </div>
            </div>
          </div>

          {/* Right Column: DPI Calculator, Scale Modes, Export Actions */}
          <div className="lg:col-span-6 space-y-3">
            {/* Resolution / DPI Strategy */}
            <div className="bg-[#14161a] border border-[#2c303a] rounded p-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9ca3af]">
                  DPI &amp; Physical Scale Calculator (Max {MAX_SUPPORTED_DPI} DPI)
                </span>
                <button
                  type="button"
                  onClick={handleApplyRecommended300Dpi}
                  className="px-2.5 py-1 rounded bg-[#1d4ed8] hover:bg-[#2563eb] text-white text-[11px] font-medium cursor-pointer shrink-0"
                >
                  Apply Recommended 300 DPI
                </button>
              </div>

              <div className="grid grid-cols-1 gap-1.5">
                {SCALE_MODES.map((m) => (
                  <label
                    key={m.id}
                    className={`flex items-start gap-2 p-2 rounded border cursor-pointer ${
                      scaleMode === m.id
                        ? 'bg-[#1e293b]/70 border-[#3b82f6] text-white'
                        : 'bg-[#181a20] border-[#292d36] text-[#cbd5e1] hover:border-[#3b82f6]/50'
                    }`}
                  >
                    <input
                      type="radio"
                      name="lf-scale-mode"
                      checked={scaleMode === m.id}
                      onChange={() => {
                        setScaleMode(m.id);
                        if (m.id === 'preserve-physical') setResampleEnabled(true);
                        else if (m.id === 'preserve-pixels') setResampleEnabled(false);
                      }}
                      className="mt-0.5 accent-[#3b82f6]"
                    />
                    <div>
                      <div className="font-medium text-[11.5px]">{m.label}</div>
                      <div className="text-[10px] text-[#9ca3af]">{m.desc}</div>
                    </div>
                  </label>
                ))}
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[10.5px]">
                  <span className="text-[#9ca3af]">Selectable DPI Presets</span>
                  <span className="font-mono text-[#9ca3af]">Max {MAX_SUPPORTED_DPI} DPI</span>
                </div>
                <div className="flex flex-wrap gap-1">
                  {SELECTABLE_DPI_PRESETS.map((presetDpi) => (
                    <button
                      key={presetDpi}
                      type="button"
                      disabled={scaleMode === 'preserve-quality'}
                      onClick={() => setDpiInput(String(presetDpi))}
                      className={`px-2 py-0.5 rounded border font-mono text-[10.5px] tabular-nums cursor-pointer disabled:opacity-45 ${
                        parsedDpi === presetDpi
                          ? 'bg-[#2563eb] border-[#3b82f6] text-white'
                          : 'bg-[#181a20] border-[#2c303a] text-[#cbd5e1] hover:border-[#3b82f6]'
                      }`}
                    >
                      {presetDpi} DPI
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 items-end pt-0.5">
                <label className="space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Target DPI (1–{MAX_SUPPORTED_DPI})</span>
                  <input
                    type="number"
                    min={1}
                    max={MAX_SUPPORTED_DPI}
                    value={dpiInput}
                    disabled={scaleMode === 'preserve-quality'}
                    onChange={(e) => setDpiInput(e.target.value)}
                    onBlur={() => setDpiInput(String(clampDpi(Number(dpiInput) || doc.dpi || 72)))}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1.5 font-mono tabular-nums disabled:opacity-50"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Resampling Algorithm</span>
                  <select
                    value={resamplingAlgo}
                    disabled={!shouldResample}
                    onChange={(e) => setResamplingAlgo(e.target.value as ResamplingAlgorithm)}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1.5 text-[11px] disabled:opacity-50"
                  >
                    {RESAMPLING_ALGORITHMS.map((alg) => (
                      <option key={alg.id} value={alg.id}>
                        {alg.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {scaleMode === 'custom-dpi' && (
                <label className="flex items-center gap-2 text-[11px] text-[#cbd5e1] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={resampleEnabled}
                    onChange={(e) => setResampleEnabled(e.target.checked)}
                    className="accent-[#3b82f6]"
                  />
                  <span>Resample pixel dimensions (uncheck to change print resolution without resampling)</span>
                </label>
              )}

              {hasChangesToDoc && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      onApplyDocumentResolution({
                        widthPx: resolutionPreview.widthPx,
                        heightPx: resolutionPreview.heightPx,
                        dpi: resolutionPreview.dpi,
                        scaleMode,
                        resample: shouldResample,
                        algorithm: resamplingAlgo,
                      });
                    }}
                    className="px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium flex items-center gap-1 cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" /> Apply to Document
                  </button>
                </div>
              )}

              <div className="text-[10.5px] text-sky-300 font-mono bg-[#181a20] border border-[#292d36] rounded px-2.5 py-1.5">
                {resolutionPreview.summary} · Max @ {MAX_SUPPORTED_DPI} DPI ({maxPhysicalFeet} ft): {Math.round(maxPhysicalFeet * 12 * MAX_SUPPORTED_DPI).toLocaleString()} px
              </div>
            </div>

            {/* Export Options & Verified Actions */}
            <div className="bg-[#14161a] border border-[#2c303a] rounded p-3 space-y-2.5">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[#9ca3af]">
                High-Resolution Export Pipeline ({isMultiLayer ? `${doc.layers.length} layers` : 'Single layer'})
              </div>

              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[10px] text-[#9ca3af]">Export Format</span>
                  <select
                    value={exportFormat}
                    onChange={(e) => setExportFormat(e.target.value as ExportFormat)}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1.5 text-[11px]"
                  >
                    {EXPORT_FORMAT_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-[10px] text-[#9ca3af]">Optimized Max Edge (px)</span>
                  <select
                    value={optimizedMaxDim}
                    onChange={(e) => setOptimizedMaxDim(Number(e.target.value))}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1.5 font-mono text-[11px]"
                  >
                    <option value={8192}>8,192 px (Fast Print)</option>
                    <option value={16384}>16,384 px (Hi-Res Browser)</option>
                    <option value={21600}>21,600 px (100 ft @ 18 DPI)</option>
                    <option value={32768}>32,768 px (Streaming Banner)</option>
                  </select>
                </label>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[10px] text-[#9ca3af]">Export Strip Tile Size</span>
                  <select
                    value={String(exportTileSize)}
                    onChange={(e) => {
                      const next = Number(e.target.value) as 1024 | 2048 | 4096;
                      setExportTileSize(next);
                      persistPrefs(virtualCanvasEnabled, tiledRenderingEnabled, tileSize, maxPhysicalFeet, maxVirtualPx, next, preferStreamingExport, preserveOriginalResolution);
                    }}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 font-mono text-[11px]"
                  >
                    <option value="1024">1,024 × 1,024 px (Low RAM)</option>
                    <option value="2048">2,048 × 2,048 px (Balanced)</option>
                    <option value="4096">4,096 × 4,096 px (Fast Streaming)</option>
                  </select>
                </label>

                <div className="space-y-1.5 pt-1 text-[10.5px]">
                  <label className="flex items-center gap-2 text-[#cbd5e1] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={preferStreamingExport}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setPreferStreamingExport(next);
                        persistPrefs(virtualCanvasEnabled, tiledRenderingEnabled, tileSize, maxPhysicalFeet, maxVirtualPx, exportTileSize, next, preserveOriginalResolution);
                      }}
                      className="accent-[#3b82f6]"
                    />
                    <span>Streaming Bypass (&gt;16k/64MP)</span>
                  </label>
                  <label className="flex items-center gap-2 text-[#cbd5e1] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={preserveOriginalResolution}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setPreserveOriginalResolution(next);
                        persistPrefs(virtualCanvasEnabled, tiledRenderingEnabled, tileSize, maxPhysicalFeet, maxVirtualPx, exportTileSize, preferStreamingExport, next);
                      }}
                      className="accent-[#3b82f6]"
                    />
                    <span>Lock Original Resolution</span>
                  </label>
                </div>
              </div>

              {(exportFormat === 'png' || exportFormat === 'tiff' || exportFormat === 'bigtiff') && (
                <label className="flex items-center gap-2 text-[11px] text-[#cbd5e1] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={useServerSession}
                    onChange={(e) => setUseServerSession(e.target.checked)}
                    className="accent-[#3b82f6]"
                  />
                  <span>Use Resumable Server Streaming Encoder (disk-backed chunk recovery for giant rasters)</span>
                </label>
              )}

              <div className="text-[10.5px] bg-[#181a20] border border-[#292d36] rounded px-2.5 py-2 space-y-1">
                <div className={exportFeasibility.exceedsBrowserHeapBudget ? 'text-amber-200' : 'text-sky-200'}>
                  {exportFeasibility.message}
                </div>
                <div className="text-emerald-300 font-mono">
                  Optimized Option: {optimizedPreview.summary}
                </div>
                {preFlight && (
                  <div className="text-[#cbd5e1] font-mono text-[10px]">
                    Pre-Flight Est.: {formatBytesCompact(preFlight.estimatedBytes)} output · {formatBytesCompact(preFlight.rawRgbaBytes)} raw RGBA
                    {preFlight.availableStorageBytes !== undefined
                      ? ` · ${formatBytesCompact(preFlight.availableStorageBytes)} storage free`
                      : ''}
                    {preFlight.requiresStreaming ? ' · Streaming active' : ''}
                  </div>
                )}
                {preFlight?.errors.map((e, i) => (
                  <div key={`pf-err-${i}`} className="text-red-300 font-medium">
                    {e}
                  </div>
                ))}
                {preFlight?.warnings.map((w, i) => (
                  <div key={`pf-warn-${i}`} className="text-sky-200/90">
                    {w}
                  </div>
                ))}
                {compatWarnings.map((w, i) => (
                  <div key={i} className="text-amber-300/90">
                    {w}
                  </div>
                ))}
              </div>

              {lastCheckpoint && (
                <div className="flex items-center justify-between gap-2 bg-sky-950/40 border border-sky-700/60 rounded px-2.5 py-1.5 text-[10.5px]">
                  <span className="text-sky-200">
                    Interrupted {lastCheckpoint.format.toUpperCase()} export ({lastCheckpoint.completedBands}/{lastCheckpoint.totalBands} bands saved)
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      onTriggerExport({
                        format: lastCheckpoint.format,
                        quality: 0.92,
                        strategy: 'original',
                        useServerSession: true,
                        resumeSessionId: lastCheckpoint.sessionId,
                        maxTileDim: exportTileSize,
                        preferStreaming: preferStreamingExport,
                      });
                      onClose();
                    }}
                    className="px-2 py-0.5 rounded bg-sky-600 hover:bg-sky-500 text-white flex items-center gap-1 cursor-pointer shrink-0"
                  >
                    <RefreshCw className="w-3 h-3" /> Resume Export
                  </button>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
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
                    onTriggerExport({
                      format: exportFormat,
                      quality: 0.92,
                      strategy: 'optimized',
                      optimizedDpi: optimizedPreview.doc.dpi,
                      useServerSession,
                      maxTileDim: exportTileSize,
                      preferStreaming: preferStreamingExport,
                    });
                    onClose();
                  }}
                  className="px-3 py-1.5 rounded bg-[#0284c7] hover:bg-[#0369a1] text-white font-medium flex items-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" /> Export optimized version
                </button>
                <button
                  type="button"
                  disabled={Boolean(
                    (exportFeasibility.exceedsBrowserHeapBudget && !useServerSession && !isTauriDesktop()) ||
                    (preFlight && !preFlight.ok && !isTauriDesktop())
                  )}
                  title={
                    exportFeasibility.exceedsBrowserHeapBudget && !useServerSession && !isTauriDesktop()
                      ? 'Original raster pixel count exceeds single browser file limits. Select SVG / .psd_d, Enable Server Streaming, or Export Optimized Version.'
                      : 'Original-Resolution Export — No Silent Downscaling'
                  }
                  onClick={() => {
                    onTriggerExport({
                      format: exportFormat,
                      quality: 0.92,
                      strategy: 'original',
                      useServerSession,
                      maxTileDim: exportTileSize,
                      preferStreaming: preferStreamingExport,
                    });
                    onClose();
                  }}
                  className="px-3 py-1.5 rounded bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-45 disabled:cursor-not-allowed text-white font-medium flex items-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" /> Export at original dimensions
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
