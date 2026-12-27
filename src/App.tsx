import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X, Plus, AlertTriangle, CheckCircle2, ZoomIn, ZoomOut, Maximize2 } from 'lucide-react';
import {
  AdjustmentParams,
  AdjustmentType,
  AppPreferences,
  BlendMode,
  BrushSettings,
  ColorMode,
  CropPendingState,
  DirtyRect,
  DocumentState,
  HistoryEntry,
  Layer,
  LayerStyleSectionId,
  LayerStyles,
  PixelBuffer,
  RecordedAction,
  SelectionMask,
  TextData,
  ToolId,
  VectorPath,
} from './engine/types';
import { clearAllMemoryPools } from './engine/memoryPool';
import {
  cloneLayer,
  cloneLayers,
  cloneLayersForHistory,
  clonePixelBuffer,
  compositeLayersHeadless,
  createLayerMask,
  createPixelBuffer,
  createWhiteMask,
  defaultTransform,
  getLayerBounds,
  markPixelBufferDirty,
  rasterizeLayerToBuffer,
  renderDocumentToCanvas,
} from './engine/compositor';
import { alignLayersInDocument, AlignReferenceMode } from './engine/align';
import {
  ADJUSTMENT_LABELS,
  applyAdjustmentToBuffer,
  applyAutoColor,
  applyAutoContrast,
  applyAutoTone,
  createDefaultAdjustmentParams,
} from './engine/adjustments';
import { applyFilterToBuffer, FilterId, FilterParams } from './engine/filters';
import { applyContentAwareFillSelection } from './engine/retouching';
import {
  clearSelectionPixels,
  computeSelectionBounds,
  createSelectAll,
  expandOrContractSelection,
  featherSelection,
  fillSelectionPixels,
  invertSelection,
  selectByColorRange,
  selectionToPath,
  smoothSelection,
  strokeSelectionPixels,
} from './engine/selection';
import {
  applySelectionCutOnBuffer,
  ClipboardPayload,
  extractSelectionPixels,
  hasComplexLayerTransform,
} from './engine/clipboard';
import {
  getToolAutoLayerBaseName,
  nextNumberedLayerName,
  resolveAutoUpdatedLayerName,
} from './engine/layerNaming';
import {
  decodeBMP,
  decodeTIFF,
  decodeTiffOrBigTiffFromBlob,
  deserializeNativeProject,
  exportDocumentAsBlob,
  ExportFormat,
  decodeTIFFWithLayers,
  extractLayeredPdfDocument,
  importPsdBuffer,
  serializeDocumentInternal,
  serializeNativeProject,
} from './engine/fileFormats';
import { backgroundTaskManager, BackgroundTaskRecord } from './engine/taskManager';
import {
  assessLargeProjectSupport,
  diskTilePager,
  getRealStorageQuotaStatus,
  inspectLargeFileFromBlob,
  openTiledProjectFromBlob,
} from './engine/largeFileSystem';
import {
  DEFAULT_PREFERENCES,
  RecentProjectRecord,
  loadAutosaveDocuments,
  loadCustomBrushes,
  loadCustomSwatches,
  loadPreferences,
  loadRecentProjects,
  loadSavedActions,
  loadStoredFileHandle,
  saveActions,
  saveAutosaveDocuments,
  saveCustomBrushes,
  saveCustomSwatches,
  savePreferences,
  saveRecentProject,
  saveStoredFileHandle,
} from './engine/storage';
import {
  LinkedFileInfo,
  WritableFileHandleLike,
  ensureReadWritePermission,
  inferFormatFromFileName,
  overwriteHandleWithBlob,
  pickOpenFilesWithHandles,
  pickSaveHandleForDoc,
} from './engine/fileHandles';
import { createDocumentFromDimensions, createStarterStudioDocument, DesignTemplate } from './engine/templates';
import { TopMenuBar, TopMenuDefinition } from './components/TopMenuBar';
import { LeftToolbar } from './components/LeftToolbar';
import { ToolOptionsBar, ToolOptionsState } from './components/ToolOptionsBar';
import { CanvasNudgeHandle, CanvasWorkspace } from './components/CanvasWorkspace';
import { computeNudgeDelta } from './engine/nudge';
import { installPhotoshopScrubbyController } from './utils/scrubController';
import { InfoReadoutHandle, PanelId, RightPanelDock } from './components/RightPanelDock';
import { AiStudioModal } from './components/AiStudioModal';
import { CameraRawModal, FilterModal, LiquifyModal, PortraitRetouchModal } from './components/StudioModals';
import {
  BatchModal,
  ExportModal,
  LayerStyleModal,
  NewProjectModal,
  PreferencesModal,
  SaveAsModal,
  SaveAsRequest,
} from './components/AdvancedModals';
import { HomeView } from './components/HomeView';
import { DeviceLockerModal } from './components/DeviceLockerModal';
import { AdminPanelModal, AdminPasswordGateModal } from './components/AdminPanelModal';
import {
  evaluateLicenseAccess,
  getLocalLicenseState,
  mergeLicenseRecords,
  saveLocalLicenseState,
} from './utils/licenseManager';
import { checkRemoteLicenseKeyStatus, subscribeToRemoteLicenseKey } from './utils/licenseCloudSync';
import { WarpTextModal } from './components/WarpTextModal';
import { LayerDropPosition, reorderLayers } from './engine/layerReorder';
import { VerificationMatrixModal } from './components/VerificationMatrixModal';
import { PerformanceMonitorModal } from './components/PerformanceMonitorModal';
import { CloudStorageModal } from './components/CloudStorageModal';
import { CloudConnectionState, CloudProjectSummary, cloudSyncClient } from './engine/cloudSyncClient';
import {
  getProfileBudget,
  perfMetrics,
  probeWebGpuCapabilitiesAsync,
  resolveEffectiveProfile,
} from './engine/performanceEngine';
import { LargeFormatConfigModal } from './components/LargeFormatConfigModal';
import { FrameworkBorderModal } from './components/FrameworkBorderModal';
import { DocumentSettingsModal } from './components/DocumentSettingsModal';
import { computeTileDelta, recordHistoryEntry, resolveHistoryNavigation } from './engine/historyManager';
import { applyCropToDocumentState } from './engine/cropAndVector';
import { DragGripIndicator, DraggableModalShell } from './components/FloatingWindow';
import {
  DIMENSION_UNITS,
  DimensionUnit,
  MAX_RASTER_BUFFER_PX,
  MAX_SUPPORTED_DPI,
  MAX_VIRTUAL_CANVAS_DIMENSION_PX,
  SELECTABLE_DPI_PRESETS,
  VIRTUAL_BG_PIXEL_THRESHOLD,
  clampDpi,
  computeWorkingRasterDimensions,
  convertUnitValue,
  formatPhysicalDimensions,
  formatZoomPct,
  fromPixels,
  toPixels,
} from './engine/units';
import {
  RESAMPLING_ALGORITHMS,
  ResamplingAlgorithm,
  resampleGrayMask,
  resamplePixelBuffer,
} from './engine/resampler';
import {
  BROWSER_SINGLE_CANVAS_MAX_DIM,
  BROWSER_SINGLE_CANVAS_MAX_PIXELS,
  computeDynamicMinZoom,
  computeFitSelectionViewport,
  computeFitZoomForViewport,
  detectBrowserCanvasLimits,
  MAX_ZOOM,
} from './engine/largeFormatEngine';
import {
  buildOptimizedExportDocument,
  exportDocumentInStrips,
  TiledExportProgress,
  validateExportPreFlight,
  verifyExportedBlob,
  WritableChunkStream,
} from './engine/tiledExporter';
import { isTauriDesktop, toggleNativeFullscreen } from './desktop/tauriBridge';
import {
  buildDisplayProxyFromBlob,
  needsTiledImagePipeline,
  parseImageDimensionsFromBlob,
  tiledSourceRegistry,
} from './engine/tiledImageSource';
import type { TiledImageSourceMeta } from './engine/types';
import {
  PAINTING_OPACITY_TOOLS,
  PHOTOSHOP_BLEND_MODE_SHORTCUTS,
  PHOTOSHOP_SHORTCUT_CATEGORIES,
  PHOTOSHOP_TOOL_SHORTCUT_GROUPS,
  cycleToolInGroup,
  resolveShortcutLetter,
  stepBlendMode,
} from './engine/shortcuts';

type ActiveModal =
  | null
  | { type: 'new'; tab: 'custom' | 'templates' }
  | { type: 'save-as'; asCopy?: boolean }
  | { type: 'export' }
  | { type: 'preferences' }
  | { type: 'batch' }
  | { type: 'ai' }
  | { type: 'filter'; filterId: FilterId }
  | { type: 'liquify' }
  | { type: 'camera-raw' }
  | { type: 'portrait' }
  | { type: 'layer-styles'; layerId: string; tab?: LayerStyleSectionId }
  | { type: 'warp-text'; layerId: string | null }
  | { type: 'image-size' }
  | { type: 'canvas-size' }
  | { type: 'fill' }
  | { type: 'stroke' }
  | { type: 'color-range' }
  | { type: 'doc-properties' }
  | { type: 'shortcuts' }
  | { type: 'verification-matrix' }
  | { type: 'performance-monitor' }
  | { type: 'cloud-storage' }
  | { type: 'large-format-config' }
  | { type: 'framework-border' }
  | { type: 'document-settings' }
  | { type: 'psd-report'; warnings: string[] };

export default function App() {
  const [documents, setDocuments] = useState<DocumentState[]>(() => [createStarterStudioDocument()]);
  const [activeDocId, setActiveDocId] = useState<string>(() => documents[0].id);
  const [deletedDocuments, setDeletedDocuments] = useState<DocumentState[]>([]);
  const [showHome, setShowHome] = useState<boolean>(true);
  const [activeTool, setActiveTool] = useState<ToolId>('brush');
  const [preferences, setPreferences] = useState<AppPreferences>(() => loadPreferences());
  const [brushPresets, setBrushPresets] = useState<BrushSettings[]>(() => loadCustomBrushes());
  const [brush, setBrush] = useState<BrushSettings>(() => loadCustomBrushes()[0]);
  const [foregroundColor, setForegroundColor] = useState<string>('#3B82F6');
  const [backgroundColor, setBackgroundColor] = useState<string>('#0F172A');
  const [swatches, setSwatches] = useState<string[]>(() => loadCustomSwatches());
  const [actions, setActions] = useState<RecordedAction[]>(() => loadSavedActions());
  const [recordingAction, setRecordingAction] = useState(false);
  const [cloudConn, setCloudConn] = useState<{ state: CloudConnectionState; rttMs: number; pendingCount: number }>({
    state: 'offline',
    rttMs: 0,
    pendingCount: 0,
  });
  const [bgTasks, setBgTasks] = useState<BackgroundTaskRecord[]>(() => backgroundTaskManager.getTasks());
  const recordedStepsRef = useRef<RecordedAction['steps']>([]);
  const [copiedLayerStyle, setCopiedLayerStyle] = useState<LayerStyles | null>(null);
  const layerStyleSnapshotRef = useRef<{
    layerId: string;
    styles: LayerStyles;
    blendMode: BlendMode;
    opacity: number;
    fillOpacity: number;
  } | null>(null);

  const [dockWidth, setDockWidth] = useState(() =>
    typeof window !== 'undefined' ? (window.innerWidth < 1200 ? 256 : window.innerWidth < 1440 ? 280 : 304) : 304
  );
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>(() =>
    typeof window !== 'undefined' ? { width: window.innerWidth, height: window.innerHeight } : { width: 1440, height: 900 }
  );
  useEffect(() => {
    let rafId: number | null = null;
    const onResize = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        setViewportSize({ width: window.innerWidth, height: window.innerHeight });
      });
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, []);
  const effectiveUiScale = useMemo(() => {
    if ((preferences.general.screenFitMode ?? 'auto') !== 'auto') {
      return Math.max(0.75, Math.min(1.5, preferences.general.uiScale || 1));
    }
    const { width, height } = viewportSize;
    if (width < 1100 || height < 680) return 0.85;
    if (width < 1380 || height < 768) return 0.92;
    if (width >= 2200) return 1.1;
    return 1;
  }, [preferences.general.screenFitMode, preferences.general.uiScale, viewportSize]);
  const [visiblePanels, setVisiblePanels] = useState<PanelId[]>([
    'navigator', 'info', 'color', 'properties', 'layers', 'character', 'history', 'brushes',
  ]);
  const [panelOrder, setPanelOrder] = useState<PanelId[]>([
    'navigator', 'info', 'color', 'swatches', 'properties', 'layers', 'history', 'brushes', 'character', 'actions', 'channels', 'paths',
  ]);
  const [focusPropertiesToken, setFocusPropertiesToken] = useState(0);

  const [toolOptions, setToolOptions] = useState<ToolOptionsState>(() => ({
    selectionMode: 'replace',
    feather: 0,
    tolerance: loadPreferences().tools.selectionTolerance,
    contiguous: true,
    autoSelectLayer: true,
    autoSelectTarget: 'layer',
    showTransformControls: false,
    deleteCroppedPixels: true,
    contentAwareCrop: false,
    cropWidth: '',
    cropHeight: '',
    cropResolution: '',
    straightenAngle: 0,
    straightenMode: false,
    gradientKind: 'linear',
    gradientPreset: 'fg-bg',
    gradientOpacity: 100,
    gradientReverse: false,
    paintBucketOpacity: 100,
    paintBucketAntiAlias: true,
    paintBucketAllLayers: false,
    toneRange: 'midtones',
    spongeMode: 'saturate',
    smudgeFingerPainting: false,
    shapeFillColor: '#3B82F6',
    shapeStrokeColor: '#FFFFFF',
    shapeStrokeWidth: 2,
    shapeCornerRadius: 16,
    shapeSides: 5,
    customShapeId: 'star-5',
    retouchStrength: 45,
    cropAspect: 'free',
    eraserMode: 'brush',
    eraseToHistory: false,
    bgEraserSampling: 'continuous',
    bgEraserLimits: 'contiguous',
    protectForeground: false,
    magicEraserAntiAlias: true,
    magicEraserSampleAllLayers: false,
    magicEraserOpacity: 100,
    frameShape: 'rectangle',
    artHistoryStyle: 'tight-short',
    artHistoryArea: 48,
    penMode: 'path',
  }));

  const [defaultTextStyle, setDefaultTextStyle] = useState<TextData>({
    text: '',
    fontFamily: 'Plus Jakarta Sans',
    fontSize: 56,
    fontWeight: 700,
    italic: false,
    underline: false,
    strikethrough: false,
    allCaps: false,
    smallCaps: false,
    scaleX: 100,
    scaleY: 100,
    baselineShift: 0,
    letterSpacing: 0,
    lineHeight: 1.2,
    align: 'left',
    orientation: 'horizontal',
    color: '#FFFFFF',
    warp: 'none',
    warpAxis: 'horizontal',
    warpBend: 50,
    warpH: 0,
    warpV: 0,
  });
  const [isEditingText, setIsEditingText] = useState(false);
  const [textCommitSignal, setTextCommitSignal] = useState<{ action: 'commit' | 'cancel'; seq: number }>({
    action: 'commit',
    seq: 0,
  });
  const warpSnapshotRef = useRef<{ layerId: string | null; text: TextData } | null>(null);
  const studioSnapshotRef = useRef<{
    key: string;
    layerId: string | null;
    origPixels: PixelBuffer | null;
    source: PixelBuffer;
    tempLayerId: string | null;
  } | null>(null);
  const [studioSnapshot, setStudioSnapshot] = useState<{
    key: string;
    source: PixelBuffer;
  } | null>(null);

  const [freeTransformActive, setFreeTransformActive] = useState(false);
  const [selectedLayerIds, setSelectedLayerIds] = useState<string[]>([]);
  const [alignReferenceMode, setAlignReferenceMode] = useState<AlignReferenceMode>('auto');
  const [lastTransformDelta, setLastTransformDelta] = useState<{ rotation: number; scaleX: number; scaleY: number } | null>(null);
  const [cropPending, setCropPending] = useState<CropPendingState | null>(null);
  const [splitView, setSplitView] = useState(false);
  const [beforeAfter, setBeforeAfter] = useState(false);
  const [clipboardBuffer, setClipboardBuffer] = useState<ClipboardPayload | null>(null);
  const pathClipboardRef = useRef<{
    path: VectorPath;
    stroke?: { color: string; size: number; hardness: number };
  } | null>(null);
  const [recentProjects, setRecentProjects] = useState<RecentProjectRecord[]>([]);
  const [recoveryCandidates, setRecoveryCandidates] = useState<DocumentState[]>([]);
  const [licenseValid, setLicenseValid] = useState<boolean>(() => {
    return evaluateLicenseAccess(getLocalLicenseState()).valid;
  });
  const [lockReasonMessage, setLockReasonMessage] = useState<string | null>(null);
  const [showAdminModal, setShowAdminModal] = useState<boolean>(false);
  const [showAdminAuthGate, setShowAdminAuthGate] = useState<boolean>(false);
  const showAdminModalRef = useRef<boolean>(showAdminModal);
  showAdminModalRef.current = showAdminModal;

  const triggerLicenseLockout = useCallback((message: string | null) => {
    saveLocalLicenseState({ currentKey: null, adminLoggedIn: false });
    setActiveModal(null);
    setFreeTransformActive(false);
    setCropPending(null);
    setIsEditingText(false);
    setShowAdminModal(false);
    setShowAdminAuthGate(false);
    setLicenseValid(false);
    setLockReasonMessage(message);
  }, []);

  const enforceCurrentLicenseAccess = useCallback(
    (allowWhileAdminOpen = true) => {
      if (allowWhileAdminOpen && showAdminModalRef.current) return true;
      const st = getLocalLicenseState();
      const verdict = evaluateLicenseAccess(st);
      if (!verdict.valid) {
        triggerLicenseLockout(
          verdict.reason === 'expired'
            ? 'Your license key validity period has expired. Please enter a new valid key or sign in as Admin.'
            : verdict.reason === 'blocked'
              ? 'Your license key has been stopped/locked by the administrator.'
              : verdict.reason === 'not_found'
                ? 'Your license key was removed by the administrator.'
                : 'License verification required to continue using Photoshop.D.',
        );
        return false;
      }
      return true;
    },
    [triggerLicenseLockout],
  );

  const handleRequestOpenAdmin = useCallback(() => {
    setShowAdminAuthGate(true);
  }, []);

  // Enforce license expiration every second, on tab/storage changes, and via real-time Firestore listener
  useEffect(() => {
    if (!licenseValid) return;

    const st0 = getLocalLicenseState();
    const activeKey = !st0.adminLoggedIn ? st0.currentKey : null;

    const checkLocalExpiry = () => {
      enforceCurrentLicenseAccess(true);
    };

    const handleRemoteLookup = (
      res: Awaited<ReturnType<typeof checkRemoteLicenseKeyStatus>>,
      fromCache = false,
    ) => {
      const st = getLocalLicenseState();
      if (st.adminLoggedIn || !st.currentKey) return;
      const localRecord = st.keys.find((k) => k.key === st.currentKey);
      if (res.status === 'found') {
        const merged = mergeLicenseRecords(st.keys, [res.record]);
        saveLocalLicenseState({ keys: merged });
        if (!res.record.active || Date.now() >= res.record.expiresAt) {
          enforceCurrentLicenseAccess(true);
        }
      } else if (res.status === 'not_found' && !fromCache && localRecord?.cloudSynced) {
        const filtered = st.keys.filter((k) => k.key !== st.currentKey);
        saveLocalLicenseState({ keys: filtered, currentKey: null, adminLoggedIn: false });
        if (!showAdminModalRef.current) {
          triggerLicenseLockout('Your license key was removed by the administrator.');
        }
      }
    };

    const checkRemoteStatus = async () => {
      const st = getLocalLicenseState();
      if (st.adminLoggedIn || !st.currentKey) return;
      const res = await checkRemoteLicenseKeyStatus(st.currentKey, 2500);
      handleRemoteLookup(res, false);
    };

    // Immediate local + remote check on unlock/boot
    checkLocalExpiry();
    void checkRemoteStatus();

    const unsubscribeRemote = activeKey
      ? subscribeToRemoteLicenseKey(activeKey, (res, fromCache) => {
          handleRemoteLookup(res, fromCache);
        })
      : () => {};

    const localTimer = window.setInterval(checkLocalExpiry, 1000);
    const remoteTimer = window.setInterval(() => void checkRemoteStatus(), 30000);
    const onFocus = () => {
      checkLocalExpiry();
      void checkRemoteStatus();
    };
    const onStorage = () => {
      checkLocalExpiry();
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('storage', onStorage);

    return () => {
      unsubscribeRemote();
      window.clearInterval(localTimer);
      window.clearInterval(remoteTimer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('storage', onStorage);
    };
  }, [licenseValid, enforceCurrentLicenseAccess, triggerLicenseLockout]);
  const [activeModal, setActiveModal] = useState<ActiveModal>(null);
  const activeModalRef = useRef<ActiveModal>(activeModal);
  activeModalRef.current = activeModal;
  const [styleColorPickSignal, setStyleColorPickSignal] = useState<{ color: string; seq: number } | null>(null);
  const handleUserPickForegroundColor = useCallback((hex: string) => {
    const normalized = hex.toUpperCase();
    setForegroundColor(normalized);
    if (activeModalRef.current?.type === 'layer-styles') {
      setStyleColorPickSignal((prev) => ({ color: normalized, seq: (prev?.seq ?? 0) + 1 }));
    }
  }, []);
  const [shortcutQuery, setShortcutQuery] = useState('');
  const savedPanelsBeforeTabRef = useRef<PanelId[] | null>(null);
  const [toast, setToast] = useState<{ kind: 'info' | 'error'; message: string } | null>(null);
  const [renameLayerSignal, setRenameLayerSignal] = useState<{ layerId: string; seq: number } | null>(null);

  // Zero-re-render DOM refs for cursor hover & shared composite canvas for Navigator/Histogram
  const footerCoordsRef = useRef<HTMLSpanElement>(null);
  const infoReadoutRef = useRef<InfoReadoutHandle | null>(null);
  const canvasNudgeRef = useRef<CanvasNudgeHandle | null>(null);
  const compositeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const compositeTimerRef = useRef<number | null>(null);
  const [compositeVersion, setCompositeVersion] = useState(0);

  useEffect(() => installPhotoshopScrubbyController(), []);
  const docsRef = useRef<DocumentState[]>(documents);
  docsRef.current = documents;

  // Modal local inputs for size/fill/stroke/color-range
  const [sizeUnit, setSizeUnit] = useState<DimensionUnit>('px');
  const [sizeInputW, setSizeInputW] = useState('1200');
  const [sizeInputH, setSizeInputH] = useState('800');
  const [sizeDpiInput, setSizeDpiInput] = useState('72');
  const [sizeConstrain, setSizeConstrain] = useState(true);
  const [sizeResample, setSizeResample] = useState(true);
  const [sizeResamplingAlgo, setSizeResamplingAlgo] = useState<ResamplingAlgorithm>('bicubic');
  const [fillColorInput, setFillColorInput] = useState('#3B82F6');
  const [fillOpacityInput, setFillOpacityInput] = useState(100);
  const [strokeWidthInput, setStrokeWidthInput] = useState(4);
  const [fuzzinessInput, setFuzzinessInput] = useState(40);
  const [tiledExportProgress, setTiledExportProgress] = useState<TiledExportProgress | null>(null);
  const tiledExportCancelRef = useRef<boolean>(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const linkedFileHandlesRef = useRef<Map<string, LinkedFileInfo>>(new Map());

  const bindDocFileHandle = useCallback((docId: string, info: LinkedFileInfo) => {
    linkedFileHandlesRef.current.set(docId, info);
    void saveStoredFileHandle(docId, {
      handle: info.handle,
      fileName: info.fileName,
      format: info.format,
      quality: info.quality,
      includeLayers: info.includeLayers,
      includeAlpha: info.includeAlpha,
      updatedAt: Date.now(),
    });
  }, []);
  const importLayerInputRef = useRef<HTMLInputElement>(null);

  const activeDoc = useMemo(
    () => documents.find((d) => d.id === activeDocId) ?? documents[0] ?? null,
    [documents, activeDocId]
  );

  const activeLayer = useMemo(
    () => activeDoc?.layers.find((l) => l.id === activeDoc.activeLayerId) ?? null,
    [activeDoc]
  );

  const activeDocRef = useRef<DocumentState | null>(activeDoc);
  activeDocRef.current = activeDoc;
  const activeLayerRef = useRef<Layer | null>(activeLayer);
  activeLayerRef.current = activeLayer;

  const prevActiveLayerSyncRef = useRef<string | null>(null);
  useEffect(() => {
    const activeId = activeDoc?.activeLayerId ?? null;
    if (!activeId) {
      if (selectedLayerIds.length > 0) setSelectedLayerIds([]);
      prevActiveLayerSyncRef.current = null;
      return;
    }
    if (prevActiveLayerSyncRef.current !== activeId) {
      prevActiveLayerSyncRef.current = activeId;
      if (!selectedLayerIds.includes(activeId)) {
        setSelectedLayerIds([activeId]);
      }
    }
  }, [activeDoc?.activeLayerId, selectedLayerIds]);
  const clipboardRef = useRef<ClipboardPayload | null>(clipboardBuffer);
  clipboardRef.current = clipboardBuffer;
  const copiedStyleRef = useRef<LayerStyles | null>(copiedLayerStyle);
  copiedStyleRef.current = copiedLayerStyle;

  const notify = useCallback((message: string, kind: 'info' | 'error' = 'info') => {
    setToast({ kind, message });
    window.setTimeout(() => {
      setToast((prev) => (prev?.message === message ? null : prev));
    }, 4500);
  }, []);

  const [profileAvatar, setProfileAvatar] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      return localStorage.getItem('photoshop_d_profile_avatar_v1') || null;
    } catch {
      return null;
    }
  });

  const handleUpdateProfileAvatar = useCallback((dataUrl: string | null) => {
    setProfileAvatar(dataUrl);
    if (typeof window !== 'undefined') {
      try {
        if (dataUrl) localStorage.setItem('photoshop_d_profile_avatar_v1', dataUrl);
        else localStorage.removeItem('photoshop_d_profile_avatar_v1');
      } catch {
        // ignore storage quota errors
      }
    }
    notify(dataUrl ? 'Profile picture updated successfully!' : 'Profile picture removed');
  }, [notify]);

  const computeFitZoom = useCallback(
    (docW: number, docH: number, mode: 'contain' | 'width' | 'height' = 'contain') => {
      const availW = Math.max(240, window.innerWidth - 420);
      const availH = Math.max(200, window.innerHeight - 170);
      return computeFitZoomForViewport(docW, docH, availW, availH, mode, 0.92);
    },
    []
  );

  // Auto-show 8-handle crop boundary (or 4-corner perspective quad) when Crop tool is selected
  useEffect(() => {
    if (activeTool === 'crop' && activeDoc) {
      setCropPending((prev) =>
        prev && !prev.quad ? prev : { x: 0, y: 0, width: activeDoc.width, height: activeDoc.height }
      );
    } else if (activeTool === 'perspective-crop' && activeDoc) {
      setCropPending((prev) =>
        prev?.quad
          ? prev
          : {
              x: 0,
              y: 0,
              width: activeDoc.width,
              height: activeDoc.height,
              quad: [
                { x: 0, y: 0 },
                { x: activeDoc.width, y: 0 },
                { x: activeDoc.width, y: activeDoc.height },
                { x: 0, y: activeDoc.height },
              ],
            }
      );
    } else if (activeTool !== 'crop' && activeTool !== 'perspective-crop') {
      setCropPending(null);
    }
  }, [activeTool, activeDoc?.id]);

  // Load recent projects and check crash recovery on boot
  useEffect(() => {
    loadRecentProjects().then(setRecentProjects);
    if (preferences.fileHandling.enableRecovery) {
      loadAutosaveDocuments().then((autosaved) => {
        if (autosaved.length > 0) {
          setRecoveryCandidates(autosaved);
        }
      });
    }
    // Fit initial canvas comfortably to viewport on startup
    const first = docsRef.current[0];
    if (first) {
      const fitZoom = computeFitZoom(first.width, first.height);
      setDocuments((prev) => prev.map((d, i) => (i === 0 ? { ...d, zoom: fitZoom } : d)));
    }
  }, [computeFitZoom]);

  // Non-blocking periodic Autosave to IndexedDB scheduled in browser idle time
  useEffect(() => {
    const ms = Math.max(10, preferences.fileHandling.autosaveIntervalSec) * 1000;
    let idleHandle: number | null = null;
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
    const cic = (window as unknown as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;

    const timer = window.setInterval(() => {
      const currentDocs = docsRef.current;
      if (!currentDocs.some((d) => d.dirty)) return;
      if (ric) {
        idleHandle = ric(() => saveAutosaveDocuments(docsRef.current), { timeout: 2500 });
      } else {
        idleHandle = window.setTimeout(() => saveAutosaveDocuments(docsRef.current), 150);
      }
    }, ms);
    return () => {
      window.clearInterval(timer);
      if (idleHandle !== null) {
        if (ric && cic) cic(idleHandle);
        else window.clearTimeout(idleHandle);
      }
    };
  }, [preferences.fileHandling.autosaveIntervalSec]);

  // Sync preferences with performance telemetry & tile pager budget; probe WebGPU & storage quota
  useEffect(() => {
    perfMetrics.setPreferences(preferences);
    diskTilePager.setBudgetMb(preferences.performance.tileCacheBudgetMb ?? 128);
  }, [preferences]);

  useEffect(() => {
    const unsubTasks = backgroundTaskManager.subscribe(setBgTasks);
    void probeWebGpuCapabilitiesAsync();
    void getRealStorageQuotaStatus().then((q) => {
      if (q.lowStorageWarning && q.warningText) {
        notify(q.warningText, 'error');
      }
    });
    return unsubTasks;
  }, [notify]);

  useEffect(() => {
    const unregisterPool = perfMetrics.registerCleanupHook(() => clearAllMemoryPools());
    const unregisterTiled = perfMetrics.registerCleanupHook(() => tiledSourceRegistry.clearTileCaches());
    const onVisibilityChange = () => {
      if (document.hidden) {
        const snap = perfMetrics.getSnapshot(docsRef.current.find((d) => d.id === activeDocId) ?? null);
        if (snap.memoryPressurePct >= 60) {
          perfMetrics.releaseUnusedMemory();
        }
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unregisterPool();
      unregisterTiled();
    };
  }, [activeDocId]);

  useEffect(() => {
    cloudSyncClient.start(activeDocId);
    const unsub = cloudSyncClient.subscribeState((info) => {
      setCloudConn({ state: info.state, rttMs: info.rttMs, pendingCount: info.pendingCount });
    });
    return unsub;
  }, [activeDocId]);

  const updateDocument = useCallback(
    (
      updater: (doc: DocumentState) => DocumentState,
      historyLabel?: string,
      pixelDeltaSpec?: { layerId: string; isMask: boolean; dirtyRect?: DirtyRect | null }
    ) => {
      setDocuments((prev) =>
        prev.map((doc) => {
          if (doc.id !== activeDocId) return doc;
          const updated = updater(doc);
          if (!historyLabel) {
            return { ...updated, updatedAt: Date.now() };
          }
          const profile = resolveEffectiveProfile(preferences);
          const budget = getProfileBudget(profile, preferences);
          let pixelDelta = null;
          if (pixelDeltaSpec) {
            const beforeLayer = doc.layers.find((l) => l.id === pixelDeltaSpec.layerId);
            const afterLayer = updated.layers.find((l) => l.id === pixelDeltaSpec.layerId);
            const beforeBuf = beforeLayer ? (pixelDeltaSpec.isMask ? beforeLayer.mask : beforeLayer.pixels) : undefined;
            const afterBuf = afterLayer ? (pixelDeltaSpec.isMask ? afterLayer.mask : afterLayer.pixels) : undefined;
            if (beforeBuf && afterBuf && beforeBuf !== afterBuf) {
              pixelDelta = computeTileDelta({
                before: beforeBuf,
                after: afterBuf,
                layerId: pixelDeltaSpec.layerId,
                isMask: pixelDeltaSpec.isMask,
                dirtyRect: pixelDeltaSpec.dirtyRect,
                tileSize: 256,
                prevName: beforeLayer?.name,
                nextName: afterLayer?.name,
                prevEditsApplied: beforeLayer?.tiledSource?.editsApplied,
                nextEditsApplied: afterLayer?.tiledSource?.editsApplied,
              });
            }
          }
          const { history: nextHistory, historyIndex: nextIdx } = recordHistoryEntry({
            liveLayers: updated.layers,
            history: updated.history,
            historyIndex: updated.historyIndex,
            label: historyLabel,
            activeLayerId: updated.activeLayerId,
            canvasWidth: updated.width,
            canvasHeight: updated.height,
            maxStates: Math.min(preferences.performance.historyStates, budget.maxHistoryStates),
            ramBudgetBytes: budget.historyRamBudgetMb * 1024 * 1024,
            pixelDelta,
          });
          const nextDoc = {
            ...updated,
            history: nextHistory,
            historyIndex: nextIdx,
            dirty: true,
            updatedAt: Date.now(),
          };
          // Non-blocking final-state delta op emitted ONLY on committed actions (never during drag!)
          const activeLayer = nextDoc.layers.find((l) => l.id === nextDoc.activeLayerId);
          cloudSyncClient.emitOp(
            nextDoc.id,
            historyLabel.toLowerCase().includes('transform') || historyLabel.toLowerCase().includes('move') || historyLabel.toLowerCase().includes('nudge')
              ? 'op:transform'
              : 'op:doc-meta',
            activeLayer
              ? { label: historyLabel, transform: activeLayer.transform, name: nextDoc.name, colorMode: nextDoc.colorMode }
              : { label: historyLabel, name: nextDoc.name, colorMode: nextDoc.colorMode },
            activeLayer?.id
          );
          return nextDoc;
        })
      );
    },
    [activeDocId, preferences]
  );

  const handleUndo = useCallback(() => {
    canvasNudgeRef.current?.flush();
    if (!activeDoc || activeDoc.historyIndex <= 0) return;
    updateDocument((doc) => {
      const targetIdx = doc.historyIndex - 1;
      const resolved = resolveHistoryNavigation({
        currentLayers: doc.layers,
        history: doc.history,
        fromIndex: doc.historyIndex,
        toIndex: targetIdx,
      });
      if (!resolved) return doc;
      if (resolved.targetLayerId) {
        const tl = resolved.layers.find((l) => l.id === resolved.targetLayerId);
        const tb = tl?.pixels ?? tl?.mask;
        if (tb) markPixelBufferDirty(tb, resolved.dirtyRect ?? undefined);
      }
      return {
        ...doc,
        width: resolved.canvasWidth,
        height: resolved.canvasHeight,
        layers: resolved.layers,
        activeLayerId: resolved.activeLayerId,
        historyIndex: targetIdx,
        dirty: true,
      };
    });
  }, [activeDoc, updateDocument]);

  const handleRedo = useCallback(() => {
    canvasNudgeRef.current?.flush();
    if (!activeDoc || activeDoc.historyIndex >= activeDoc.history.length - 1) return;
    updateDocument((doc) => {
      const targetIdx = doc.historyIndex + 1;
      const resolved = resolveHistoryNavigation({
        currentLayers: doc.layers,
        history: doc.history,
        fromIndex: doc.historyIndex,
        toIndex: targetIdx,
      });
      if (!resolved) return doc;
      if (resolved.targetLayerId) {
        const tl = resolved.layers.find((l) => l.id === resolved.targetLayerId);
        const tb = tl?.pixels ?? tl?.mask;
        if (tb) markPixelBufferDirty(tb, resolved.dirtyRect ?? undefined);
      }
      return {
        ...doc,
        width: resolved.canvasWidth,
        height: resolved.canvasHeight,
        layers: resolved.layers,
        activeLayerId: resolved.activeLayerId,
        historyIndex: targetIdx,
        dirty: true,
      };
    });
  }, [activeDoc, updateDocument]);

  const handleJumpHistory = useCallback(
    (idx: number) => {
      updateDocument((doc) => {
        const resolved = resolveHistoryNavigation({
          currentLayers: doc.layers,
          history: doc.history,
          fromIndex: doc.historyIndex,
          toIndex: idx,
        });
        if (!resolved) return doc;
        return {
          ...doc,
          width: resolved.canvasWidth,
          height: resolved.canvasHeight,
          layers: resolved.layers,
          activeLayerId: resolved.activeLayerId,
          historyIndex: idx,
          dirty: true,
        };
      });
    },
    [updateDocument]
  );

  const updateLayer = useCallback(
    (layerId: string, updater: (l: Layer) => Layer, historyLabel?: string) => {
      updateDocument(
        (doc) => ({
          ...doc,
          layers: doc.layers.map((l) => (l.id === layerId ? updater(l) : l)),
        }),
        historyLabel
      );
    },
    [updateDocument]
  );

  useEffect(() => {
    return () => {
      if (compositeTimerRef.current !== null) {
        window.clearTimeout(compositeTimerRef.current);
      }
    };
  }, []);

  const handleCompositeReady = useCallback((canvas: HTMLCanvasElement) => {
    compositeCanvasRef.current = canvas;
    if (compositeTimerRef.current !== null) {
      window.clearTimeout(compositeTimerRef.current);
    }
    // Debounce & idle-schedule background Navigator/Histogram updates so dragging/moving stays ultra smooth on low-end PCs
    compositeTimerRef.current = window.setTimeout(() => {
      compositeTimerRef.current = null;
      const idleCb = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
      if (typeof idleCb === 'function') {
        idleCb(() => setCompositeVersion((v) => v + 1), { timeout: 800 });
      } else {
        setCompositeVersion((v) => v + 1);
      }
    }, 240);
  }, []);

  const handleCursorMove = useCallback(
    (x: number, y: number, sampled?: { r: number; g: number; b: number; a: number }) => {
      if (footerCoordsRef.current) {
        const u = preferences.guidesAndGrids.units;
        const d = activeDocRef.current;
        if (u === '%' && d) {
          footerCoordsRef.current.textContent = `X: ${Math.round((x / Math.max(1, d.width)) * 100)}%  Y: ${Math.round((y / Math.max(1, d.height)) * 100)}%`;
        } else if ((u === 'in' || u === 'cm') && d) {
          footerCoordsRef.current.textContent = `X: ${fromPixels(x, u, d.dpi)}${u}  Y: ${fromPixels(y, u, d.dpi)}${u}`;
        } else {
          footerCoordsRef.current.textContent = `X: ${x}  Y: ${y}`;
        }
      }
      infoReadoutRef.current?.update(x, y, sampled);
    },
    [preferences.guidesAndGrids.units]
  );

  const handleChangeTextStyle = useCallback(
    (patch: Partial<TextData>, historyLabel?: string) => {
      setDefaultTextStyle((prev) => ({ ...prev, ...patch }));
      if (patch.orientation) {
        setActiveTool((cur) =>
          cur === 'type-horizontal' || cur === 'type-vertical'
            ? patch.orientation === 'vertical'
              ? 'type-vertical'
              : 'type-horizontal'
            : cur
        );
      }
      if (activeLayer?.type === 'text' && activeLayer.text) {
        updateLayer(
          activeLayer.id,
          (l) => ({ ...l, text: l.text ? { ...l.text, ...patch } : l.text }),
          historyLabel
        );
      }
    },
    [activeLayer, updateLayer]
  );

  const openWarpWhenTextCommittedRef = useRef(false);
  const openTransformWhenTextCommittedRef = useRef(false);

  const handleTriggerFreeTransform = useCallback(() => {
    canvasNudgeRef.current?.flush();
    if (isEditingText) {
      openTransformWhenTextCommittedRef.current = true;
      setTextCommitSignal((s) => ({ action: 'commit', seq: s.seq + 1 }));
      return;
    }
    if (!activeLayerRef.current) {
      notify('Select an image, design, or text layer to transform', 'error');
      return;
    }
    if (activeLayerRef.current.locked || activeLayerRef.current.lockedPosition) {
      notify('Layer is locked — unlock it first to transform', 'error');
      return;
    }
    setFreeTransformActive((v) => {
      const next = !v;
      if (next) {
        notify('Free Transform active — drag handles to resize/rotate, Enter to apply, Esc to cancel');
      }
      return next;
    });
  }, [isEditingText, notify]);

  const handleOpenWarpText = useCallback(() => {
    canvasNudgeRef.current?.flush();
    if (isEditingText) {
      openWarpWhenTextCommittedRef.current = true;
      setTextCommitSignal((s) => ({ action: 'commit', seq: s.seq + 1 }));
      return;
    }
    const targetText = activeLayer?.type === 'text' && activeLayer.text ? activeLayer.text : defaultTextStyle;
    const layerId = activeLayer?.type === 'text' ? activeLayer.id : null;
    warpSnapshotRef.current = { layerId, text: { ...targetText } };
    setActiveModal({ type: 'warp-text', layerId });
  }, [activeLayer, defaultTextStyle, isEditingText]);

  useEffect(() => {
    if (isEditingText || !openTransformWhenTextCommittedRef.current) return;
    openTransformWhenTextCommittedRef.current = false;
    setFreeTransformActive(true);
    notify('Free Transform active — drag handles to resize/rotate, Enter to apply, Esc to cancel');
  }, [isEditingText, notify]);

  useEffect(() => {
    if (isEditingText || !openWarpWhenTextCommittedRef.current) return;
    openWarpWhenTextCommittedRef.current = false;
    const targetText = activeLayer?.type === 'text' && activeLayer.text ? activeLayer.text : defaultTextStyle;
    const layerId = activeLayer?.type === 'text' ? activeLayer.id : null;
    warpSnapshotRef.current = { layerId, text: { ...targetText } };
    setActiveModal({ type: 'warp-text', layerId });
  }, [isEditingText, activeLayer, defaultTextStyle]);

  const handleLiveWarpPreview = useCallback(
    (patch: Pick<TextData, 'warp' | 'warpAxis' | 'warpBend' | 'warpH' | 'warpV'>) => {
      setDefaultTextStyle((prev) => ({ ...prev, ...patch }));
      const modalLayerId = activeModal?.type === 'warp-text' ? activeModal.layerId : null;
      if (modalLayerId) {
        updateLayer(modalLayerId, (l) => ({
          ...l,
          text: l.text ? { ...l.text, ...patch } : l.text,
        }));
      }
    },
    [activeModal, updateLayer]
  );

  const handleOpenCharacterPanel = useCallback(() => {
    setVisiblePanels((prev) => (prev.includes('character') ? prev : [...prev, 'character']));
    setFocusPropertiesToken((t) => t + 1);
  }, []);

  const handleCommitTextEdit = useCallback(() => {
    setTextCommitSignal((s) => ({ action: 'commit', seq: s.seq + 1 }));
  }, []);

  const handleCancelTextEdit = useCallback(() => {
    setTextCommitSignal((s) => ({ action: 'cancel', seq: s.seq + 1 }));
  }, []);

  const activeLayerStyleModalId = activeModal?.type === 'layer-styles' ? activeModal.layerId : null;
  const handleLivePreviewLayerStyles = useCallback(
    (patch: { styles: LayerStyles; blendMode: BlendMode; opacity: number; fillOpacity: number }) => {
      if (!activeLayerStyleModalId) return;
      updateLayer(activeLayerStyleModalId, (l) => ({
        ...l,
        styles: patch.styles,
        blendMode: patch.blendMode,
        opacity: patch.opacity,
        fillOpacity: patch.fillOpacity,
      }));
    },
    [activeLayerStyleModalId, updateLayer]
  );

  const openLayerStylesModal = useCallback(
    (layerId: string, tab: LayerStyleSectionId = 'blending-options') => {
      const target = activeDoc?.layers.find((l) => l.id === layerId);
      if (target) {
        layerStyleSnapshotRef.current = {
          layerId,
          styles: JSON.parse(JSON.stringify(target.styles)),
          blendMode: target.blendMode,
          opacity: target.opacity,
          fillOpacity: target.fillOpacity,
        };
      }
      setActiveModal({ type: 'layer-styles', layerId, tab });
    },
    [activeDoc]
  );

  const triggerInlineRename = useCallback(
    (layerId: string) => {
      setVisiblePanels((prev) => (prev.includes('layers') ? prev : [...prev, 'layers']));
      updateDocument((d) => (d.activeLayerId === layerId ? d : { ...d, activeLayerId: layerId }));
      setRenameLayerSignal((prev) => ({ layerId, seq: (prev?.seq ?? 0) + 1 }));
    },
    [updateDocument]
  );

  const handleCommitPixelEdit = useCallback(
    (layerId: string, newBuffer: PixelBuffer, isMask: boolean, historyLabel: string, dirtyRect?: DirtyRect | null) => {
      const skipRename = ['Cut Selection', 'Clear Selection', 'Clear'].includes(historyLabel);
      updateDocument(
        (doc) => ({
          ...doc,
          layers: doc.layers.map((l) => {
            if (l.id !== layerId) return l;
            if (isMask) return { ...l, mask: newBuffer };
            const autoName = !skipRename ? resolveAutoUpdatedLayerName(l, activeTool, doc.layers) : null;
            const nextTiledSource = l.tiledSource ? { ...l.tiledSource, editsApplied: true } : undefined;
            return {
              ...l,
              ...(autoName ? { name: autoName } : null),
              pixels: newBuffer,
              ...(nextTiledSource ? { tiledSource: nextTiledSource } : null),
            };
          }),
        }),
        historyLabel,
        { layerId, isMask, dirtyRect }
      );
    },
    [activeTool, updateDocument]
  );

  // Get raster PixelBuffer for active layer (or composite document if text/shape/adjustment)
  const getTargetBufferForProcessing = useCallback((): PixelBuffer | null => {
    if (!activeDoc) return null;
    if (activeLayer?.editingMask && activeLayer.mask) return clonePixelBuffer(activeLayer.mask);
    if (activeLayer?.pixels) return clonePixelBuffer(activeLayer.pixels);
    const dims = computeWorkingRasterDimensions(activeDoc.width, activeDoc.height);
    const canvas = document.createElement('canvas');
    renderDocumentToCanvas(activeDoc, canvas, dims.isProxy ? { previewScale: dims.scale } : undefined);
    const img = canvas.getContext('2d')!.getImageData(0, 0, dims.width, dims.height);
    canvas.width = 0;
    canvas.height = 0;
    return { width: dims.width, height: dims.height, data: img.data };
  }, [activeDoc, activeLayer]);

  const studioPreviewKey =
    activeModal?.type === 'filter'
      ? `filter:${activeModal.filterId}`
      : activeModal?.type === 'camera-raw' || activeModal?.type === 'portrait' || activeModal?.type === 'liquify'
        ? activeModal.type
        : null;

  const getTargetBufferForProcessingRef = useRef(getTargetBufferForProcessing);
  getTargetBufferForProcessingRef.current = getTargetBufferForProcessing;

  useEffect(() => {
    if (!studioPreviewKey) {
      studioSnapshotRef.current = null;
      setStudioSnapshot(null);
      return;
    }
    const source = getTargetBufferForProcessingRef.current();
    if (!source) {
      studioSnapshotRef.current = null;
      setStudioSnapshot(null);
      return;
    }
    const layer = activeLayerRef.current;
    const isPixel = layer?.type === 'pixel' && Boolean(layer.pixels);
    const snap = {
      key: studioPreviewKey,
      layerId: isPixel ? layer!.id : null,
      origPixels: isPixel && layer?.pixels ? clonePixelBuffer(layer.pixels) : null,
      source: clonePixelBuffer(source),
      tempLayerId: null as string | null,
    };
    studioSnapshotRef.current = snap;
    setStudioSnapshot({ key: studioPreviewKey, source: snap.source });
  }, [studioPreviewKey]);

  const handleLiveStudioPreview = useCallback(
    (buf: PixelBuffer | null) => {
      const snap = studioSnapshotRef.current;
      if (!snap) return;
      if (snap.layerId) {
        const nextPixels = buf ?? (snap.origPixels ? clonePixelBuffer(snap.origPixels) : null);
        if (!nextPixels) return;
        updateLayer(snap.layerId, (l) => ({ ...l, pixels: nextPixels }));
        return;
      }
      const tempId = '__live_studio_preview__';
      if (!buf) {
        if (snap.tempLayerId) {
          snap.tempLayerId = null;
          updateDocument((d) => ({
            ...d,
            layers: d.layers.filter((l) => l.id !== tempId),
          }));
        }
        return;
      }
      snap.tempLayerId = tempId;
      updateDocument((d) => {
        const exists = d.layers.some((l) => l.id === tempId);
        if (exists) {
          return {
            ...d,
            layers: d.layers.map((l) => (l.id === tempId ? { ...l, pixels: buf } : l)),
          };
        }
        const previewLayer: Layer = {
          id: tempId,
          name: 'Live Preview',
          type: 'pixel',
          visible: true,
          locked: false,
          opacity: 100,
          fillOpacity: 100,
          blendMode: 'normal',
          parentId: null,
          clippingMask: false,
          transform: defaultTransform(),
          pixels: buf,
          ...(buf.width !== d.width || buf.height !== d.height
            ? { logicalWidth: d.width, logicalHeight: d.height }
            : null),
          styles: {},
        };
        return {
          ...d,
          layers: [...d.layers, previewLayer],
        };
      });
    },
    [updateDocument, updateLayer]
  );

  const handleCancelStudioModal = useCallback(() => {
    const snap = studioSnapshotRef.current;
    if (snap) {
      if (snap.layerId && snap.origPixels) {
        const restored = clonePixelBuffer(snap.origPixels);
        updateLayer(snap.layerId, (l) => ({ ...l, pixels: restored }));
      } else if (snap.tempLayerId) {
        updateDocument((d) => ({
          ...d,
          layers: d.layers.filter((l) => l.id !== '__live_studio_preview__'),
        }));
      }
    }
    studioSnapshotRef.current = null;
    setStudioSnapshot(null);
    setActiveModal(null);
  }, [updateDocument, updateLayer]);

  const handleApplyStudioModal = useCallback(
    (buf: PixelBuffer, label: string) => {
      const snap = studioSnapshotRef.current;
      studioSnapshotRef.current = null;
      setStudioSnapshot(null);
      if (snap?.layerId) {
        updateLayer(snap.layerId, (l) => ({ ...l, pixels: buf }), label);
      } else {
        const layerId = `layer_proc_${Date.now()}`;
        updateDocument(
          (d) => {
            const newLayer: Layer = {
              id: layerId,
              name: label,
              type: 'pixel',
              visible: true,
              locked: false,
              opacity: 100,
              fillOpacity: 100,
              blendMode: 'normal',
              parentId: null,
              clippingMask: false,
              transform: defaultTransform(),
              pixels: buf,
              ...(buf.width !== d.width || buf.height !== d.height
                ? { logicalWidth: d.width, logicalHeight: d.height }
                : null),
              styles: {},
            };
            return {
              ...d,
              layers: [...d.layers.filter((l) => l.id !== '__live_studio_preview__'), newLayer],
              activeLayerId: newLayer.id,
            };
          },
          label
        );
      }
      setActiveModal(null);
    },
    [updateDocument, updateLayer]
  );

  const applyProcessedBufferToActive = useCallback(
    (buf: PixelBuffer, label: string) => {
      if (!activeDoc) return;
      if (activeLayer?.editingMask && activeLayer.mask) {
        const maskData = new Uint8ClampedArray(buf.data.length);
        for (let i = 0; i < buf.width * buf.height; i++) {
          const p = i * 4;
          const lum = Math.round(0.299 * buf.data[p] + 0.587 * buf.data[p + 1] + 0.114 * buf.data[p + 2]);
          maskData[p] = lum;
          maskData[p + 1] = lum;
          maskData[p + 2] = lum;
          maskData[p + 3] = 255;
        }
        updateLayer(activeLayer.id, (l) => ({ ...l, mask: { width: buf.width, height: buf.height, data: maskData }, maskEnabled: true }), `${label} (Mask)`);
      } else if (activeLayer && activeLayer.type === 'pixel') {
        updateLayer(activeLayer.id, (l) => ({ ...l, pixels: buf }), label);
      } else {
        const newLayer: Layer = {
          id: `layer_proc_${Date.now()}`,
          name: label,
          type: 'pixel',
          visible: true,
          locked: false,
          opacity: 100,
          fillOpacity: 100,
          blendMode: 'normal',
          parentId: null,
          clippingMask: false,
          transform: defaultTransform(),
          pixels: buf,
          ...(buf.width !== activeDoc.width || buf.height !== activeDoc.height
            ? { logicalWidth: activeDoc.width, logicalHeight: activeDoc.height }
            : null),
          styles: {},
        };
        updateDocument((d) => ({ ...d, layers: [...d.layers, newLayer], activeLayerId: newLayer.id }), label);
      }
    },
    [activeDoc, activeLayer, updateDocument, updateLayer]
  );

  // Synchronously ensure an editable pixel or mask buffer exists for brushes/retouch tools on Text/Shape/Group/Adjustment layers
  const handleEnsureEditableLayer = useCallback(
    (kind: 'paint' | 'edit'): { layerId: string; buffer: PixelBuffer; isMask: boolean; offsetX: number; offsetY: number } | null => {
      if (!activeDoc) return null;
      if (activeLayer?.locked) {
        notify('Active layer is locked. Unlock it or select another layer.', 'error');
        return null;
      }
      if (activeLayer?.type === 'group' && kind === 'edit') {
        notify('Cannot erase or edit a Layer Group directly. Select a layer inside it.', 'error');
        return null;
      }

      const dims = computeWorkingRasterDimensions(activeDoc.width, activeDoc.height);

      if (activeLayer && (activeLayer.type === 'adjustment' || activeLayer.type === 'fill')) {
        const mask = activeLayer.mask ?? createWhiteMask(dims.width, dims.height);
        if (!activeLayer.mask || !activeLayer.editingMask) {
          updateLayer(activeLayer.id, (l) => ({ ...l, mask, maskEnabled: true, editingMask: true }));
        }
        return { layerId: activeLayer.id, buffer: mask, isMask: true, offsetX: 0, offsetY: 0 };
      }

      if (kind === 'edit' && activeLayer && (activeLayer.type === 'text' || activeLayer.type === 'shape')) {
        const raster = rasterizeLayerToBuffer(activeLayer, activeDoc.width, activeDoc.height, activeDoc.paths);
        const isProxyRaster = raster.width !== activeDoc.width || raster.height !== activeDoc.height;
        updateLayer(
          activeLayer.id,
          (l) => ({
            ...l,
            type: 'pixel',
            pixels: raster,
            logicalWidth: isProxyRaster ? activeDoc.width : undefined,
            logicalHeight: isProxyRaster ? activeDoc.height : undefined,
            transform: defaultTransform(),
          }),
          'Rasterize Layer'
        );
        return { layerId: activeLayer.id, buffer: raster, isMask: false, offsetX: 0, offsetY: 0 };
      }

      const autoBase = getToolAutoLayerBaseName(activeTool) ?? 'Layer';
      const autoLayerName = nextNumberedLayerName(autoBase, activeDoc.layers);
      const buf = createPixelBuffer(dims.width, dims.height);
      const newLayer: Layer = {
        id: `layer_paint_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        name: autoLayerName,
        type: 'pixel',
        visible: true,
        locked: false,
        opacity: 100,
        fillOpacity: 100,
        blendMode: 'normal',
        parentId: null,
        clippingMask: false,
        transform: defaultTransform(),
        pixels: buf,
        logicalWidth: dims.isProxy ? activeDoc.width : undefined,
        logicalHeight: dims.isProxy ? activeDoc.height : undefined,
        styles: {},
      };
      updateDocument((d) => {
        const idx = d.activeLayerId ? d.layers.findIndex((l) => l.id === d.activeLayerId) : -1;
        const nextLayers = [...d.layers];
        if (idx >= 0) nextLayers.splice(idx + 1, 0, newLayer);
        else nextLayers.push(newLayer);
        return { ...d, layers: nextLayers, activeLayerId: newLayer.id };
      });
      return { layerId: newLayer.id, buffer: buf, isMask: false, offsetX: 0, offsetY: 0 };
    },
    [activeDoc, activeLayer, activeTool, notify, updateDocument, updateLayer]
  );

  const handlePathCommand = useCallback(
    (
      cmd:
        | 'make-selection'
        | 'fill-path'
        | 'stroke-path'
        | 'close-path'
        | 'new-path'
        | 'create-vector-mask'
        | 'delete-path'
        | 'define-custom-shape'
        | 'clipping-path'
        | 'free-transform-points'
        | 'copy-path'
        | 'copy-complete-stroke'
        | 'paste-path'
        | 'paste-complete-stroke'
    ) => {
      if (!activeDoc) return;
      if (cmd === 'new-path') {
        const newPath: VectorPath = {
          id: `path_${Date.now()}`,
          name: `Path ${activeDoc.paths.length + 1}`,
          points: [],
          closed: false,
        };
        updateDocument((d) => ({ ...d, paths: [...d.paths, newPath], activePathId: newPath.id }), 'New Path');
        return;
      }

      const traceBezierPath = (ctx: CanvasRenderingContext2D, targetPath: VectorPath) => {
        ctx.beginPath();
        ctx.moveTo(targetPath.points[0].x, targetPath.points[0].y);
        for (let i = 1; i < targetPath.points.length; i++) {
          const prev = targetPath.points[i - 1];
          const curr = targetPath.points[i];
          ctx.bezierCurveTo(prev.outX, prev.outY, curr.inX, curr.inY, curr.x, curr.y);
        }
        if (targetPath.closed && targetPath.points.length > 2) {
          const last = targetPath.points[targetPath.points.length - 1];
          const first = targetPath.points[0];
          ctx.bezierCurveTo(last.outX, last.outY, first.inX, first.inY, first.x, first.y);
          ctx.closePath();
        }
      };

      const renderStrokeOnEditableLayer = (targetPath: VectorPath, strokeColor: string, strokeWidth: number, label: string) => {
        const target =
          activeLayer && !activeLayer.locked && activeLayer.pixels
            ? {
                layerId: activeLayer.id,
                buffer: clonePixelBuffer(activeLayer.pixels),
                isMask: false,
                offsetX: activeLayer.transform.x,
                offsetY: activeLayer.transform.y,
              }
            : handleEnsureEditableLayer('paint');
        if (!target) return;
        const c = document.createElement('canvas');
        c.width = target.buffer.width;
        c.height = target.buffer.height;
        const ctx = c.getContext('2d')!;
        ctx.putImageData(
          new ImageData(new Uint8ClampedArray(target.buffer.data), target.buffer.width, target.buffer.height),
          0,
          0
        );
        ctx.save();
        ctx.translate(-target.offsetX, -target.offsetY);
        traceBezierPath(ctx, targetPath);
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = Math.max(1, strokeWidth);
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();
        ctx.restore();
        const out = ctx.getImageData(0, 0, target.buffer.width, target.buffer.height);
        c.width = 0;
        c.height = 0;
        handleCommitPixelEdit(
          target.layerId,
          { width: target.buffer.width, height: target.buffer.height, data: out.data },
          target.isMask,
          label
        );
      };

      if (cmd === 'paste-path' || cmd === 'paste-complete-stroke') {
        const clip = pathClipboardRef.current;
        if (!clip || clip.path.points.length === 0) {
          notify('No copied path in clipboard. Right-click a path and choose Copy Path first.');
          return;
        }
        const offset = 24;
        const pasted: VectorPath = {
          id: `path_${Date.now()}`,
          name: `${clip.path.name} Copy`,
          closed: clip.path.closed,
          points: clip.path.points.map((pt) => ({
            x: pt.x + offset,
            y: pt.y + offset,
            inX: pt.inX + offset,
            inY: pt.inY + offset,
            outX: pt.outX + offset,
            outY: pt.outY + offset,
          })),
        };
        updateDocument(
          (d) => ({ ...d, paths: [...d.paths, pasted], activePathId: pasted.id }),
          cmd === 'paste-complete-stroke' ? 'Paste Complete Stroke' : 'Paste Path'
        );
        if (cmd === 'paste-complete-stroke') {
          const st = clip.stroke ?? { color: foregroundColor, size: brush.size, hardness: brush.hardness };
          renderStrokeOnEditableLayer(pasted, st.color, st.size, 'Paste Complete Stroke');
        }
        return;
      }

      const path =
        activeDoc.paths.find((p) => p.id === activeDoc.activePathId) ??
        activeDoc.paths[activeDoc.paths.length - 1];
      if (!path || path.points.length === 0) {
        notify('Plot anchor points on the canvas with the Pen tool first.');
        return;
      }

      if (cmd === 'delete-path') {
        updateDocument((d) => {
          const nextPaths = d.paths.filter((p) => p.id !== path.id);
          return {
            ...d,
            paths: nextPaths,
            activePathId: nextPaths[nextPaths.length - 1]?.id ?? null,
          };
        }, 'Delete Path');
        return;
      }

      if (cmd === 'copy-path' || cmd === 'copy-complete-stroke') {
        pathClipboardRef.current = {
          path: {
            ...path,
            points: path.points.map((pt) => ({ ...pt })),
          },
          stroke:
            cmd === 'copy-complete-stroke'
              ? { color: foregroundColor, size: brush.size, hardness: brush.hardness }
              : undefined,
        };
        notify(
          cmd === 'copy-complete-stroke'
            ? `Copied path "${path.name}" with stroke (${brush.size}px ${foregroundColor}).`
            : `Copied path "${path.name}".`
        );
        return;
      }

      if (cmd === 'create-vector-mask') {
        if (!activeLayer) {
          notify('Select a layer first to create a Vector Mask.');
          return;
        }
        updateLayer(
          activeLayer.id,
          (l) => ({
            ...l,
            vectorMask: path.points.map((pt) => ({ ...pt })),
            vectorMaskClosed: path.closed || path.points.length >= 3,
            vectorMaskEnabled: true,
            vectorMaskFeather: l.vectorMaskFeather ?? 0,
            vectorMaskInverted: false,
          }),
          'Create Vector Mask'
        );
        notify(`Vector mask applied to "${activeLayer.name}".`);
        return;
      }

      if (cmd === 'clipping-path') {
        const nextFlag = !path.isClippingPath;
        updateDocument(
          (d) => ({
            ...d,
            paths: d.paths.map((p) =>
              p.id === path.id ? { ...p, isClippingPath: nextFlag, closed: p.closed || p.points.length >= 3 } : { ...p, isClippingPath: false }
            ),
          }),
          nextFlag ? 'Set Clipping Path' : 'Clear Clipping Path'
        );
        if (nextFlag && activeLayer) {
          updateLayer(
            activeLayer.id,
            (l) => ({
              ...l,
              vectorMask: path.points.map((pt) => ({ ...pt })),
              vectorMaskClosed: true,
              vectorMaskEnabled: true,
              vectorMaskInverted: false,
            }),
            'Apply Clipping Path'
          );
        }
        notify(nextFlag ? `"${path.name}" set as Clipping Path.` : `Clipping Path cleared.`);
        return;
      }

      if (cmd === 'define-custom-shape') {
        const xs = path.points.map((p) => p.x);
        const ys = path.points.map((p) => p.y);
        const minX = Math.min(...xs);
        const minY = Math.min(...ys);
        const w = Math.max(10, Math.round(Math.max(...xs) - minX));
        const h = Math.max(10, Math.round(Math.max(...ys) - minY));
        const shapeLayer: Layer = {
          id: `layer_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: `Custom Shape ${activeDoc.layers.length + 1}`,
          type: 'shape',
          visible: true,
          locked: false,
          lockedPixels: false,
          lockedPosition: false,
          opacity: 100,
          fillOpacity: 100,
          blendMode: 'normal',
          clippingMask: false,
          parentId: null,
          styles: {},
          transform: { ...defaultTransform(), x: 0, y: 0 },
          shape: {
            kind: 'custom',
            width: w,
            height: h,
            fillColor: toolOptions.shapeFillColor,
            fillOpacity: 100,
            strokeColor: toolOptions.shapeStrokeColor,
            strokeWidth: toolOptions.shapeStrokeWidth,
            cornerRadius: 0,
            points: path.points.map((p) => ({ ...p })),
            closed: path.closed || path.points.length >= 3,
          },
        };
        updateDocument(
          (d) => ({ ...d, layers: [...d.layers, shapeLayer], activeLayerId: shapeLayer.id }),
          'Define Custom Shape'
        );
        try {
          const saved = JSON.parse(localStorage.getItem('photoshopd_user_custom_shapes') || '[]');
          saved.push({
            id: `user_shape_${Date.now()}`,
            name: path.name,
            closed: path.closed || path.points.length >= 3,
            points: path.points,
          });
          localStorage.setItem('photoshopd_user_custom_shapes', JSON.stringify(saved.slice(-50)));
        } catch {
          // ignore storage quota errors
        }
        notify(`Defined custom shape from "${path.name}".`);
        return;
      }

      if (cmd === 'free-transform-points') {
        const xs = path.points.map((p) => p.x);
        const ys = path.points.map((p) => p.y);
        const minX = Math.min(...xs);
        const minY = Math.min(...ys);
        const w = Math.max(10, Math.round(Math.max(...xs) - minX));
        const h = Math.max(10, Math.round(Math.max(...ys) - minY));
        const shapeLayer: Layer = {
          id: `layer_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: `${path.name} (Transform)`,
          type: 'shape',
          visible: true,
          locked: false,
          lockedPixels: false,
          lockedPosition: false,
          opacity: 100,
          fillOpacity: 100,
          blendMode: 'normal',
          clippingMask: false,
          parentId: null,
          styles: {},
          transform: { ...defaultTransform() },
          shape: {
            kind: 'custom',
            width: w,
            height: h,
            fillColor: toolOptions.shapeFillColor,
            fillOpacity: 0,
            strokeColor: '#38BDF8',
            strokeWidth: Math.max(1, toolOptions.shapeStrokeWidth),
            cornerRadius: 0,
            points: path.points.map((p) => ({ ...p })),
            closed: path.closed,
          },
        };
        if (activeLayer?.type === 'shape') {
          setActiveTool('path-select');
          setFreeTransformActive(true);
        } else {
          updateDocument(
            (d) => ({ ...d, layers: [...d.layers, shapeLayer], activeLayerId: shapeLayer.id }),
            'Free Transform Points'
          );
          setActiveTool('path-select');
          setFreeTransformActive(true);
        }
        return;
      }

      if (cmd === 'close-path') {
        updateDocument(
          (d) => ({
            ...d,
            paths: d.paths.map((p) => (p.id === path.id ? { ...p, closed: true } : p)),
          }),
          'Close Path'
        );
        if (toolOptions.penMode === 'shape') {
          const xs = path.points.map((p) => p.x);
          const ys = path.points.map((p) => p.y);
          const shapeLayer: Layer = {
            id: `layer_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: `Shape ${activeDoc.layers.length + 1}`,
            type: 'shape',
            visible: true,
            locked: false,
            lockedPixels: false,
            lockedPosition: false,
            opacity: 100,
            fillOpacity: 100,
            blendMode: 'normal',
            clippingMask: false,
            parentId: null,
            styles: {},
            transform: { ...defaultTransform() },
            shape: {
              kind: 'custom',
              width: Math.max(10, Math.round(Math.max(...xs) - Math.min(...xs))),
              height: Math.max(10, Math.round(Math.max(...ys) - Math.min(...ys))),
              fillColor: toolOptions.shapeFillColor,
              fillOpacity: 100,
              strokeColor: toolOptions.shapeStrokeColor,
              strokeWidth: toolOptions.shapeStrokeWidth,
              cornerRadius: 0,
              points: path.points.map((p) => ({ ...p })),
              closed: true,
            },
          };
          updateDocument(
            (d) => ({ ...d, layers: [...d.layers, shapeLayer], activeLayerId: shapeLayer.id }),
            'Pen Shape Layer'
          );
        } else if (toolOptions.penMode === 'pixels') {
          renderStrokeOnEditableLayer({ ...path, closed: true }, foregroundColor, brush.size, 'Pen Pixels Stroke');
        }
        return;
      }

      if (cmd === 'make-selection') {
        if (path.points.length < 3) {
          notify('Need at least 3 anchor points to convert path to selection.');
          return;
        }
        const dims = computeWorkingRasterDimensions(activeDoc.width, activeDoc.height);
        const c = document.createElement('canvas');
        c.width = dims.width;
        c.height = dims.height;
        const ctx = c.getContext('2d')!;
        if (dims.isProxy) ctx.scale(dims.scale, dims.scale);
        traceBezierPath(ctx, path);
        ctx.closePath();
        ctx.fillStyle = '#FFFFFF';
        ctx.fill();
        const img = ctx.getImageData(0, 0, dims.width, dims.height).data;
        const mask = new Uint8ClampedArray(dims.width * dims.height);
        for (let i = 0; i < mask.length; i++) mask[i] = img[i * 4 + 3];
        c.width = 0;
        c.height = 0;
        updateDocument(
          (d) => ({
            ...d,
            selection: {
              width: dims.width,
              height: dims.height,
              logicalWidth: dims.isProxy ? activeDoc.width : undefined,
              logicalHeight: dims.isProxy ? activeDoc.height : undefined,
              data: mask,
              bounds: computeSelectionBounds(mask, dims.width, dims.height),
            },
          }),
          'Path to Selection'
        );
        return;
      }

      if (cmd === 'stroke-path') {
        renderStrokeOnEditableLayer(path, foregroundColor, brush.size, 'Stroke Path');
        return;
      }

      const target =
        activeLayer && !activeLayer.locked && activeLayer.pixels
          ? {
              layerId: activeLayer.id,
              buffer: clonePixelBuffer(activeLayer.pixels),
              isMask: false,
              offsetX: activeLayer.transform.x,
              offsetY: activeLayer.transform.y,
            }
          : handleEnsureEditableLayer('paint');

      if (!target) return;
      const c = document.createElement('canvas');
      c.width = target.buffer.width;
      c.height = target.buffer.height;
      const ctx = c.getContext('2d')!;
      ctx.putImageData(
        new ImageData(new Uint8ClampedArray(target.buffer.data), target.buffer.width, target.buffer.height),
        0,
        0
      );
      ctx.save();
      ctx.translate(-target.offsetX, -target.offsetY);
      traceBezierPath(ctx, path);
      ctx.closePath();
      ctx.fillStyle = foregroundColor;
      ctx.fill();
      ctx.restore();
      const out = ctx.getImageData(0, 0, target.buffer.width, target.buffer.height);
      c.width = 0;
      c.height = 0;
      handleCommitPixelEdit(
        target.layerId,
        { width: target.buffer.width, height: target.buffer.height, data: out.data },
        target.isMask,
        'Fill Path'
      );
    },
    [
      activeDoc,
      activeLayer,
      brush.hardness,
      brush.size,
      foregroundColor,
      handleCommitPixelEdit,
      handleEnsureEditableLayer,
      notify,
      setActiveTool,
      setFreeTransformActive,
      toolOptions.penMode,
      toolOptions.shapeFillColor,
      toolOptions.shapeStrokeColor,
      toolOptions.shapeStrokeWidth,
      updateDocument,
      updateLayer,
    ]
  );

  const handleResetView = useCallback(
    (mode: '100' | 'fit' | 'reset-rotation') => {
      updateDocument((d) => {
        if (mode === '100') return { ...d, zoom: 1, panX: 0, panY: 0, rotation: 0 };
        if (mode === 'fit') return { ...d, zoom: computeFitZoom(d.width, d.height), panX: 0, panY: 0, rotation: 0 };
        return { ...d, rotation: 0 };
      });
    },
    [computeFitZoom, updateDocument]
  );

  const handleOpenFiles = useCallback(
    async (files: FileList | File[], asLayerOnly = false, handles?: WritableFileHandleLike[]) => {
      const fileArray = Array.from(files);
      for (let i = 0; i < fileArray.length; i++) {
        const file = fileArray[i];
        const linkedHandle = handles?.[i];
        const importTask = backgroundTaskManager.startTask('import', `Open ${file.name}`, {
          totalBytes: file.size,
          detail: 'Inspecting container header...',
        });
        try {
          const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
          const inspected = await inspectLargeFileFromBlob(file);
          if (inspected.warning) {
            notify(inspected.warning);
          }

          if (ext === 'psdl' || inspected.format === 'psdl') {
            importTask.update({ detail: 'Streaming .psdl tiled project & verifying CRC32...', progress: 25 });
            const res = await openTiledProjectFromBlob(file, { verifyChecksums: true, taskHandle: importTask });
            const loaded = res.document;
            if (linkedHandle && !asLayerOnly) {
              bindDocFileHandle(loaded.id, {
                handle: linkedHandle,
                fileName: file.name,
                format: 'psdl',
                quality: 0.94,
                includeLayers: true,
                includeAlpha: true,
              });
            }
            setDocuments((prev) => [...prev, loaded]);
            setActiveDocId(loaded.id);
            setShowHome(false);
            importTask.complete(`Opened ${res.verifiedTiles} verified tiles`);
            if (res.warnings.length > 0) {
              notify(res.warnings[0], 'error');
            } else {
              notify(`Opened tiled project "${loaded.name}" (${loaded.layers.length} layers, ${res.verifiedTiles} tiles verified)`);
            }
            continue;
          }

          if (ext === 'psd_d') {
            if (file.size >= 512 * 1024 * 1024) {
              throw new Error('JSON .psd_d project exceeds 512MB. Use .psdl (Tiled Large Project) for multi-GB files up to 100GB.');
            }
            importTask.update({ detail: 'Parsing native project...', progress: 45 });
            const text = await file.text();
            const loaded = deserializeNativeProject(text);
            if (linkedHandle && !asLayerOnly) {
              bindDocFileHandle(loaded.id, {
                handle: linkedHandle,
                fileName: file.name,
                format: 'psd_d',
                quality: 0.92,
                includeLayers: true,
                includeAlpha: true,
              });
            }
            setDocuments((prev) => [...prev, loaded]);
            setActiveDocId(loaded.id);
            setShowHome(false);
            importTask.complete('Native project loaded');
            notify(
              linkedHandle
                ? `Opened "${file.name}" — Ctrl+S overwrites this file`
                : `Opened project "${loaded.name}"`
            );
            continue;
          }

          if (ext === 'psd') {
            importTask.update({ detail: 'Parsing Photoshop PSD channels...', progress: 45 });
            const buf = await file.arrayBuffer();
            const report = importPsdBuffer(buf, file.name);
            if (linkedHandle && !asLayerOnly) {
              bindDocFileHandle(report.document.id, {
                handle: linkedHandle,
                fileName: file.name,
                format: 'psd',
                quality: 0.92,
                includeLayers: true,
                includeAlpha: true,
              });
            }
            setDocuments((prev) => [...prev, report.document]);
            setActiveDocId(report.document.id);
            setShowHome(false);
            importTask.complete(`PSD imported (${report.document.layers.length} layers)`);
            if (report.warnings.length > 0) {
              setActiveModal({ type: 'psd-report', warnings: report.warnings });
            } else {
              notify(
                linkedHandle
                  ? `Opened PSD "${file.name}" — Ctrl+S overwrites this file`
                  : `Imported PSD "${file.name}"`
              );
            }
            continue;
          }

          if (ext === 'pdf') {
            importTask.update({ detail: 'Reading layered PDF stream...', progress: 45 });
            const pdfBytes = new Uint8Array(await file.arrayBuffer());
            const restored = extractLayeredPdfDocument(pdfBytes, file.name);
            if (!restored) {
              importTask.fail('No editable layer metadata found');
              notify(`"${file.name}" has no editable layer metadata — open a Photoshop PDF saved from PHOTOSHOP D`, 'error');
              continue;
            }
            if (linkedHandle && !asLayerOnly) {
              bindDocFileHandle(restored.id, {
                handle: linkedHandle,
                fileName: file.name,
                format: 'pdf',
                quality: 0.94,
                includeLayers: true,
                includeAlpha: true,
              });
            }
            setDocuments((prev) => [...prev, restored]);
            setActiveDocId(restored.id);
            setShowHome(false);
            importTask.complete('PDF loaded');
            notify(
              linkedHandle
                ? `Opened layered PDF "${file.name}" (${restored.layers.length} layers) — Ctrl+S overwrites this file`
                : `Opened layered PDF "${file.name}" (${restored.layers.length} layers)`
            );
            continue;
          }

          if (ext === 'btf' || ext === 'tif' || ext === 'tiff' || inspected.isBigTiff || inspected.format === 'tiff') {
            importTask.update({
              detail: inspected.isBigTiff ? 'Streaming BigTIFF 64-bit IFD & tiles...' : 'Decoding TIFF...',
              progress: 40,
            });
            const decodedTiff = await decodeTiffOrBigTiffFromBlob(file, file.name);
            if (decodedTiff.document && !asLayerOnly) {
              const restored = decodedTiff.document;
              if (linkedHandle) {
                bindDocFileHandle(restored.id, {
                  handle: linkedHandle,
                  fileName: file.name,
                  format: inspected.isBigTiff ? 'bigtiff' : 'tiff',
                  quality: 0.94,
                  includeLayers: true,
                  includeAlpha: true,
                });
              }
              setDocuments((prev) => [...prev, restored]);
              setActiveDocId(restored.id);
              setShowHome(false);
              importTask.complete(`Opened layered ${inspected.isBigTiff ? 'BigTIFF' : 'TIFF'}`);
              notify(
                linkedHandle
                  ? `Opened layered ${inspected.isBigTiff ? 'BigTIFF' : 'TIFF'} "${file.name}" (${restored.layers.length} layers) — Ctrl+S overwrites this file`
                  : `Opened layered ${inspected.isBigTiff ? 'BigTIFF' : 'TIFF'} "${file.name}" (${restored.layers.length} layers)`
              );
              continue;
            }
            if (decodedTiff.pixels) {
              const pixelBuf = decodedTiff.pixels;
              if (asLayerOnly && activeDoc) {
                const newLayer: Layer = {
                  id: `layer_imp_${Date.now()}`,
                  name: file.name,
                  type: 'pixel',
                  visible: true,
                  locked: false,
                  opacity: 100,
                  fillOpacity: 100,
                  blendMode: 'normal',
                  parentId: null,
                  clippingMask: false,
                  transform: defaultTransform(),
                  pixels: pixelBuf,
                  styles: {},
                };
                updateDocument((d) => ({ ...d, layers: [...d.layers, newLayer], activeLayerId: newLayer.id }), `Import ${file.name}`);
                importTask.complete('Imported TIFF/BigTIFF layer');
                notify(`Imported "${file.name}" as layer`);
              } else {
                const doc = createDocumentFromDimensions(
                  file.name.replace(/\.[^.]+$/, ''),
                  pixelBuf.width,
                  pixelBuf.height,
                  72,
                  'transparent',
                  [
                    {
                      id: `layer_bg_${Date.now()}`,
                      name: 'Background',
                      type: 'pixel',
                      visible: true,
                      locked: false,
                      opacity: 100,
                      fillOpacity: 100,
                      blendMode: 'normal',
                      parentId: null,
                      clippingMask: false,
                      transform: defaultTransform(),
                      pixels: pixelBuf,
                      styles: {},
                    },
                  ]
                );
                doc.zoom = computeFitZoom(doc.width, doc.height);
                setDocuments((prev) => [...prev, doc]);
                setActiveDocId(doc.id);
                setShowHome(false);
                importTask.complete(`Opened ${pixelBuf.width}×${pixelBuf.height}`);
                notify(decodedTiff.warnings[0] || `Opened "${file.name}" (${pixelBuf.width}×${pixelBuf.height})`);
              }
              continue;
            }
            if (inspected.isBigTiff && inspected.width && inspected.height && !asLayerOnly) {
              const quota = await getRealStorageQuotaStatus();
              const assessment = assessLargeProjectSupport(file.size, quota);
              const budget = getProfileBudget(resolveEffectiveProfile(preferences), preferences);
              importTask.update({
                detail: `Building tiled virtual canvas for ${inspected.width.toLocaleString()}×${inspected.height.toLocaleString()} px BigTIFF...`,
                progress: 65,
              });
              const proxyRes = await buildDisplayProxyFromBlob(
                file,
                inspected.width,
                inspected.height,
                budget.maxPreviewDim,
                budget.previewMaxPixels,
                inspected.bigTiffInfo
              );
              const tsMeta = tiledSourceRegistry.register({
                blob: file,
                fileName: file.name,
                mimeType: file.type || 'image/tiff',
                origWidth: inspected.width,
                origHeight: inspected.height,
                displayScale: proxyRes.displayScale,
                isBigTiff: true,
                bigTiffInfo: inspected.bigTiffInfo,
                decodedImage: proxyRes.decodedFullRef,
              });
              const virtualBgLayer: Layer = {
                id: `layer_bg_${Date.now()}`,
                name: 'Background',
                type: 'pixel',
                visible: true,
                locked: false,
                opacity: 100,
                fillOpacity: 100,
                blendMode: 'normal',
                parentId: null,
                clippingMask: false,
                transform: defaultTransform(),
                pixels: proxyRes.pixels,
                tiledSource: tsMeta,
                styles: {},
              };
              const virtualDoc = createDocumentFromDimensions(
                file.name.replace(/\.[^.]+$/, ''),
                inspected.width,
                inspected.height,
                72,
                'transparent',
                [virtualBgLayer]
              );
              virtualDoc.zoom = computeFitZoom(virtualDoc.width, virtualDoc.height);
              setDocuments((prev) => [...prev, virtualDoc]);
              setActiveDocId(virtualDoc.id);
              setShowHome(false);
              importTask.complete(`Opened ${inspected.width.toLocaleString()}×${inspected.height.toLocaleString()} BigTIFF`);
              notify(proxyRes.warning || decodedTiff.warnings[0] || assessment.summary);
              continue;
            }
          }

          let pixelBuf: PixelBuffer;
          let tiledMeta: TiledImageSourceMeta | undefined;
          let origDocW = 0;
          let origDocH = 0;
          let importWarning: string | undefined;

          if (ext === 'bmp') {
            const dims = await parseImageDimensionsFromBlob(file, file.name);
            const budget = getProfileBudget(resolveEffectiveProfile(preferences), preferences);
            if (dims && needsTiledImagePipeline(dims.width, dims.height, budget.maxDecodeDim)) {
              importTask.update({
                detail: `Preserving ${dims.width.toLocaleString()}×${dims.height.toLocaleString()} px BMP via virtual tiles...`,
                progress: 50,
              });
              const proxyRes = await buildDisplayProxyFromBlob(
                file,
                dims.width,
                dims.height,
                budget.maxPreviewDim,
                budget.previewMaxPixels
              );
              pixelBuf = proxyRes.pixels;
              origDocW = dims.width;
              origDocH = dims.height;
              importWarning = proxyRes.warning;
              tiledMeta = tiledSourceRegistry.register({
                blob: file,
                fileName: file.name,
                mimeType: file.type || 'image/bmp',
                origWidth: dims.width,
                origHeight: dims.height,
                displayScale: proxyRes.displayScale,
                decodedImage: proxyRes.decodedFullRef,
              });
            } else {
              pixelBuf = decodeBMP(new Uint8Array(await file.arrayBuffer()));
              origDocW = pixelBuf.width;
              origDocH = pixelBuf.height;
            }
          } else if (ext === 'tif' || ext === 'tiff') {
            pixelBuf = decodeTIFF(new Uint8Array(await file.arrayBuffer()));
            origDocW = pixelBuf.width;
            origDocH = pixelBuf.height;
          } else {
            // PNG, JPG, JPEG, WebP, GIF, SVG — preserve exact original dimensions even above 16,384 px!
            importTask.update({ detail: 'Inspecting image header dimensions...', progress: 25 });
            const budget = getProfileBudget(resolveEffectiveProfile(preferences), preferences);
            const headerDims = await parseImageDimensionsFromBlob(file, file.name);

            if (headerDims && needsTiledImagePipeline(headerDims.width, headerDims.height, budget.maxDecodeDim)) {
              importTask.update({
                detail: `Opening ${headerDims.width.toLocaleString()}×${headerDims.height.toLocaleString()} px scan via virtual canvas tiles...`,
                progress: 55,
              });
              const proxyRes = await buildDisplayProxyFromBlob(
                file,
                headerDims.width,
                headerDims.height,
                budget.maxPreviewDim,
                budget.previewMaxPixels
              );
              pixelBuf = proxyRes.pixels;
              origDocW = headerDims.width;
              origDocH = headerDims.height;
              importWarning = proxyRes.warning;
              tiledMeta = tiledSourceRegistry.register({
                blob: file,
                fileName: file.name,
                mimeType: file.type || (ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`),
                origWidth: headerDims.width,
                origHeight: headerDims.height,
                displayScale: proxyRes.displayScale,
                decodedImage: proxyRes.decodedFullRef,
              });
            } else {
              importTask.update({ detail: 'Decoding full-resolution image...', progress: 50 });
              const url = URL.createObjectURL(file);
              const img = new Image();
              try {
                await new Promise<void>((resolve, reject) => {
                  img.onload = () => resolve();
                  img.onerror = () => reject(new Error(`Cannot decode image format "${file.name}".`));
                  img.src = url;
                });
                const natW = img.naturalWidth || headerDims?.width || 800;
                const natH = img.naturalHeight || headerDims?.height || 600;
                // Double-check actual decoded dimensions against single-canvas budget (e.g., SVG without px header)
                if (needsTiledImagePipeline(natW, natH, budget.maxDecodeDim)) {
                  const proxyRes = await buildDisplayProxyFromBlob(
                    file,
                    natW,
                    natH,
                    budget.maxPreviewDim,
                    budget.previewMaxPixels
                  );
                  pixelBuf = proxyRes.pixels;
                  origDocW = natW;
                  origDocH = natH;
                  importWarning = proxyRes.warning;
                  tiledMeta = tiledSourceRegistry.register({
                    blob: file,
                    fileName: file.name,
                    mimeType: file.type || `image/${ext || 'png'}`,
                    origWidth: natW,
                    origHeight: natH,
                    displayScale: proxyRes.displayScale,
                    decodedImage: img,
                  });
                } else {
                  const c = document.createElement('canvas');
                  c.width = natW;
                  c.height = natH;
                  const ctx = c.getContext('2d')!;
                  ctx.imageSmoothingEnabled = true;
                  ctx.imageSmoothingQuality = 'high';
                  ctx.drawImage(img, 0, 0, natW, natH);
                  const imgData = ctx.getImageData(0, 0, natW, natH);
                  pixelBuf = { width: natW, height: natH, data: imgData.data };
                  origDocW = natW;
                  origDocH = natH;
                }
              } finally {
                URL.revokeObjectURL(url);
              }
            }
          }

          if (asLayerOnly && activeDoc) {
            const newLayer: Layer = {
              id: `layer_imp_${Date.now()}`,
              name: file.name,
              type: 'pixel',
              visible: true,
              locked: false,
              opacity: 100,
              fillOpacity: 100,
              blendMode: 'normal',
              parentId: null,
              clippingMask: false,
              transform: defaultTransform(),
              pixels: pixelBuf,
              ...(tiledMeta ? { tiledSource: tiledMeta } : {}),
              styles: {},
            };
            updateDocument((d) => ({ ...d, layers: [...d.layers, newLayer], activeLayerId: newLayer.id }), `Import ${file.name}`);
            importTask.complete(
              tiledMeta ? `Imported ${origDocW.toLocaleString()}×${origDocH.toLocaleString()} tiled layer` : 'Imported layer'
            );
            notify(
              importWarning ||
                (tiledMeta
                  ? `Imported "${file.name}" (${origDocW.toLocaleString()}×${origDocH.toLocaleString()} px original preserved via virtual tiles)`
                  : `Imported "${file.name}" as layer`)
            );
          } else {
            const docW = origDocW || pixelBuf.width;
            const docH = origDocH || pixelBuf.height;
            const doc = createDocumentFromDimensions(
              file.name.replace(/\.[^.]+$/, ''),
              docW,
              docH,
              72,
              'transparent',
              [
                {
                  id: `layer_bg_${Date.now()}`,
                  name: 'Background',
                  type: 'pixel',
                  visible: true,
                  locked: false,
                  opacity: 100,
                  fillOpacity: 100,
                  blendMode: 'normal',
                  parentId: null,
                  clippingMask: false,
                  transform: defaultTransform(),
                  pixels: pixelBuf,
                  ...(tiledMeta ? { tiledSource: tiledMeta } : {}),
                  styles: {},
                },
              ]
            );
            doc.zoom = computeFitZoom(doc.width, doc.height);
            const inferredFormat = inferFormatFromFileName(file.name);
            if (linkedHandle && inferredFormat) {
              bindDocFileHandle(doc.id, {
                handle: linkedHandle,
                fileName: file.name,
                format: inferredFormat,
                quality: Math.max(0.1, Math.min(1, preferences.fileHandling.defaultExportQuality / 100)),
                includeLayers:
                  inferredFormat === 'psdl' ||
                  inferredFormat === 'bigtiff' ||
                  inferredFormat === 'psd' ||
                  inferredFormat === 'psd_d' ||
                  inferredFormat === 'tiff' ||
                  inferredFormat === 'pdf' ||
                  inferredFormat === 'pdf-unmerged',
                includeAlpha: true,
              });
            }
            setDocuments((prev) => [...prev, doc]);
            setActiveDocId(doc.id);
            setShowHome(false);
            importTask.complete(`Opened ${docW.toLocaleString()}×${docH.toLocaleString()}`);
            notify(
              importWarning ||
                (linkedHandle && inferredFormat
                  ? `Opened "${file.name}" (${docW.toLocaleString()}×${docH.toLocaleString()} px) — Ctrl+S replaces this file`
                  : tiledMeta
                  ? `Opened "${file.name}" at full ${docW.toLocaleString()}×${docH.toLocaleString()} px via virtual canvas tiles`
                  : `Opened "${file.name}" (${docW.toLocaleString()}×${docH.toLocaleString()} px)`)
            );
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : `Failed to open "${file.name}"`;
          importTask.fail(msg);
          notify(msg, 'error');
        }
      }
    },
    [activeDoc, bindDocFileHandle, computeFitZoom, notify, preferences, updateDocument]
  );

  const handleTriggerOpenFile = useCallback(async () => {
    const res = await pickOpenFilesWithHandles();
    if (res.status === 'cancelled') return;
    if (res.status === 'picked') {
      await handleOpenFiles(
        res.items.map((item) => item.file),
        false,
        res.items.map((item) => item.handle)
      );
      return;
    }
    fileInputRef.current?.click();
  }, [handleOpenFiles]);

  const handleCreateLightroomSample = useCallback(
    (kind: 'editorial-dusk' | 'studio-cobalt' | 'warm-monochrome') => {
      const w = 1440;
      const h = 960;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d')!;

      const grad = ctx.createLinearGradient(0, 0, w, h);
      if (kind === 'editorial-dusk') {
        grad.addColorStop(0, '#1e1b4b');
        grad.addColorStop(0.5, '#7c2d12');
        grad.addColorStop(1, '#f59e0b');
      } else if (kind === 'studio-cobalt') {
        grad.addColorStop(0, '#0f172a');
        grad.addColorStop(0.55, '#1d4ed8');
        grad.addColorStop(1, '#38bdf8');
      } else {
        grad.addColorStop(0, '#111827');
        grad.addColorStop(0.5, '#52525b');
        grad.addColorStop(1, '#e4e4e7');
      }
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);

      // Architectural light shapes for immediate retouching / fx experimentation
      ctx.save();
      ctx.globalAlpha = 0.25;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(w * 0.65, h * 0.36, 220, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 0.16;
      ctx.fillStyle = '#000000';
      ctx.beginPath();
      ctx.moveTo(0, h);
      ctx.lineTo(w * 0.42, h * 0.48);
      ctx.lineTo(w * 0.72, h * 0.72);
      ctx.lineTo(w, h * 0.38);
      ctx.lineTo(w, h);
      ctx.closePath();
      ctx.fill();
      ctx.restore();

      const img = ctx.getImageData(0, 0, w, h);
      const label =
        kind === 'editorial-dusk'
          ? 'Editorial Dusk (RAW)'
          : kind === 'studio-cobalt'
          ? 'Studio Cobalt Portrait'
          : 'Warm Monochrome Frame';
      const doc = createDocumentFromDimensions(label, w, h, 300, 'transparent', [
        {
          id: `layer_lr_${Date.now()}`,
          name: 'Lightroom Photo',
          type: 'pixel',
          visible: true,
          locked: false,
          opacity: 100,
          fillOpacity: 100,
          blendMode: 'normal',
          parentId: null,
          clippingMask: false,
          transform: defaultTransform(),
          pixels: { width: w, height: h, data: img.data },
          styles: {},
        },
      ]);
      doc.zoom = computeFitZoom(w, h);
      setDocuments((prev) => [...prev, doc]);
      setActiveDocId(doc.id);
      setShowHome(false);
    },
    [computeFitZoom]
  );

  const handleSaveNative = useCallback(
    async (copyName?: string) => {
      canvasNudgeRef.current?.flush();
      if (!activeDoc) return;
      const saveTask = backgroundTaskManager.startTask('save', `Save ${copyName || activeDoc.name}`, {
        detail: 'Preparing project save...',
      });

      // Authentic Adobe Photoshop Ctrl+S behavior:
      // 1) If this document is already linked to a file on device storage, overwrite THAT exact file in place.
      // 2) Otherwise, prompt once with the device Save picker and remember the chosen file handle.
      // 3) If direct disk overwrite is unavailable in the browser/iframe, fall back to download + Recent Projects.
      if (!copyName) {
        let linked = linkedFileHandlesRef.current.get(activeDoc.id) ?? null;
        if (!linked) {
          const stored = await loadStoredFileHandle(activeDoc.id);
          if (stored?.handle && typeof (stored.handle as WritableFileHandleLike).createWritable === 'function') {
            const inferred = inferFormatFromFileName(stored.fileName) ?? (stored.format as ExportFormat) ?? 'psd_d';
            linked = {
              handle: stored.handle as WritableFileHandleLike,
              fileName: stored.fileName,
              format: inferred,
              quality: stored.quality ?? 0.92,
              includeLayers:
                stored.includeLayers ??
                (inferred === 'psdl' ||
                  inferred === 'bigtiff' ||
                  inferred === 'psd' ||
                  inferred === 'psd_d' ||
                  inferred === 'tiff' ||
                  inferred === 'pdf' ||
                  inferred === 'pdf-unmerged'),
              includeAlpha: stored.includeAlpha ?? true,
            };
            linkedFileHandlesRef.current.set(activeDoc.id, linked);
          }
        }

        if (linked) {
          try {
            const granted = await ensureReadWritePermission(linked.handle);
            if (!granted) {
              saveTask.fail('Save permission denied');
              notify('Save permission denied — use Save As (Ctrl+Shift+S) to choose a file', 'error');
              return;
            }
            const { blob, warnings } = await exportDocumentAsBlob(activeDoc, linked.format, {
              quality: linked.quality,
              includeLayers: linked.includeLayers,
              includeAlpha: linked.includeAlpha,
              maxTileDim: preferences.performance.exportTileSize ?? 4096,
              preferStreaming: preferences.performance.preferStreamingExport !== false,
            });
            clearAllMemoryPools();
            await overwriteHandleWithBlob(linked.handle, blob);
            if (linked.format === 'psdl' || linked.format === 'psd_d' || linked.format === 'psd' || linked.format === 'tiff' || linked.format === 'bigtiff' || linked.format === 'pdf') {
              await saveRecentProject(activeDoc);
              loadRecentProjects().then(setRecentProjects);
            }
            updateDocument((d) => ({ ...d, dirty: false }));
            saveTask.complete(`Saved "${linked.fileName}"`);
            notify(warnings[0] ? `Saved "${linked.fileName}" — ${warnings[0]}` : `Saved & replaced "${linked.fileName}"`);
            return;
          } catch (err: unknown) {
            clearAllMemoryPools();
            // Handle became stale/deleted — prompt user to pick again below
            linkedFileHandlesRef.current.delete(activeDoc.id);
            notify(
              err instanceof Error ? `Could not overwrite "${linked.fileName}" — pick save location` : 'Re-select save location',
              'error'
            );
          }
        }

        const picked = await pickSaveHandleForDoc(activeDoc.name, 'psd_d');
        if (picked.status === 'cancelled') {
          saveTask.fail('Cancelled');
          return;
        }
        if (picked.status === 'picked') {
          try {
            const format = picked.format;
            const info: LinkedFileInfo = {
              handle: picked.handle,
              fileName: picked.handle.name,
              format,
              quality: Math.max(0.1, Math.min(1, preferences.fileHandling.defaultExportQuality / 100)),
              includeLayers:
                format === 'psdl' ||
                format === 'bigtiff' ||
                format === 'psd' ||
                format === 'psd_d' ||
                format === 'tiff' ||
                format === 'pdf' ||
                format === 'pdf-unmerged',
              includeAlpha: true,
            };
            const { blob, warnings } = await exportDocumentAsBlob(activeDoc, format, {
              quality: info.quality,
              includeLayers: info.includeLayers,
              includeAlpha: info.includeAlpha,
              maxTileDim: preferences.performance.exportTileSize ?? 4096,
              preferStreaming: preferences.performance.preferStreamingExport !== false,
            });
            clearAllMemoryPools();
            await overwriteHandleWithBlob(picked.handle, blob);
            bindDocFileHandle(activeDoc.id, info);
            if (format === 'psdl' || format === 'psd_d' || format === 'psd' || format === 'tiff' || format === 'bigtiff' || format === 'pdf') {
              await saveRecentProject(activeDoc);
              loadRecentProjects().then(setRecentProjects);
            }
            const baseName = picked.handle.name.replace(/\.[^.]+$/, '') || activeDoc.name;
            updateDocument((d) => ({ ...d, name: baseName, dirty: false }));
            saveTask.complete(`Saved "${picked.handle.name}"`);
            notify(warnings[0] ? `Saved "${picked.handle.name}" — ${warnings[0]}` : `Saved "${picked.handle.name}" — Ctrl+S will overwrite this file`);
            return;
          } catch (err: unknown) {
            clearAllMemoryPools();
            const msg = err instanceof Error ? err.message : 'Save failed.';
            saveTask.fail(msg);
            notify(msg, 'error');
            return;
          }
        }
      }

      // Fallback download (copy save or sandboxed iframe without File System Access API)
      const json = serializeNativeProject(activeDoc);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${copyName || activeDoc.name}.psd_d`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      await saveRecentProject(activeDoc);
      loadRecentProjects().then(setRecentProjects);
      if (!copyName) {
        updateDocument((d) => ({ ...d, dirty: false }));
      }
      saveTask.complete(`Saved "${copyName || activeDoc.name}.psd_d"`);
      notify(`Saved "${copyName || activeDoc.name}.psd_d"`);
    },
    [
      activeDoc,
      bindDocFileHandle,
      notify,
      preferences.fileHandling.defaultExportQuality,
      preferences.performance.exportTileSize,
      preferences.performance.preferStreamingExport,
      updateDocument,
    ]
  );

  const handleExportFormat = useCallback(
    async (
      format: ExportFormat,
      quality = 0.92,
      exportOpts?: {
        strategy?: 'original' | 'optimized';
        optimizedDpi?: number;
        useServerSession?: boolean;
        resumeSessionId?: string;
        maxTileDim?: 1024 | 2048 | 4096;
        includeLayers?: boolean;
        includeAlpha?: boolean;
        preferStreaming?: boolean;
      }
    ) => {
      if (!activeDoc) return;

      const isOptimized = exportOpts?.strategy === 'optimized';
      const { doc: targetDoc, summary: optimizedSummary } = isOptimized
        ? buildOptimizedExportDocument(activeDoc, {
            targetDpi: exportOpts?.optimizedDpi,
            maxPixelDim: 16_384,
          })
        : { doc: activeDoc, summary: '' };

      const limits = detectBrowserCanvasLimits();
      const effectiveTileDim = exportOpts?.maxTileDim ?? preferences.performance.exportTileSize ?? 4096;
      const effectivePreferStreaming =
        exportOpts?.preferStreaming ?? preferences.performance.preferStreamingExport !== false;
      const includeLayers = exportOpts?.includeLayers ?? true;
      const includeAlpha = exportOpts?.includeAlpha ?? true;

      const preFlight = await validateExportPreFlight(
        targetDoc.width,
        targetDoc.height,
        targetDoc.dpi,
        format,
        {
          quality,
          includeAlpha,
          hasNativeDiskStream: isTauriDesktop(),
        }
      );
      if (!preFlight.ok) {
        notify(preFlight.errors[0] || `Export blocked for ${format.toUpperCase()}.`, 'error');
        return;
      }
      if (preFlight.warnings.length > 0 && !isOptimized) {
        notify(preFlight.warnings[0]);
      }

      const isStripFormat =
        format === 'png' || format === 'jpg' || format === 'webp' || format === 'tiff' || format === 'bigtiff';
      const hasTiledSource = targetDoc.layers.some((l) => l.visible && Boolean(l.tiledSource && !l.tiledSource.editsApplied));
      const needsStripPipeline =
        exportOpts?.useServerSession ||
        Boolean(exportOpts?.resumeSessionId) ||
        targetDoc.width > limits.maxDim ||
        targetDoc.height > limits.maxDim ||
        targetDoc.width * targetDoc.height > limits.maxPixels ||
        (effectivePreferStreaming &&
          (Math.max(targetDoc.width, targetDoc.height) > Math.min(effectiveTileDim, 4096) ||
            targetDoc.width * targetDoc.height > 8_388_608)) ||
        hasTiledSource;

      if (needsStripPipeline && isStripFormat) {
        tiledExportCancelRef.current = false;
        setTiledExportProgress({
          completed: 0,
          total: 1,
          pct: 0,
          label: `Planning ${isOptimized ? 'optimized' : 'exact-resolution'} ${format.toUpperCase()} strip export...`,
          currentStripWidth: Math.min(effectiveTileDim, targetDoc.width),
          currentStripHeight: Math.min(2048, targetDoc.height),
        });
        try {
          const embeddedLayersJson =
            includeLayers && (format === 'tiff' || format === 'bigtiff')
              ? serializeDocumentInternal(targetDoc, false)
              : undefined;
          const result = await exportDocumentInStrips(targetDoc, format, {
            quality,
            includeLayers,
            includeAlpha,
            embeddedLayersJson,
            maxTileDim: effectiveTileDim,
            preferStreaming: effectivePreferStreaming,
            useWorker: preferences.performance.useWorkerExport !== false,
            useServerSession: exportOpts?.useServerSession,
            resumeSessionId: exportOpts?.resumeSessionId,
            onProgress: (p) => setTiledExportProgress(p),
            isCancelled: () => tiledExportCancelRef.current,
          });
          if (result.cancelled) {
            notify(
              result.resumableSessionId
                ? 'Export paused — checkpoint saved. Open Large-Format Config to resume.'
                : 'Strip export cancelled'
            );
          } else if (result.mode === 'server-session' && result.downloadUrl) {
            if (!result.verified) {
              throw new Error(result.verificationMessage || 'Server export verification failed.');
            }
            const a = document.createElement('a');
            a.href = result.downloadUrl;
            a.download = `${targetDoc.name}.${result.extension}`;
            a.click();
            notify(
              `${result.verificationMessage || 'Verified server export'}${isOptimized ? ` (${optimizedSummary})` : ''}`
            );
          } else if (result.mode === 'single-blob' && result.blob) {
            const check = await verifyExportedBlob(
              result.blob,
              result.upgradedToBigTiff ? 'bigtiff' : format,
              targetDoc.width,
              targetDoc.height,
              targetDoc.dpi
            );
            if (!check.ok) throw new Error(check.message);
            const url = URL.createObjectURL(result.blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `${targetDoc.name}.${result.extension}`;
            a.click();
            window.setTimeout(() => URL.revokeObjectURL(url), 1500);
            notify(
              result.upgradedToBigTiff
                ? `Verified & exported ${targetDoc.name}.${result.extension} (auto-upgraded to 64-bit BigTIFF above 4 GB)`
                : `${check.message}${isOptimized ? ` (${optimizedSummary})` : ''}`
            );
          } else {
            notify(`Exported ${result.exportedCount} full-resolution ${format.toUpperCase()} tiles + manifest`);
          }
        } catch (err: unknown) {
          notify(err instanceof Error ? err.message : 'Tiled export failed.', 'error');
        } finally {
          clearAllMemoryPools();
          window.setTimeout(() => setTiledExportProgress(null), 600);
        }
        return;
      }

      try {
        const { blob, extension, warnings } = await exportDocumentAsBlob(targetDoc, format, {
          quality,
          includeLayers,
          includeAlpha,
          maxTileDim: effectiveTileDim,
          preferStreaming: effectivePreferStreaming,
        });
        const check = await verifyExportedBlob(blob, format, targetDoc.width, targetDoc.height, targetDoc.dpi);
        if (!check.ok) {
          throw new Error(check.message);
        }
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${targetDoc.name}.${extension}`;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1500);
        notify(
          warnings.length > 0
            ? `${check.message} — Notice: ${warnings[0]}`
            : `${check.message}${isOptimized ? ` (${optimizedSummary})` : ''}`
        );
      } catch (err: unknown) {
        notify(err instanceof Error ? err.message : 'Export failed.', 'error');
      } finally {
        clearAllMemoryPools();
      }
    },
    [
      activeDoc,
      notify,
      preferences.performance.exportTileSize,
      preferences.performance.preferStreamingExport,
      preferences.performance.useWorkerExport,
    ]
  );

  const handleSaveAsExecute = useCallback(
    async (req: SaveAsRequest) => {
      if (!activeDoc) return;

      const extMap: Record<ExportFormat, string> = {
        psdl: 'psdl',
        psd_d: 'psd_d',
        bigtiff: 'btf',
        psb: 'psb',
        psd: 'psd',
        pdf: 'pdf',
        'pdf-unmerged': 'pdf',
        tiff: 'tiff',
        png: 'png',
        jpg: 'jpg',
        webp: 'webp',
        bmp: 'bmp',
        svg: 'svg',
      };
      const baseExt = extMap[req.format] || 'png';
      const finalExt = req.lowerCaseExtension ? baseExt.toLowerCase() : baseExt.toUpperCase();
      const suggestedName = `${req.fileName}.${finalExt}`;

      type PickerType = { description: string; accept: Record<string, string[]> };
      const allPickerTypes: Record<ExportFormat, PickerType> = {
        psdl: { description: 'PHOTOSHOP D Tiled Large Project (*.PSDL)', accept: { 'application/octet-stream': ['.psdl'] } },
        psd_d: { description: 'PHOTOSHOP D Project (*.PSD_D)', accept: { 'application/json': ['.psd_d'] } },
        bigtiff: { description: 'BigTIFF 64-bit Large Image (*.BTF;*.TIF)', accept: { 'image/tiff': ['.btf', '.tiff', '.tif'] } },
        psb: { description: 'Photoshop Large Document Format (*.PSB)', accept: { 'image/vnd.adobe.photoshop': ['.psb'] } },
        psd: { description: 'Photoshop (*.PSD)', accept: { 'image/vnd.adobe.photoshop': ['.psd'] } },
        pdf: { description: 'Photoshop PDF (*.PDF)', accept: { 'application/pdf': ['.pdf'] } },
        'pdf-unmerged': { description: 'Non-Merged PDF (*.PDF)', accept: { 'application/pdf': ['.pdf'] } },
        tiff: { description: 'TIFF (*.TIF;*.TIFF)', accept: { 'image/tiff': ['.tiff', '.tif'] } },
        png: { description: 'PNG (*.PNG)', accept: { 'image/png': ['.png'] } },
        jpg: { description: 'JPEG (*.JPG;*.JPEG)', accept: { 'image/jpeg': ['.jpg', '.jpeg'] } },
        webp: { description: 'WebP (*.WEBP)', accept: { 'image/webp': ['.webp'] } },
        bmp: { description: 'BMP (*.BMP)', accept: { 'image/bmp': ['.bmp'] } },
        svg: { description: 'SVG (*.SVG)', accept: { 'image/svg+xml': ['.svg'] } },
      };

      let fileHandle: {
        name: string;
        createWritable: () => Promise<{
          write: (data: Blob | BlobPart | Uint8Array) => Promise<void>;
          close: () => Promise<void>;
          abort?: () => Promise<void>;
        }>;
      } | null = null;
      const showPicker = (window as unknown as {
        showSaveFilePicker?: (opts: {
          suggestedName?: string;
          excludeAcceptAllOption?: boolean;
          types?: PickerType[];
        }) => Promise<typeof fileHandle>;
      }).showSaveFilePicker;

      if (req.useDevicePicker && typeof showPicker === 'function') {
        const orderedTypes: PickerType[] = [
          allPickerTypes[req.format],
          ...(['psdl', 'psd_d', 'bigtiff', 'psb', 'psd', 'pdf', 'pdf-unmerged', 'tiff', 'png', 'jpg', 'webp', 'bmp', 'svg'] as ExportFormat[])
            .filter((k) => k !== req.format)
            .map((k) => allPickerTypes[k]),
        ];
        try {
          fileHandle = await showPicker({
            suggestedName,
            excludeAcceptAllOption: false,
            types: orderedTypes,
          });
        } catch (err: unknown) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            return; // User cancelled device file dialog
          }
          // Fall back to standard download if iframe/browser disallows showSaveFilePicker
          fileHandle = null;
        }
      }

      try {
        const limits = detectBrowserCanvasLimits();
        const effectiveTileDim = preferences.performance.exportTileSize ?? 4096;
        const effectivePreferStreaming = preferences.performance.preferStreamingExport !== false;
        const isStripFormat = (
          fmt: ExportFormat
        ): fmt is 'png' | 'jpg' | 'webp' | 'tiff' | 'bigtiff' =>
          fmt === 'png' || fmt === 'jpg' || fmt === 'webp' || fmt === 'tiff' || fmt === 'bigtiff';
        const hasTiledSource = activeDoc.layers.some((l) => l.visible && Boolean(l.tiledSource && !l.tiledSource.editsApplied));
        const needsStripPipeline =
          activeDoc.width > limits.maxDim ||
          activeDoc.height > limits.maxDim ||
          activeDoc.width * activeDoc.height > limits.maxPixels ||
          (effectivePreferStreaming &&
            (Math.max(activeDoc.width, activeDoc.height) > Math.min(effectiveTileDim, 4096) ||
              activeDoc.width * activeDoc.height > 8_388_608)) ||
          hasTiledSource;

        let blob: Blob | null = null;
        let streamedDirectly = false;
        let warnings: string[] = [];

        if (needsStripPipeline && isStripFormat(req.format)) {
          tiledExportCancelRef.current = false;
          setTiledExportProgress({
            completed: 0,
            total: 1,
            pct: 0,
            label: `Planning exact-resolution ${req.format.toUpperCase()} strip export...`,
            currentStripWidth: Math.min(effectiveTileDim, activeDoc.width),
            currentStripHeight: Math.min(2048, activeDoc.height),
          });
          let writableStream: WritableChunkStream | undefined;
          if (fileHandle && (req.format === 'png' || req.format === 'jpg' || req.format === 'tiff' || req.format === 'bigtiff')) {
            writableStream = (await fileHandle.createWritable()) as WritableChunkStream;
          }
          try {
            const embeddedLayersJson =
              req.includeLayers && (req.format === 'tiff' || req.format === 'bigtiff')
                ? serializeDocumentInternal(activeDoc, false)
                : undefined;
            const result = await exportDocumentInStrips(activeDoc, req.format, {
              quality: req.quality,
              includeLayers: req.includeLayers,
              includeAlpha: req.includeAlpha,
              embeddedLayersJson,
              maxTileDim: effectiveTileDim,
              preferStreaming: effectivePreferStreaming,
              useWorker: preferences.performance.useWorkerExport !== false,
              writableStream,
              onProgress: (p) => setTiledExportProgress(p),
              isCancelled: () => tiledExportCancelRef.current,
            });
            if (result.cancelled) {
              notify('Strip export cancelled');
              return;
            }
            if (result.mode === 'strip-downloads') {
              notify(`Exported ${result.exportedCount} full-resolution ${req.format.toUpperCase()} tiles + manifest`);
              return;
            }
            if (result.mode === 'streamed-disk') {
              streamedDirectly = true;
            } else {
              if (!result.blob) {
                throw new Error('Strip export did not produce an output blob.');
              }
              blob = result.blob;
            }
            if (result.upgradedToBigTiff) {
              warnings = ['Auto-upgraded to 64-bit BigTIFF because output exceeded classic 4 GB TIFF limit.'];
            }
          } finally {
            window.setTimeout(() => setTiledExportProgress(null), 600);
          }
        } else {
          const exported = await exportDocumentAsBlob(activeDoc, req.format, {
            quality: req.quality,
            includeLayers: req.includeLayers,
            includeAlpha: req.includeAlpha,
            separatePdfPages: req.separatePdfPages,
            maxTileDim: effectiveTileDim,
            preferStreaming: effectivePreferStreaming,
          });
          const check = await verifyExportedBlob(exported.blob, req.format, activeDoc.width, activeDoc.height, activeDoc.dpi);
          if (!check.ok) {
            throw new Error(check.message);
          }
          blob = exported.blob;
          warnings = exported.warnings;
        }

        if (streamedDirectly && fileHandle) {
          if (!req.asCopy) {
            const linkedFormat = inferFormatFromFileName(fileHandle.name) ?? req.format;
            bindDocFileHandle(activeDoc.id, {
              handle: fileHandle as WritableFileHandleLike,
              fileName: fileHandle.name,
              format: linkedFormat,
              quality: req.quality,
              includeLayers: req.includeLayers,
              includeAlpha: req.includeAlpha,
            });
          }
          notify(`Verified & streamed "${fileHandle.name}" directly to disk`);
        } else if (fileHandle && blob) {
          const writable = await fileHandle.createWritable();
          await writable.write(blob);
          await writable.close();
          if (!req.asCopy) {
            const linkedFormat = inferFormatFromFileName(fileHandle.name) ?? req.format;
            bindDocFileHandle(activeDoc.id, {
              handle: fileHandle as WritableFileHandleLike,
              fileName: fileHandle.name,
              format: linkedFormat,
              quality: req.quality,
              includeLayers: req.includeLayers,
              includeAlpha: req.includeAlpha,
            });
            notify(
              warnings[0]
                ? `Saved "${fileHandle.name}" — ${warnings[0]}`
                : `Saved "${fileHandle.name}" — Ctrl+S will overwrite this file`
            );
          } else {
            notify(`Saved copy "${fileHandle.name}" to device`);
          }
        } else if (blob) {
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = suggestedName;
          a.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 1500);
          notify(warnings[0] ? `Saved "${suggestedName}" — ${warnings[0]}` : `Saved "${suggestedName}"`);
        }

        if (req.format === 'psd_d' || req.format === 'psdl') {
          await saveRecentProject(activeDoc);
          loadRecentProjects().then(setRecentProjects);
        }
        if (!req.asCopy) {
          updateDocument((d) => ({
            ...d,
            name: req.format === 'psdl' || req.format === 'psd_d' || req.format === 'psd' ? req.fileName : d.name,
            dirty: false,
          }));
        }
      } catch (err: unknown) {
        notify(err instanceof Error ? err.message : 'Save As failed.', 'error');
      } finally {
        clearAllMemoryPools();
      }
    },
    [
      activeDoc,
      bindDocFileHandle,
      notify,
      preferences.performance.exportTileSize,
      preferences.performance.preferStreamingExport,
      preferences.performance.useWorkerExport,
      updateDocument,
    ]
  );

  const handleCopy = useCallback(() => {
    if (!activeDoc) return;
    const isPathTool = ['pen', 'freeform-pen', 'curvature-pen', 'path-select', 'direct-select'].includes(activeTool);
    const activePath =
      activeDoc.paths.find((p) => p.id === activeDoc.activePathId) ??
      activeDoc.paths[activeDoc.paths.length - 1];
    if (isPathTool && !activeDoc.selection && activePath && activePath.points.length > 0) {
      setClipboardBuffer({
        buffer: createPixelBuffer(1, 1),
        offsetX: 0,
        offsetY: 0,
        path: { ...activePath, points: activePath.points.map((p) => ({ ...p })) },
      });
      notify(`Copied path "${activePath.name}" to clipboard`);
      return;
    }

    if (activeLayer?.editingMask && activeLayer.mask) {
      const { buffer, hasContent } = extractSelectionPixels(activeLayer.mask, activeDoc.selection, 0, 0);
      if (!hasContent) {
        notify('Selected mask area is empty', 'error');
        return;
      }
      setClipboardBuffer({ buffer, offsetX: 0, offsetY: 0, isMask: true });
      notify('Copied mask selection to clipboard');
      return;
    }

    if (activeLayer?.type === 'pixel' && activeLayer.pixels) {
      if (activeDoc.selection && hasComplexLayerTransform(activeLayer.transform)) {
        const raster = rasterizeLayerToBuffer(activeLayer, activeDoc.width, activeDoc.height, activeDoc.paths);
        const { buffer, hasContent } = extractSelectionPixels(raster, activeDoc.selection, 0, 0);
        if (!hasContent) {
          notify('Selected area on active layer is empty', 'error');
          return;
        }
        setClipboardBuffer({ buffer, offsetX: 0, offsetY: 0 });
      } else {
        const { buffer, hasContent } = extractSelectionPixels(
          activeLayer.pixels,
          activeDoc.selection,
          activeLayer.transform.x,
          activeLayer.transform.y
        );
        if (!hasContent) {
          notify(activeDoc.selection ? 'Selected area on active layer is empty' : 'Active layer has no pixels to copy', 'error');
          return;
        }
        setClipboardBuffer({ buffer, offsetX: activeLayer.transform.x, offsetY: activeLayer.transform.y });
      }
      notify('Copied selection to clipboard');
      return;
    }

    if (activeLayer && (activeLayer.type === 'shape' || activeLayer.type === 'text' || activeLayer.type === 'fill')) {
      const raster = rasterizeLayerToBuffer(activeLayer, activeDoc.width, activeDoc.height, activeDoc.paths);
      if (activeDoc.selection) {
        const { buffer, hasContent } = extractSelectionPixels(raster, activeDoc.selection, 0, 0);
        if (!hasContent) {
          notify('Selected area on active layer is empty', 'error');
          return;
        }
        setClipboardBuffer({ buffer, offsetX: 0, offsetY: 0 });
        notify('Copied layer selection to clipboard');
      } else {
        setClipboardBuffer({ buffer: raster, offsetX: 0, offsetY: 0, layer: cloneLayer(activeLayer) });
        notify(`Copied "${activeLayer.name}" to clipboard`);
      }
      return;
    }

    const buf = getTargetBufferForProcessing();
    if (!buf) return;
    const { buffer, hasContent } = extractSelectionPixels(buf, activeDoc.selection, 0, 0);
    if (!hasContent) {
      notify('Selected area is empty', 'error');
      return;
    }
    setClipboardBuffer({ buffer, offsetX: 0, offsetY: 0 });
    notify('Copied selection to clipboard');
  }, [activeDoc, activeLayer, activeTool, getTargetBufferForProcessing, notify]);

  const insertPastedLayerAboveActive = useCallback(
    (pasted: Layer, historyLabel: string) => {
      updateDocument((d) => {
        const idx = d.activeLayerId ? d.layers.findIndex((l) => l.id === d.activeLayerId) : -1;
        const nextLayers = [...d.layers];
        if (idx >= 0) nextLayers.splice(idx + 1, 0, pasted);
        else nextLayers.push(pasted);
        return { ...d, layers: nextLayers, activeLayerId: pasted.id };
      }, historyLabel);
    },
    [updateDocument]
  );

  const handlePaste = useCallback(() => {
    const clip = clipboardRef.current ?? clipboardBuffer;
    if (!clip || !activeDoc) return;
    if (clip.path) {
      const pastedPath = {
        ...clip.path,
        id: `path_paste_${Date.now()}`,
        name: `${clip.path.name} copy`,
        points: clip.path.points.map((p) => ({ ...p })),
      };
      updateDocument((d) => ({ ...d, paths: [...d.paths, pastedPath], activePathId: pastedPath.id }), 'Paste Path');
      notify(`Pasted path "${pastedPath.name}"`);
      return;
    }
    if (clip.layer) {
      const cloned = cloneLayer(clip.layer);
      cloned.id = `layer_paste_${Date.now()}`;
      cloned.parentId = activeLayer?.parentId ?? null;
      insertPastedLayerAboveActive(cloned, 'Paste Layer');
      notify(`Pasted "${cloned.name}"`);
      return;
    }
    const pasted: Layer = {
      id: `layer_paste_${Date.now()}`,
      name: 'Pasted Layer',
      type: 'pixel',
      visible: true,
      locked: false,
      opacity: 100,
      fillOpacity: 100,
      blendMode: 'normal',
      parentId: activeLayer?.parentId ?? null,
      clippingMask: false,
      transform: { ...defaultTransform(), x: clip.offsetX, y: clip.offsetY },
      pixels: clonePixelBuffer(clip.buffer),
      styles: {},
    };
    insertPastedLayerAboveActive(pasted, 'Paste Layer');
  }, [activeDoc, activeLayer?.parentId, clipboardBuffer, insertPastedLayerAboveActive, notify, updateDocument]);

  const handleCut = useCallback(() => {
    if (!activeDoc || !activeLayer) return;
    if (activeLayer.locked) {
      notify('Layer is locked — unlock it first to cut', 'error');
      return;
    }

    const isPathTool = ['pen', 'freeform-pen', 'curvature-pen', 'path-select', 'direct-select'].includes(activeTool);
    const activePath =
      activeDoc.paths.find((p) => p.id === activeDoc.activePathId) ??
      activeDoc.paths[activeDoc.paths.length - 1];
    if (isPathTool && !activeDoc.selection && activePath && activePath.points.length > 0) {
      setClipboardBuffer({
        buffer: createPixelBuffer(1, 1),
        offsetX: 0,
        offsetY: 0,
        path: { ...activePath, points: activePath.points.map((p) => ({ ...p })) },
      });
      updateDocument((d) => {
        const nextPaths = d.paths.filter((p) => p.id !== activePath.id);
        return {
          ...d,
          paths: nextPaths,
          activePathId: d.activePathId === activePath.id ? (nextPaths[nextPaths.length - 1]?.id ?? null) : d.activePathId,
        };
      }, 'Cut Path');
      notify(`Cut path "${activePath.name}" to clipboard`);
      return;
    }

    if (activeLayer.editingMask && activeLayer.mask) {
      const { buffer: copiedMask, hasContent } = extractSelectionPixels(activeLayer.mask, activeDoc.selection, 0, 0);
      if (!hasContent) {
        notify('Selected mask area is empty', 'error');
        return;
      }
      setClipboardBuffer({ buffer: copiedMask, offsetX: 0, offsetY: 0, isMask: true });
      const clearedMask = fillSelectionPixels(activeLayer.mask, '#000000', 100, activeDoc.selection, 0, 0);
      updateLayer(activeLayer.id, (l) => ({ ...l, mask: clearedMask, maskEnabled: true }), 'Cut Mask Selection');
      notify('Cut mask selection to clipboard');
      return;
    }

    if (activeLayer.type === 'pixel' && activeLayer.pixels) {
      if (activeDoc.selection && hasComplexLayerTransform(activeLayer.transform)) {
        const raster = rasterizeLayerToBuffer(activeLayer, activeDoc.width, activeDoc.height, activeDoc.paths);
        const { copied, remaining, hasContent } = applySelectionCutOnBuffer(raster, activeDoc.selection, 0, 0);
        if (!hasContent) {
          notify('Could not cut — the selected area on the active layer is empty', 'error');
          return;
        }
        setClipboardBuffer({ buffer: copied, offsetX: 0, offsetY: 0 });
        updateLayer(activeLayer.id, (l) => ({ ...l, pixels: remaining, transform: defaultTransform() }), 'Cut Selection');
      } else {
        const { copied, remaining, hasContent } = applySelectionCutOnBuffer(
          activeLayer.pixels,
          activeDoc.selection,
          activeLayer.transform.x,
          activeLayer.transform.y
        );
        if (!hasContent) {
          notify(
            activeDoc.selection
              ? 'Could not cut — the selected area on the active layer is empty'
              : 'Active layer is empty — nothing to cut',
            'error'
          );
          return;
        }
        setClipboardBuffer({ buffer: copied, offsetX: activeLayer.transform.x, offsetY: activeLayer.transform.y });
        updateLayer(activeLayer.id, (l) => ({ ...l, pixels: remaining }), 'Cut Selection');
      }
      notify('Cut selection to clipboard');
      return;
    }

    if (activeLayer.type === 'shape' || activeLayer.type === 'text' || activeLayer.type === 'fill') {
      const raster = rasterizeLayerToBuffer(activeLayer, activeDoc.width, activeDoc.height, activeDoc.paths);
      if (activeDoc.selection) {
        const { copied, remaining, hasContent } = applySelectionCutOnBuffer(raster, activeDoc.selection, 0, 0);
        if (!hasContent) {
          notify('Could not cut — the selected area on the active layer is empty', 'error');
          return;
        }
        setClipboardBuffer({ buffer: copied, offsetX: 0, offsetY: 0 });
        updateLayer(
          activeLayer.id,
          (l) => ({ ...l, type: 'pixel', pixels: remaining, transform: defaultTransform() }),
          'Cut Selection'
        );
        notify('Cut selection from layer');
      } else {
        setClipboardBuffer({ buffer: raster, offsetX: 0, offsetY: 0, layer: cloneLayer(activeLayer) });
        const cutId = activeLayer.id;
        const cutName = activeLayer.name;
        updateDocument((d) => {
          if (d.layers.length <= 1) {
            const dims = computeWorkingRasterDimensions(d.width, d.height);
            const emptyLayer: Layer = {
              id: `layer_${Date.now()}`,
              name: 'Layer 1',
              type: 'pixel',
              visible: true,
              locked: false,
              opacity: 100,
              fillOpacity: 100,
              blendMode: 'normal',
              parentId: null,
              clippingMask: false,
              transform: defaultTransform(),
              pixels: createPixelBuffer(dims.width, dims.height),
              logicalWidth: dims.isProxy ? d.width : undefined,
              logicalHeight: dims.isProxy ? d.height : undefined,
              styles: {},
            };
            return { ...d, layers: [emptyLayer], activeLayerId: emptyLayer.id };
          }
          const idx = d.layers.findIndex((l) => l.id === cutId);
          const nextLayers = d.layers.filter((l) => l.id !== cutId);
          const fallback = nextLayers[Math.max(0, Math.min(idx - 1, nextLayers.length - 1))] ?? nextLayers[0];
          return { ...d, layers: nextLayers, activeLayerId: fallback?.id ?? null };
        }, `Cut ${cutName}`);
        notify(`Cut "${cutName}" to clipboard`);
      }
      return;
    }

    if (activeLayer.type === 'group') {
      notify('Select a layer inside the group to cut', 'error');
    }
  }, [activeDoc, activeLayer, activeTool, notify, updateDocument, updateLayer]);

  const handleCopyMerged = useCallback(() => {
    if (!activeDoc) return;
    const dims = computeWorkingRasterDimensions(activeDoc.width, activeDoc.height);
    const canvas = document.createElement('canvas');
    renderDocumentToCanvas(activeDoc, canvas, dims.isProxy ? { previewScale: dims.scale } : undefined);
    const img = canvas.getContext('2d')?.getImageData(0, 0, dims.width, dims.height);
    canvas.width = 0;
    canvas.height = 0;
    if (!img) return;
    const raw: PixelBuffer = { width: dims.width, height: dims.height, data: new Uint8ClampedArray(img.data) };
    const { buffer, hasContent } = extractSelectionPixels(raw, activeDoc.selection, 0, 0);
    if (!hasContent) {
      notify('Selected area is empty', 'error');
      return;
    }
    setClipboardBuffer({ buffer, offsetX: 0, offsetY: 0 });
    notify('Copied merged visible layers');
  }, [activeDoc, notify]);

  const handlePasteInPlace = useCallback(() => {
    const clip = clipboardRef.current ?? clipboardBuffer;
    if (!clip || !activeDoc) return;
    if (clip.path) {
      handlePaste();
      return;
    }
    if (clip.layer) {
      const cloned = cloneLayer(clip.layer);
      cloned.id = `layer_paste_${Date.now()}`;
      cloned.parentId = activeLayer?.parentId ?? null;
      insertPastedLayerAboveActive(cloned, 'Paste in Place');
      notify(`Pasted "${cloned.name}" in Place`);
      return;
    }
    const pasted: Layer = {
      id: `layer_paste_${Date.now()}`,
      name: 'Pasted Layer',
      type: 'pixel',
      visible: true,
      locked: false,
      opacity: 100,
      fillOpacity: 100,
      blendMode: 'normal',
      parentId: activeLayer?.parentId ?? null,
      clippingMask: false,
      transform: { ...defaultTransform(), x: clip.offsetX, y: clip.offsetY },
      pixels: clonePixelBuffer(clip.buffer),
      styles: {},
    };
    insertPastedLayerAboveActive(pasted, 'Paste in Place');
    notify('Pasted in Place');
  }, [activeDoc, activeLayer?.parentId, clipboardBuffer, handlePaste, insertPastedLayerAboveActive, notify]);

  const handleLayerViaCut = useCallback(() => {
    if (!activeDoc || !activeLayer) {
      notify('Select a layer first for Layer via Cut', 'error');
      return;
    }
    if (activeLayer.locked) {
      notify('Layer is locked — unlock it first', 'error');
      return;
    }
    const sel = activeDoc.selection;
    if (!sel) {
      notify('Make a selection first for Layer via Cut', 'error');
      return;
    }

    let sourceBuf: PixelBuffer;
    let offX = 0;
    let offY = 0;
    let transformForNew = defaultTransform();
    let convertFromNonPixel = false;

    if (activeLayer.type === 'pixel' && activeLayer.pixels && !hasComplexLayerTransform(activeLayer.transform)) {
      sourceBuf = activeLayer.pixels;
      offX = activeLayer.transform.x;
      offY = activeLayer.transform.y;
      transformForNew = { ...activeLayer.transform };
    } else if (
      activeLayer.type === 'pixel' ||
      activeLayer.type === 'shape' ||
      activeLayer.type === 'text' ||
      activeLayer.type === 'fill'
    ) {
      sourceBuf = rasterizeLayerToBuffer(activeLayer, activeDoc.width, activeDoc.height, activeDoc.paths);
      convertFromNonPixel = true;
    } else {
      notify('Select a pixel, shape, or text layer for Layer via Cut', 'error');
      return;
    }

    const { copied, remaining, hasContent } = applySelectionCutOnBuffer(sourceBuf, sel, offX, offY);
    if (!hasContent) {
      notify('Selected area on active layer is empty', 'error');
      return;
    }

    const newLayer: Layer = {
      id: `layer_cut_${Date.now()}`,
      name: `${activeLayer.name} (Cut)`,
      type: 'pixel',
      visible: true,
      locked: false,
      opacity: activeLayer.opacity,
      fillOpacity: activeLayer.fillOpacity,
      blendMode: activeLayer.blendMode,
      parentId: activeLayer.parentId,
      clippingMask: false,
      transform: transformForNew,
      pixels: copied,
      styles: {},
    };
    updateDocument((d) => {
      const layers = d.layers.map((l) =>
        l.id === activeLayer.id
          ? convertFromNonPixel
            ? { ...l, type: 'pixel' as const, pixels: remaining, transform: defaultTransform() }
            : { ...l, pixels: remaining }
          : l
      );
      const idx = layers.findIndex((l) => l.id === activeLayer.id);
      layers.splice(idx + 1, 0, newLayer);
      return { ...d, layers, activeLayerId: newLayer.id };
    }, 'Layer via Cut');
    notify('Created Layer via Cut');
  }, [activeDoc, activeLayer, notify, updateDocument]);

  const handleUngroupActive = useCallback(() => {
    if (!activeDoc || !activeLayer) return;
    if (activeLayer.type === 'group') {
      updateDocument((d) => {
        const nextLayers = d.layers
          .filter((l) => l.id !== activeLayer.id)
          .map((l) => (l.parentId === activeLayer.id ? { ...l, parentId: activeLayer.parentId } : l));
        return {
          ...d,
          layers: nextLayers,
          activeLayerId: nextLayers[nextLayers.length - 1]?.id ?? d.activeLayerId,
        };
      }, 'Ungroup Layers');
      notify(`Ungrouped "${activeLayer.name}"`);
    } else if (activeLayer.parentId) {
      updateLayer(activeLayer.id, (l) => ({ ...l, parentId: null }), 'Remove from Group');
      notify(`Removed "${activeLayer.name}" from group`);
    }
  }, [activeDoc, activeLayer, notify, updateDocument, updateLayer]);

  const handleAddLayer = useCallback(
    (type: 'pixel' | 'group' | 'adjustment' | 'fill', subType?: AdjustmentType | 'solid' | 'gradient' | 'pattern') => {
      if (!activeDoc) return;
      const id = `layer_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
      let newLayer: Layer;
      if (type === 'group') {
        const count =
          activeDoc.layers.reduce((max, l) => {
            const m = l.name.match(/^Group\s+(\d+)$/i);
            return m ? Math.max(max, Number(m[1])) : max;
          }, 0) + 1;
        newLayer = {
          id,
          name: `Group ${count}`,
          type: 'group',
          visible: true,
          locked: false,
          opacity: 100,
          fillOpacity: 100,
          blendMode: 'normal',
          parentId: null,
          clippingMask: false,
          transform: defaultTransform(),
          styles: {},
        };
      } else if (type === 'adjustment') {
        const adjType = (subType as AdjustmentType) || 'brightness-contrast';
        const baseLabel = ADJUSTMENT_LABELS[adjType] || adjType;
        const count = activeDoc.layers.filter((l) => l.type === 'adjustment' && l.adjustment?.type === adjType).length + 1;
        newLayer = {
          id,
          name: `${baseLabel} ${count}`,
          type: 'adjustment',
          visible: true,
          locked: false,
          opacity: 100,
          fillOpacity: 100,
          blendMode: 'normal',
          parentId: null,
          clippingMask: false,
          transform: defaultTransform(),
          mask: (() => {
            const dims = computeWorkingRasterDimensions(activeDoc.width, activeDoc.height);
            return createWhiteMask(dims.width, dims.height);
          })(),
          maskEnabled: true,
          adjustment: createDefaultAdjustmentParams(adjType),
          styles: {},
        };
        if (recordingAction) {
          recordedStepsRef.current.push({ id: `step_${Date.now()}`, command: 'adjustment', params: { type: adjType } });
        }
      } else if (type === 'fill') {
        const kind = (subType === 'gradient' || subType === 'pattern' ? subType : 'solid') as 'solid' | 'gradient' | 'pattern';
        const count = activeDoc.layers.filter((l) => l.type === 'fill' && l.fill?.kind === kind).length + 1;
        const fillLabel = kind === 'solid' ? 'Color Fill' : kind === 'gradient' ? 'Gradient Fill' : 'Pattern Fill';
        newLayer = {
          id,
          name: `${fillLabel} ${count}`,
          type: 'fill',
          visible: true,
          locked: false,
          opacity: 100,
          fillOpacity: 100,
          blendMode: 'normal',
          parentId: null,
          clippingMask: false,
          transform: defaultTransform(),
          mask: undefined,
          maskEnabled: true,
          fill:
            kind === 'gradient'
              ? { kind: 'gradient', color: foregroundColor, color2: backgroundColor, angle: 90 }
              : kind === 'pattern'
              ? { kind: 'pattern', color: foregroundColor, pattern: 'diagonal', scale: 100 }
              : { kind: 'solid', color: foregroundColor },
          styles: {},
        };
      } else {
        const nextLayerNum =
          activeDoc.layers.reduce((max, l) => {
            const m = l.name.match(/^Layer\s+(\d+)$/i);
            return m ? Math.max(max, Number(m[1])) : max;
          }, 0) + 1;
        const dims = computeWorkingRasterDimensions(activeDoc.width, activeDoc.height);
        newLayer = {
          id,
          name: `Layer ${nextLayerNum}`,
          type: 'pixel',
          visible: true,
          locked: false,
          opacity: 100,
          fillOpacity: 100,
          blendMode: 'normal',
          parentId: null,
          clippingMask: false,
          transform: defaultTransform(),
          pixels: createPixelBuffer(dims.width, dims.height),
          logicalWidth: dims.isProxy ? activeDoc.width : undefined,
          logicalHeight: dims.isProxy ? activeDoc.height : undefined,
          styles: {},
        };
      }

      updateDocument((d) => {
        const idx = d.activeLayerId ? d.layers.findIndex((l) => l.id === d.activeLayerId) : -1;
        const nextLayers = [...d.layers];
        if (idx >= 0) {
          nextLayers.splice(idx + 1, 0, newLayer);
        } else {
          nextLayers.push(newLayer);
        }
        return { ...d, layers: nextLayers, activeLayerId: newLayer.id };
      }, `New ${newLayer.name}`);

      if (type === 'adjustment' || type === 'fill') {
        setVisiblePanels((prev) => (prev.includes('properties') ? prev : [...prev, 'properties']));
        setFocusPropertiesToken((t) => t + 1);
      }
    },
    [activeDoc, backgroundColor, foregroundColor, recordingAction, updateDocument]
  );

  const handleAddLayerMask = useCallback(
    (layerId: string, invert = false) => {
      const doc = activeDocRef.current;
      if (!doc) return;
      const target = doc.layers.find((l) => l.id === layerId);
      if (!target) return;

      // Never silently overwrite an existing mask — focus it like real Adobe Photoshop
      if (target.mask) {
        updateLayer(target.id, (l) => ({ ...l, maskEnabled: true, editingMask: true }));
        setForegroundColor('#000000');
        setBackgroundColor('#FFFFFF');
        notify('Layer Mask active — paint Black to hide, White to reveal');
        return;
      }

      const sel = doc.selection;
      const maskDims = computeWorkingRasterDimensions(doc.width, doc.height);
      const newMask = createLayerMask(maskDims.width, maskDims.height, sel, invert);
      const label = sel
        ? invert
          ? 'Add Layer Mask (Hide Selection)'
          : 'Add Layer Mask (Reveal Selection)'
        : invert
          ? 'Add Layer Mask (Hide All)'
          : 'Add Layer Mask (Reveal All)';

      updateDocument(
        (d) => ({
          ...d,
          activeLayerId: layerId,
          selection: sel ? null : d.selection,
          layers: d.layers.map((l) =>
            l.id === layerId ? { ...l, mask: newMask, maskEnabled: true, editingMask: true } : l
          ),
        }),
        label
      );

      // Authentic Photoshop defaults when entering a Layer Mask:
      // Reveal mask -> FG Black (ready to hide), Hide mask -> FG White (ready to reveal)
      if (invert) {
        setForegroundColor('#FFFFFF');
        setBackgroundColor('#000000');
        notify('Black Layer Mask added — paint White to reveal');
      } else {
        setForegroundColor('#000000');
        setBackgroundColor('#FFFFFF');
        notify(
          sel
            ? 'Selection converted to Layer Mask — paint Black to hide, White to reveal'
            : 'Layer Mask added — paint Black to hide, White to reveal'
        );
      }
    },
    [notify, updateDocument, updateLayer]
  );

  const handleDuplicateLayer = useCallback(
    (id: string) => {
      if (!activeDoc) return;
      const src = activeDoc.layers.find((l) => l.id === id);
      if (!src) return;
      const copy = cloneLayer(src);
      copy.id = `layer_dup_${Date.now()}`;
      const baseRoot = src.name.replace(/\s+copy(\s+\d+)?$/i, '');
      const existingNames = new Set(activeDoc.layers.map((l) => l.name.toLowerCase()));
      let dupName = `${baseRoot} copy`;
      let dupIndex = 2;
      while (existingNames.has(dupName.toLowerCase())) {
        dupName = `${baseRoot} copy ${dupIndex++}`;
      }
      copy.name = dupName;
      updateDocument((d) => {
        const idx = d.layers.findIndex((l) => l.id === id);
        const next = [...d.layers];
        next.splice(idx + 1, 0, copy);
        return { ...d, layers: next, activeLayerId: copy.id };
      }, 'Duplicate Layer');
    },
    [activeDoc, updateDocument]
  );

  const handleDeleteLayer = useCallback(
    (id: string) => {
      canvasNudgeRef.current?.flush();
      if (!activeDoc) return;
      if (activeDoc.layers.length <= 1) {
        const only = activeDoc.layers[0];
        if (!only) return;
        const alreadyBlankFill = only.type === 'fill' && only.fillOpacity === 0;
        const alreadyBlankName = only.name === 'Layer 0' && only.type === 'pixel' && !only.pixels?.data.some((v, idx) => (idx & 3) === 3 && v > 0);
        if (alreadyBlankFill || alreadyBlankName) {
          notify('Layer is already empty.', 'info');
          return;
        }
        const isLargeVirtual =
          activeDoc.width * activeDoc.height > VIRTUAL_BG_PIXEL_THRESHOLD ||
          Math.max(activeDoc.width, activeDoc.height) > MAX_RASTER_BUFFER_PX;
        const clearedLayer: Layer = isLargeVirtual
          ? {
              id: `layer_empty_${Date.now()}`,
              name: 'Layer 0',
              type: 'fill',
              visible: true,
              locked: false,
              opacity: 100,
              fillOpacity: 0,
              blendMode: 'normal',
              parentId: null,
              clippingMask: false,
              transform: defaultTransform(),
              fill: { kind: 'solid', color: '#ffffff' },
              styles: {},
            }
          : {
              id: `layer_empty_${Date.now()}`,
              name: 'Layer 0',
              type: 'pixel',
              visible: true,
              locked: false,
              opacity: 100,
              fillOpacity: 100,
              blendMode: 'normal',
              parentId: null,
              clippingMask: false,
              transform: defaultTransform(),
              pixels: createPixelBuffer(activeDoc.width, activeDoc.height),
              styles: {},
            };
        updateDocument(
          (d) => ({
            ...d,
            layers: [clearedLayer],
            activeLayerId: clearedLayer.id,
          }),
          'Delete Layer'
        );
        return;
      }
      updateDocument((d) => {
        const next = d.layers.filter((l) => l.id !== id);
        return {
          ...d,
          layers: next,
          activeLayerId: d.activeLayerId === id ? next[next.length - 1]?.id ?? null : d.activeLayerId,
        };
      }, 'Delete Layer');
    },
    [activeDoc, notify, updateDocument]
  );

  const handleMoveLayerOrder = useCallback(
    (id: string, dir: 'up' | 'down') => {
      updateDocument((d) => {
        const idx = d.layers.findIndex((l) => l.id === id);
        if (idx === -1) return d;
        const targetIdx = dir === 'up' ? idx + 1 : idx - 1;
        if (targetIdx < 0 || targetIdx >= d.layers.length) return d;
        const next = [...d.layers];
        const [item] = next.splice(idx, 1);
        next.splice(targetIdx, 0, item);
        return { ...d, layers: next };
      }, 'Reorder Layers');
    },
    [updateDocument]
  );

  const handleReorderLayers = useCallback(
    (dragIds: string[], targetId: string, position: LayerDropPosition) => {
      updateDocument((d) => ({
        ...d,
        layers: reorderLayers(d.layers, dragIds, targetId, position),
      }), 'Reorder Layers');
    },
    [updateDocument]
  );

  const handleFlattenImage = useCallback(() => {
    if (!activeDoc) return;
    const dims = computeWorkingRasterDimensions(activeDoc.width, activeDoc.height);
    const canvas = document.createElement('canvas');
    renderDocumentToCanvas(activeDoc, canvas, dims.isProxy ? { previewScale: dims.scale } : undefined);
    const img = canvas.getContext('2d')!.getImageData(0, 0, dims.width, dims.height);
    canvas.width = 0;
    canvas.height = 0;
    const flatLayer: Layer = {
      id: `layer_flat_${Date.now()}`,
      name: 'Background (Flattened)',
      type: 'pixel',
      visible: true,
      locked: false,
      opacity: 100,
      fillOpacity: 100,
      blendMode: 'normal',
      parentId: null,
      clippingMask: false,
      transform: defaultTransform(),
      pixels: { width: dims.width, height: dims.height, data: img.data },
      logicalWidth: dims.isProxy ? activeDoc.width : undefined,
      logicalHeight: dims.isProxy ? activeDoc.height : undefined,
      styles: {},
    };
    updateDocument((d) => ({ ...d, layers: [flatLayer], activeLayerId: flatLayer.id }), 'Flatten Image');
  }, [activeDoc, updateDocument]);

  const handleMergeDown = useCallback(() => {
    if (!activeDoc || !activeLayer) return;
    const idx = activeDoc.layers.findIndex((l) => l.id === activeLayer.id);
    if (idx <= 0) return;
    const below = activeDoc.layers[idx - 1];
    const dims = computeWorkingRasterDimensions(activeDoc.width, activeDoc.height);
    let mergedBuf: PixelBuffer;
    if (dims.isProxy) {
      const c = document.createElement('canvas');
      renderDocumentToCanvas(
        { ...activeDoc, layers: [below, activeLayer] },
        c,
        { previewScale: dims.scale }
      );
      const img = c.getContext('2d')!.getImageData(0, 0, dims.width, dims.height);
      c.width = 0;
      c.height = 0;
      mergedBuf = { width: dims.width, height: dims.height, data: img.data };
    } else {
      mergedBuf = compositeLayersHeadless(activeDoc.width, activeDoc.height, [below, activeLayer]);
    }
    const mergedLayer: Layer = {
      ...cloneLayer(below),
      name: below.name,
      type: 'pixel',
      pixels: mergedBuf,
      logicalWidth: dims.isProxy ? activeDoc.width : undefined,
      logicalHeight: dims.isProxy ? activeDoc.height : undefined,
      transform: dims.isProxy ? defaultTransform() : cloneLayer(below).transform,
    };
    updateDocument((d) => {
      const next = [...d.layers];
      next.splice(idx - 1, 2, mergedLayer);
      return { ...d, layers: next, activeLayerId: mergedLayer.id };
    }, 'Merge Down');
  }, [activeDoc, activeLayer, updateDocument]);

  const handleApplyCrop = useCallback(() => {
    if (!activeDoc || !cropPending) return;
    const croppedResult = applyCropToDocumentState(activeDoc, cropPending, {
      targetWidth: toolOptions.cropWidth === '' ? null : Number(toolOptions.cropWidth),
      targetHeight: toolOptions.cropHeight === '' ? null : Number(toolOptions.cropHeight),
      targetResolution: toolOptions.cropResolution === '' ? null : Number(toolOptions.cropResolution),
      straightenAngle: toolOptions.straightenAngle,
      deleteCroppedPixels: toolOptions.deleteCroppedPixels,
      contentAwareCrop: toolOptions.contentAwareCrop,
    });
    updateDocument(() => croppedResult, cropPending.quad ? 'Perspective Crop' : 'Crop Canvas');
    setToolOptions((o) => ({ ...o, straightenAngle: 0, straightenMode: false }));
    setCropPending(
      activeTool === 'perspective-crop'
        ? {
            x: 0,
            y: 0,
            width: croppedResult.width,
            height: croppedResult.height,
            quad: [
              { x: 0, y: 0 },
              { x: croppedResult.width, y: 0 },
              { x: croppedResult.width, y: croppedResult.height },
              { x: 0, y: croppedResult.height },
            ],
          }
        : { x: 0, y: 0, width: croppedResult.width, height: croppedResult.height }
    );
  }, [
    activeDoc,
    activeTool,
    cropPending,
    toolOptions.contentAwareCrop,
    toolOptions.cropHeight,
    toolOptions.cropResolution,
    toolOptions.cropWidth,
    toolOptions.deleteCroppedPixels,
    toolOptions.straightenAngle,
    updateDocument,
  ]);

  const handleResizeDocument = useCallback(
    (newW: number, newH: number, resample: boolean, newDpi?: number, algorithm?: ResamplingAlgorithm) => {
      if (!activeDoc) return;
      const algo: ResamplingAlgorithm = algorithm ?? preferences.tools.interpolation ?? 'bicubic';
      updateDocument((d) => {
        const sx = newW / Math.max(1, d.width);
        const sy = newH / Math.max(1, d.height);
        const targetDims = computeWorkingRasterDimensions(newW, newH);
        const nextSelection = d.selection
          ? resample && !targetDims.isProxy && !(d.selection.logicalWidth || d.selection.logicalHeight)
            ? {
                width: newW,
                height: newH,
                data: resampleGrayMask(d.selection.data, d.selection.width, d.selection.height, newW, newH, algo === 'nearest' ? 'nearest' : 'bilinear'),
                bounds: null,
              }
            : d.selection.logicalWidth || d.selection.logicalHeight || targetDims.isProxy
              ? { ...d.selection, logicalWidth: newW, logicalHeight: newH }
              : d.selection
          : null;

        return {
          ...d,
          width: newW,
          height: newH,
          dpi: newDpi !== undefined ? clampDpi(newDpi, d.dpi) : d.dpi,
          selection: nextSelection,
          layers: d.layers.map((l) => {
            if (resample && !l.pixels) {
              return {
                ...l,
                transform: {
                  ...l.transform,
                  x: l.transform.x * sx,
                  y: l.transform.y * sy,
                  scaleX: l.transform.scaleX * sx,
                  scaleY: l.transform.scaleY * sy,
                },
              };
            }
            if (!l.pixels) return l;
            if (!resample && newW === d.width && newH === d.height) return l;

            // Virtual large-format safety: never allocate a >4096px backing buffer; keep proxy crisp!
            if (targetDims.isProxy) {
              const nextProxyW = Math.max(64, Math.min(2048, Math.round(targetDims.width)));
              const nextProxyH = Math.max(64, Math.min(2048, Math.round(targetDims.height)));
              const nextPixels =
                resample && (l.pixels.width !== nextProxyW || l.pixels.height !== nextProxyH)
                  ? resamplePixelBuffer(l.pixels, nextProxyW, nextProxyH, algo)
                  : l.pixels;
              return {
                ...l,
                pixels: nextPixels,
                logicalWidth: newW,
                logicalHeight: newH,
                transform: resample
                  ? {
                      ...l.transform,
                      x: l.transform.x * sx,
                      y: l.transform.y * sy,
                    }
                  : l.transform,
              };
            }

            if (resample) {
              const targetLayerW = Math.max(1, Math.round(l.pixels.width * sx));
              const targetLayerH = Math.max(1, Math.round(l.pixels.height * sy));
              const safeW = Math.min(4096, targetLayerW);
              const safeH = Math.min(4096, targetLayerH);
              const resampled = resamplePixelBuffer(l.pixels, safeW, safeH, algo);
              return {
                ...l,
                pixels: resampled,
                logicalWidth: safeW !== targetLayerW ? targetLayerW : undefined,
                logicalHeight: safeH !== targetLayerH ? targetLayerH : undefined,
                transform: {
                  ...l.transform,
                  x: l.transform.x * sx,
                  y: l.transform.y * sy,
                },
              };
            }

            // Canvas Size (no resampling): place existing pixels into new document canvas dimensions
            const c1 = document.createElement('canvas');
            c1.width = l.pixels.width;
            c1.height = l.pixels.height;
            c1.getContext('2d')!.putImageData(
              new ImageData(new Uint8ClampedArray(l.pixels.data), l.pixels.width, l.pixels.height),
              0,
              0
            );
            const c2 = document.createElement('canvas');
            c2.width = newW;
            c2.height = newH;
            const ctx2 = c2.getContext('2d')!;
            ctx2.drawImage(c1, 0, 0);
            const outData = ctx2.getImageData(0, 0, newW, newH).data;
            c1.width = 0;
            c1.height = 0;
            c2.width = 0;
            c2.height = 0;
            return { ...l, pixels: { width: newW, height: newH, data: outData }, logicalWidth: undefined, logicalHeight: undefined };
          }),
        };
      }, resample ? `Image Size (${algo})` : 'Canvas Size');
    },
    [activeDoc, preferences.tools.interpolation, updateDocument]
  );

  const handleRotateDocument = useCallback(
    (deg: 90 | 180 | 270 | 'flipH' | 'flipV') => {
      if (!activeDoc) return;
      const swap = deg === 90 || deg === 270;
      const nw = swap ? activeDoc.height : activeDoc.width;
      const nh = swap ? activeDoc.width : activeDoc.height;
      const isVirtualLarge = Math.max(nw, nh) > 4096 || nw * nh > 16_000_000;

      updateDocument((d) => ({
        ...d,
        width: nw,
        height: nh,
        layers: d.layers.map((l) => {
          if (!l.pixels || isVirtualLarge) {
            // Transform non-pixel or virtual-canvas layer coordinates cleanly in logical space
            const lw = l.logicalWidth ?? l.pixels?.width ?? l.shape?.width ?? d.width;
            const lh = l.logicalHeight ?? l.pixels?.height ?? l.shape?.height ?? d.height;
            const cx = l.transform.x + (lw * l.transform.scaleX) / 2;
            const cy = l.transform.y + (lh * l.transform.scaleY) / 2;
            if (deg === 'flipH') {
              return { ...l, transform: { ...l.transform, x: d.width - (l.transform.x + lw * l.transform.scaleX), flipH: !l.transform.flipH } };
            }
            if (deg === 'flipV') {
              return { ...l, transform: { ...l.transform, y: d.height - (l.transform.y + lh * l.transform.scaleY), flipV: !l.transform.flipV } };
            }
            if (deg === 180) {
              return {
                ...l,
                transform: {
                  ...l.transform,
                  x: d.width - cx - (lw * l.transform.scaleX) / 2,
                  y: d.height - cy - (lh * l.transform.scaleY) / 2,
                  rotation: (l.transform.rotation + 180) % 360,
                },
              };
            }
            if (deg === 90) {
              return {
                ...l,
                transform: {
                  ...l.transform,
                  x: d.height - cy - (lw * l.transform.scaleX) / 2,
                  y: cx - (lh * l.transform.scaleY) / 2,
                  rotation: (l.transform.rotation + 90) % 360,
                },
              };
            }
            if (deg === 270) {
              return {
                ...l,
                transform: {
                  ...l.transform,
                  x: cy - (lw * l.transform.scaleX) / 2,
                  y: d.width - cx - (lh * l.transform.scaleY) / 2,
                  rotation: (l.transform.rotation + 270) % 360,
                },
              };
            }
            return l;
          }
          const c1 = document.createElement('canvas');
          c1.width = l.pixels.width;
          c1.height = l.pixels.height;
          c1.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(l.pixels.data), l.pixels.width, l.pixels.height), 0, 0);
          const c2 = document.createElement('canvas');
          c2.width = nw;
          c2.height = nh;
          const ctx2 = c2.getContext('2d')!;
          ctx2.translate(nw / 2, nh / 2);
          if (deg === 'flipH') ctx2.scale(-1, 1);
          else if (deg === 'flipV') ctx2.scale(1, -1);
          else ctx2.rotate((deg * Math.PI) / 180);
          ctx2.drawImage(c1, -l.pixels.width / 2, -l.pixels.height / 2);
          return { ...l, pixels: { width: nw, height: nh, data: ctx2.getImageData(0, 0, nw, nh).data } };
        }),
      }), `Image ${deg}`);
    },
    [activeDoc, updateDocument]
  );

  const handlePlayAction = useCallback(
    (action: RecordedAction) => {
      const buf = getTargetBufferForProcessing();
      if (!buf) return;
      let curr = buf;
      for (const step of action.steps) {
        if (step.command === 'adjustment') {
          curr = applyAdjustmentToBuffer(curr, step.params as unknown as AdjustmentParams, activeDoc?.selection);
        } else if (step.command === 'filter') {
          curr = applyFilterToBuffer(curr, step.params as unknown as FilterParams, activeDoc?.selection);
        }
      }
      applyProcessedBufferToActive(curr, `Action: ${action.name}`);
      notify(`Executed action "${action.name}"`);
    },
    [activeDoc?.selection, applyProcessedBufferToActive, getTargetBufferForProcessing, notify]
  );

  // Complete Adobe Photoshop Keyboard Shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!licenseValid || showAdminModal || showAdminAuthGate) return;
      const ctrl = e.ctrlKey || e.metaKey;
      const alt = e.altKey;
      const shift = e.shiftKey;
      const code = e.code;
      const key = resolveShortcutLetter(e.key, code);

      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      const inputType = tag === 'INPUT' ? ((target as HTMLInputElement).type || 'text').toLowerCase() : '';
      const isTextInput =
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        Boolean(target?.isContentEditable) ||
        (tag === 'INPUT' && ['text', 'number', 'search', 'password', 'email', 'url', 'tel'].includes(inputType));
      const isEditingInput = isTextInput;
      // Allow Ctrl+T / Alt+T while editing canvas text to commit text and enter Free Transform immediately
      if (isEditingInput) {
        if (isEditingText && !showHome && !shift && code === 'KeyT' && ((ctrl && !alt) || (alt && !ctrl))) {
          e.preventDefault();
          handleTriggerFreeTransform();
        }
        return;
      }

      // Always-available File / Help shortcuts (even on Home screen)
      if (ctrl && !alt && !shift && key === 'n') {
        e.preventDefault();
        setActiveModal({ type: 'new', tab: 'custom' });
        return;
      }
      if (ctrl && !alt && !shift && key === 'o') {
        e.preventDefault();
        void handleTriggerOpenFile();
        return;
      }
      if ((ctrl && alt && shift && key === 'k') || e.key === 'F1') {
        e.preventDefault();
        setActiveModal((m) => (m?.type === 'shortcuts' ? null : { type: 'shortcuts' }));
        return;
      }
      if (ctrl && !alt && !shift && key === 'k') {
        e.preventDefault();
        setActiveModal({ type: 'preferences' });
        return;
      }

      if (showHome) return;

      // Modal Enter / Escape quick handling
      if (e.key === 'Escape') {
        if (freeTransformActive) {
          e.preventDefault();
          setFreeTransformActive(false);
          return;
        }
        if (cropPending) {
          e.preventDefault();
          setCropPending(null);
          return;
        }
        if (activeModal?.type === 'shortcuts') {
          e.preventDefault();
          setActiveModal(null);
          return;
        }
      }
      if (e.key === 'Enter' && !ctrl && !alt) {
        if (cropPending) {
          e.preventDefault();
          handleApplyCrop();
          return;
        }
        if (freeTransformActive) {
          e.preventDefault();
          setFreeTransformActive(false);
          notify('Applied Transform');
          return;
        }
      }

      // Function keys (Panels & Fill/Feather)
      if (e.key === 'F5' && shift && !ctrl && !alt) {
        e.preventDefault();
        setActiveModal({ type: 'fill' });
        return;
      }
      if (e.key === 'F6' && shift && !ctrl && !alt && activeDoc?.selection) {
        e.preventDefault();
        updateDocument((d) => (d.selection ? { ...d, selection: featherSelection(d.selection, 5) } : d), 'Feather Selection');
        notify('Feathered selection (5px)');
        return;
      }
      const togglePanelById = (id: PanelId) => {
        setVisiblePanels((prev) => (prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id]));
      };
      if (e.key === 'F5' && !shift && !ctrl && !alt) {
        e.preventDefault();
        togglePanelById('brushes');
        return;
      }
      if (e.key === 'F6' && !shift && !ctrl && !alt) {
        e.preventDefault();
        togglePanelById('color');
        return;
      }
      if (e.key === 'F7' && !shift && !ctrl && !alt) {
        e.preventDefault();
        togglePanelById('layers');
        return;
      }
      if (e.key === 'F8' && !shift && !ctrl && !alt) {
        e.preventDefault();
        togglePanelById('info');
        return;
      }
      if (e.key === 'F9' && !shift && !ctrl && !alt) {
        e.preventDefault();
        togglePanelById('history');
        return;
      }
      if (e.key === 'F10' && !shift && !ctrl && !alt) {
        e.preventDefault();
        togglePanelById('properties');
        return;
      }
      if (e.key === 'F12' && !shift && !ctrl && !alt && activeDoc && activeDoc.history.length > 0) {
        e.preventDefault();
        const firstSnap = activeDoc.history[0];
        if (firstSnap) {
          setDocuments((list) =>
            list.map((d) =>
              d.id === activeDoc.id
                ? {
                    ...d,
                    layers: firstSnap.layers,
                    activeLayerId: firstSnap.activeLayerId,
                    selection: null,
                    historyIndex: 0,
                  }
                : d
            )
          );
          notify('Reverted to initial state');
        }
        return;
      }
      if (e.key === 'F7' && shift && !ctrl && !alt && activeDoc?.selection) {
        e.preventDefault();
        updateDocument((d) => (d.selection ? { ...d, selection: invertSelection(d.selection) } : d), 'Inverse Selection');
        notify('Inverted selection');
        return;
      }

      // Tab / Shift+Tab: Hide/Show Panels (classic Photoshop)
      if (e.key === 'Tab' && !ctrl && !alt) {
        e.preventDefault();
        if (visiblePanels.length > 0) {
          savedPanelsBeforeTabRef.current = [...visiblePanels];
          setVisiblePanels([]);
          notify('Panels hidden — press Tab to restore');
        } else {
          setVisiblePanels(savedPanelsBeforeTabRef.current ?? ['navigator', 'color', 'properties', 'layers', 'history', 'brushes']);
          savedPanelsBeforeTabRef.current = null;
        }
        return;
      }

      // -------- CTRL / CMD SHORTCUTS --------
      if (ctrl) {
        // File
        if (alt && shift && key === 's') {
          e.preventDefault();
          setActiveModal({ type: 'export' });
          return;
        }
        if (alt && !shift && key === 's') {
          e.preventDefault();
          setActiveModal({ type: 'save-as', asCopy: true });
          return;
        }
        if (shift && !alt && key === 's') {
          e.preventDefault();
          setActiveModal({ type: 'save-as', asCopy: false });
          return;
        }
        if (!alt && !shift && key === 's') {
          e.preventDefault();
          handleSaveNative();
          return;
        }
        if (!alt && !shift && key === 'w' && activeDoc) {
          e.preventDefault();
          setDocuments((list) => {
            if (list.length <= 1) {
              setShowHome(true);
              return list;
            }
            const cur = list.find((d) => d.id === activeDoc.id);
            if (cur) setDeletedDocuments((prev) => [cur, ...prev.filter((x) => x.id !== cur.id)].slice(0, 12));
            const remaining = list.filter((d) => d.id !== activeDoc.id);
            setActiveDocId(remaining[0].id);
            return remaining;
          });
          return;
        }
        if (!alt && !shift && key === 'p') {
          e.preventDefault();
          setActiveModal({ type: 'export' });
          notify('Opened Export / Print dialog');
          return;
        }
        if (!alt && e.key === 'Tab') {
          e.preventDefault();
          setDocuments((list) => {
            if (list.length > 1 && activeDoc) {
              const idx = list.findIndex((d) => d.id === activeDoc.id);
              const nextIdx = (idx + (shift ? -1 : 1) + list.length) % list.length;
              setActiveDocId(list[nextIdx].id);
            }
            return list;
          });
          return;
        }

        // Edit / History
        if (shift && !alt && key === 'z') {
          e.preventDefault();
          handleRedo();
          return;
        }
        if (!shift && key === 'z') {
          // Covers both Ctrl+Z (Undo) and Ctrl+Alt+Z (Step Backward)
          e.preventDefault();
          handleUndo();
          return;
        }
        if (shift && !alt && key === 'c') {
          e.preventDefault();
          handleCopyMerged();
          return;
        }
        if (!alt && !shift && key === 'c') {
          e.preventDefault();
          handleCopy();
          return;
        }
        if (shift && !alt && key === 'v') {
          e.preventDefault();
          handlePasteInPlace();
          return;
        }
        if (!alt && !shift && key === 'v') {
          e.preventDefault();
          handlePaste();
          return;
        }
        if (!alt && !shift && key === 'x') {
          e.preventDefault();
          handleCut();
          return;
        }
        if (!alt && !shift && (key === 't' || code === 'KeyT')) {
          e.preventDefault();
          handleTriggerFreeTransform();
          return;
        }
        if (!alt && !shift && (e.key === 'Backspace' || e.key === 'Delete') && activeDoc && activeLayer) {
          e.preventDefault();
          const buf = getTargetBufferForProcessing();
          if (buf) {
            applyProcessedBufferToActive(
              fillSelectionPixels(buf, backgroundColor, 100, activeDoc.selection, activeLayer.transform.x, activeLayer.transform.y),
              'Fill Background'
            );
          }
          return;
        }

        // Image & Canvas Size
        if (alt && !shift && key === 'i') {
          e.preventDefault();
          setActiveModal({ type: 'image-size' });
          return;
        }
        if (alt && !shift && key === 'c') {
          e.preventDefault();
          setActiveModal({ type: 'canvas-size' });
          return;
        }

        // Image Adjustments & Auto Tone/Contrast/Color
        if (!alt && !shift && key === 'i' && activeLayer) {
          e.preventDefault();
          const buf = getTargetBufferForProcessing();
          if (buf) {
            applyProcessedBufferToActive(
              applyAdjustmentToBuffer(buf, createDefaultAdjustmentParams('invert'), activeDoc?.selection),
              'Invert'
            );
          }
          return;
        }
        if (!alt && !shift && key === 'l') {
          e.preventDefault();
          handleAddLayer('adjustment', 'levels');
          return;
        }
        if (!alt && !shift && key === 'm') {
          e.preventDefault();
          handleAddLayer('adjustment', 'curves');
          return;
        }
        if (!alt && !shift && key === 'u') {
          e.preventDefault();
          handleAddLayer('adjustment', 'hue-saturation');
          return;
        }
        if (!alt && !shift && key === 'b') {
          e.preventDefault();
          handleAddLayer('adjustment', 'color-balance');
          return;
        }
        if (alt && shift && key === 'b') {
          e.preventDefault();
          handleAddLayer('adjustment', 'black-white');
          return;
        }
        if (shift && !alt && key === 'u') {
          e.preventDefault();
          const buf = getTargetBufferForProcessing();
          if (buf) {
            const p = createDefaultAdjustmentParams('hue-saturation');
            applyProcessedBufferToActive(
              applyAdjustmentToBuffer(buf, { ...p, saturation: -100 }, activeDoc?.selection),
              'Desaturate'
            );
          }
          return;
        }
        if (shift && !alt && key === 'l') {
          e.preventDefault();
          const buf = getTargetBufferForProcessing();
          if (buf) applyProcessedBufferToActive(applyAutoTone(buf), 'Auto Tone');
          return;
        }
        if (alt && shift && key === 'l') {
          e.preventDefault();
          const buf = getTargetBufferForProcessing();
          if (buf) applyProcessedBufferToActive(applyAutoContrast(buf), 'Auto Contrast');
          return;
        }
        if (shift && !alt && key === 'b') {
          e.preventDefault();
          const buf = getTargetBufferForProcessing();
          if (buf) applyProcessedBufferToActive(applyAutoColor(buf), 'Auto Color');
          return;
        }

        // Layers
        if (shift && !alt && key === 'n') {
          e.preventDefault();
          handleAddLayer('pixel');
          return;
        }
        if (shift && !alt && key === 'j' && activeLayer) {
          e.preventDefault();
          handleLayerViaCut();
          return;
        }
        if (!alt && !shift && key === 'j' && activeLayer) {
          e.preventDefault();
          handleDuplicateLayer(activeLayer.id);
          return;
        }
        if (shift && !alt && key === 'g' && activeLayer) {
          e.preventDefault();
          handleUngroupActive();
          return;
        }
        if (!alt && !shift && key === 'g') {
          e.preventDefault();
          handleAddLayer('group');
          return;
        }
        if (alt && !shift && key === 'g' && activeLayer) {
          e.preventDefault();
          updateLayer(activeLayer.id, (l) => ({ ...l, clippingMask: !l.clippingMask }), 'Toggle Clipping Mask');
          return;
        }
        if (shift && !alt && (e.key === '/' || code === 'Slash') && activeLayer) {
          e.preventDefault();
          updateLayer(activeLayer.id, (l) => ({ ...l, lockedPixels: !l.lockedPixels }), 'Toggle Lock Transparent Pixels');
          notify(activeLayer.lockedPixels ? 'Unlocked transparent pixels' : 'Locked transparent pixels');
          return;
        }
        if (!alt && !shift && (e.key === '/' || code === 'Slash') && activeLayer) {
          e.preventDefault();
          updateLayer(activeLayer.id, (l) => ({ ...l, locked: !l.locked }), 'Toggle Lock Layer');
          notify(activeLayer.locked ? `Unlocked "${activeLayer.name}"` : `Locked "${activeLayer.name}"`);
          return;
        }
        if (alt && shift && key === 'e' && activeDoc) {
          e.preventDefault();
          const canvas = document.createElement('canvas');
          renderDocumentToCanvas(activeDoc, canvas);
          const img = canvas.getContext('2d')!.getImageData(0, 0, activeDoc.width, activeDoc.height);
          const stamped: Layer = {
            id: `layer_stamp_${Date.now()}`,
            name: 'Stamped Visible',
            type: 'pixel',
            visible: true,
            locked: false,
            opacity: 100,
            fillOpacity: 100,
            blendMode: 'normal',
            parentId: null,
            clippingMask: false,
            transform: defaultTransform(),
            pixels: { width: activeDoc.width, height: activeDoc.height, data: img.data },
            styles: {},
          };
          updateDocument((d) => ({ ...d, layers: [...d.layers, stamped], activeLayerId: stamped.id }), 'Stamp Visible');
          return;
        }
        if (shift && !alt && key === 'e') {
          e.preventDefault();
          handleFlattenImage();
          return;
        }
        if (!alt && !shift && key === 'e') {
          e.preventDefault();
          handleMergeDown();
          return;
        }
        if (shift && !alt && code === 'BracketRight' && activeDoc && activeLayer) {
          e.preventDefault();
          updateDocument((d) => {
            const idx = d.layers.findIndex((l) => l.id === activeLayer.id);
            if (idx === -1 || idx === d.layers.length - 1) return d;
            const next = [...d.layers];
            const [item] = next.splice(idx, 1);
            next.push(item);
            return { ...d, layers: next };
          }, 'Bring to Front');
          return;
        }
        if (shift && !alt && code === 'BracketLeft' && activeDoc && activeLayer) {
          e.preventDefault();
          updateDocument((d) => {
            const idx = d.layers.findIndex((l) => l.id === activeLayer.id);
            if (idx <= 0) return d;
            const next = [...d.layers];
            const [item] = next.splice(idx, 1);
            next.unshift(item);
            return { ...d, layers: next };
          }, 'Send to Back');
          return;
        }
        if (!alt && !shift && code === 'BracketRight' && activeLayer) {
          e.preventDefault();
          handleMoveLayerOrder(activeLayer.id, 'up');
          return;
        }
        if (!alt && !shift && code === 'BracketLeft' && activeLayer) {
          e.preventDefault();
          handleMoveLayerOrder(activeLayer.id, 'down');
          return;
        }

        // Selection (Adobe Photoshop Ctrl+A Select All / Ctrl+D Deselect)
        if (!alt && !shift && (key === 'a' || code === 'KeyA') && activeDoc) {
          e.preventDefault();
          canvasNudgeRef.current?.flush();
          updateDocument((d) => ({ ...d, selection: createSelectAll(d.width, d.height) }));
          notify('Selected All — Ctrl+D to deselect');
          return;
        }
        if (!alt && !shift && (key === 'd' || code === 'KeyD')) {
          e.preventDefault();
          const hadSelection = Boolean(activeDocRef.current?.selection);
          updateDocument((d) => ({
            ...d,
            lastSelection: d.selection ?? d.lastSelection,
            selection: null,
          }));
          if (hadSelection) notify('Deselected');
          return;
        }
        if (shift && !alt && key === 'd' && activeDoc?.lastSelection) {
          e.preventDefault();
          updateDocument((d) => ({ ...d, selection: d.lastSelection }), 'Reselect');
          return;
        }
        if (shift && !alt && key === 'i' && activeDoc?.selection) {
          e.preventDefault();
          updateDocument((d) => (d.selection ? { ...d, selection: invertSelection(d.selection) } : d), 'Inverse Selection');
          return;
        }

        // Filters
        if (shift && !alt && key === 'a') {
          e.preventDefault();
          setActiveModal({ type: 'camera-raw' });
          return;
        }
        if (shift && !alt && key === 'x') {
          e.preventDefault();
          setActiveModal({ type: 'liquify' });
          return;
        }

        // View & Navigation
        if (!alt && (e.key === '=' || e.key === '+' || code === 'Equal' || code === 'NumpadAdd')) {
          e.preventDefault();
          updateDocument((d) => ({ ...d, zoom: Math.min(MAX_ZOOM, d.zoom * 1.25) }));
          return;
        }
        if (!alt && (e.key === '-' || code === 'Minus' || code === 'NumpadSubtract')) {
          e.preventDefault();
          updateDocument((d) => ({ ...d, zoom: Math.max(computeDynamicMinZoom(d.width, d.height), d.zoom * 0.8) }));
          return;
        }
        if (!alt && !shift && (e.key === '0' || code === 'Digit0' || code === 'Numpad0')) {
          e.preventDefault();
          updateDocument((d) => ({ ...d, zoom: computeFitZoom(d.width, d.height), panX: 0, panY: 0, rotation: 0 }));
          return;
        }
        if (alt && !shift && (e.key === '0' || code === 'Digit0' || code === 'Numpad0')) {
          e.preventDefault();
          updateDocument((d) => ({ ...d, zoom: 1, panX: 0, panY: 0, rotation: 0 }));
          return;
        }
        if (!alt && !shift && (e.key === '1' || code === 'Digit1' || code === 'Numpad1')) {
          e.preventDefault();
          updateDocument((d) => ({ ...d, zoom: 1, panX: 0, panY: 0, rotation: 0 }));
          return;
        }
        if (!alt && !shift && key === 'r') {
          e.preventDefault();
          setPreferences((p) => {
            const next = { ...p, guidesAndGrids: { ...p.guidesAndGrids, showRulers: !p.guidesAndGrids.showRulers } };
            savePreferences(next);
            return next;
          });
          return;
        }
        if (shift && !alt && (e.key === ';' || e.key === ':' || code === 'Semicolon')) {
          e.preventDefault();
          setPreferences((p) => {
            const next = { ...p, guidesAndGrids: { ...p.guidesAndGrids, snapEnabled: !p.guidesAndGrids.snapEnabled } };
            savePreferences(next);
            notify(next.guidesAndGrids.snapEnabled ? 'Snap enabled' : 'Snap disabled');
            return next;
          });
          return;
        }
        if (!alt && !shift && (e.key === ';' || code === 'Semicolon')) {
          e.preventDefault();
          setPreferences((p) => {
            const next = { ...p, guidesAndGrids: { ...p.guidesAndGrids, showGuides: !p.guidesAndGrids.showGuides } };
            savePreferences(next);
            return next;
          });
          return;
        }
        if (!alt && !shift && (e.key === "'" || code === 'Quote')) {
          e.preventDefault();
          setPreferences((p) => {
            const next = { ...p, guidesAndGrids: { ...p.guidesAndGrids, showGrid: !p.guidesAndGrids.showGrid } };
            savePreferences(next);
            return next;
          });
          return;
        }
        if (!alt && !shift && key === 'h') {
          e.preventDefault();
          setPreferences((p) => {
            const showingAny = p.guidesAndGrids.showGuides || p.guidesAndGrids.showGrid;
            const next = {
              ...p,
              guidesAndGrids: { ...p.guidesAndGrids, showGuides: !showingAny, showGrid: !showingAny },
            };
            savePreferences(next);
            notify(showingAny ? 'Extras hidden' : 'Extras shown');
            return next;
          });
          return;
        }
        if (!alt && !shift && key === 'y') {
          e.preventDefault();
          updateDocument((d) => ({ ...d, softProofing: !d.softProofing }));
          notify('Toggled CMYK Soft Proofing');
          return;
        }
        return;
      }

      // Browser-safe Alt+T alias for Free Transform (in case browser intercepts Ctrl+T to open a new tab)
      if (alt && !ctrl && !shift && (key === 't' || code === 'KeyT')) {
        e.preventDefault();
        handleTriggerFreeTransform();
        return;
      }

      // -------- ALT SHORTCUTS (no Ctrl) --------
      if (alt) {
        if (!shift && (e.key === 'Backspace' || e.key === 'Delete') && activeDoc && activeLayer) {
          e.preventDefault();
          const buf = getTargetBufferForProcessing();
          if (buf) {
            applyProcessedBufferToActive(
              fillSelectionPixels(buf, foregroundColor, 100, activeDoc.selection, activeLayer.transform.x, activeLayer.transform.y),
              'Fill Foreground'
            );
          }
          return;
        }
        // Alt+] / Alt+[ select layer above / below
        if (!shift && code === 'BracketRight' && activeDoc && activeLayer) {
          e.preventDefault();
          const idx = activeDoc.layers.findIndex((l) => l.id === activeLayer.id);
          if (idx >= 0 && idx < activeDoc.layers.length - 1) {
            updateDocument((d) => ({ ...d, activeLayerId: d.layers[idx + 1].id }));
          }
          return;
        }
        if (!shift && code === 'BracketLeft' && activeDoc && activeLayer) {
          e.preventDefault();
          const idx = activeDoc.layers.findIndex((l) => l.id === activeLayer.id);
          if (idx > 0) {
            updateDocument((d) => ({ ...d, activeLayerId: d.layers[idx - 1].id }));
          }
          return;
        }
        // Shift+Alt+= / Shift+Alt+- cycle blend mode
        if (shift && (code === 'Equal' || e.key === '+') && activeLayer) {
          e.preventDefault();
          const nextMode = stepBlendMode(activeLayer.blendMode, 1);
          updateLayer(activeLayer.id, (l) => ({ ...l, blendMode: nextMode }), 'Blend Mode');
          notify(`Blend Mode: ${nextMode}`);
          return;
        }
        if (shift && (code === 'Minus' || e.key === '-') && activeLayer) {
          e.preventDefault();
          const nextMode = stepBlendMode(activeLayer.blendMode, -1);
          updateLayer(activeLayer.id, (l) => ({ ...l, blendMode: nextMode }), 'Blend Mode');
          notify(`Blend Mode: ${nextMode}`);
          return;
        }
        // Shift+Alt+<letter> direct Photoshop Blend Mode shortcuts
        if (shift && activeLayer && PHOTOSHOP_BLEND_MODE_SHORTCUTS[key]) {
          e.preventDefault();
          const mode = PHOTOSHOP_BLEND_MODE_SHORTCUTS[key];
          updateLayer(activeLayer.id, (l) => ({ ...l, blendMode: mode }), 'Blend Mode');
          notify(`Blend Mode: ${mode}`);
          return;
        }
        return;
      }

      // -------- PLAIN / SHIFT SHORTCUTS --------
      // Brush Hardness (Shift+[ / Shift+]) & Brush Size ([ / ])
      if (code === 'BracketLeft' || e.key === '[' || e.key === '{') {
        if (shift) {
          setBrush((b) => ({ ...b, hardness: Math.max(0, b.hardness - 25) }));
        } else {
          setBrush((b) => ({
            ...b,
            size: Math.max(1, b.size - (b.size > 1000 ? 100 : b.size > 300 ? 35 : b.size > 100 ? 15 : b.size > 30 ? 8 : 2)),
          }));
        }
        return;
      }
      if (code === 'BracketRight' || e.key === ']' || e.key === '}') {
        if (shift) {
          setBrush((b) => ({ ...b, hardness: Math.min(100, b.hardness + 25) }));
        } else {
          setBrush((b) => ({
            ...b,
            size: Math.min(5000, b.size + (b.size >= 1000 ? 100 : b.size >= 300 ? 35 : b.size >= 100 ? 15 : b.size >= 30 ? 8 : 2)),
          }));
        }
        return;
      }

      // Digit keys 1-9, 0 -> Opacity (10%-100%) or Shift+1-0 -> Flow / Fill Opacity
      if (code.startsWith('Digit') && code.length === 6) {
        const digit = Number(code[5]);
        const pct = digit === 0 ? 100 : digit * 10;
        if (PAINTING_OPACITY_TOOLS.has(activeTool)) {
          if (shift) {
            setBrush((b) => ({ ...b, flow: pct }));
            notify(`Brush Flow: ${pct}%`);
          } else {
            setBrush((b) => ({ ...b, opacity: pct }));
            notify(`Brush Opacity: ${pct}%`);
          }
          return;
        }
        if (activeLayer) {
          if (shift) {
            updateLayer(activeLayer.id, (l) => ({ ...l, fillOpacity: pct }), 'Fill Opacity');
            notify(`Fill Opacity: ${pct}%`);
          } else {
            updateLayer(activeLayer.id, (l) => ({ ...l, opacity: pct }), 'Layer Opacity');
            notify(`Layer Opacity: ${pct}%`);
          }
          return;
        }
      }

      // Arrow keys nudge active layer 1px (Shift+Arrow = 10px) via zero-lag GPU blit
      const nudgeDelta = computeNudgeDelta(e.key, shift);
      if (nudgeDelta && activeLayer && !activeLayer.locked && !activeLayer.lockedPosition) {
        e.preventDefault();
        const handled = canvasNudgeRef.current?.nudge(nudgeDelta.dx, nudgeDelta.dy);
        if (!handled) {
          updateLayer(activeLayer.id, (l) => ({
            ...l,
            transform: { ...l.transform, x: l.transform.x + nudgeDelta.dx, y: l.transform.y + nudgeDelta.dy },
          }));
        }
        return;
      }

      // Color swap & reset
      if (key === 'x' && !shift) {
        setForegroundColor(backgroundColor);
        setBackgroundColor(foregroundColor);
        return;
      }
      if (key === 'd' && !shift) {
        setForegroundColor('#000000');
        setBackgroundColor('#FFFFFF');
        return;
      }

      // Fullscreen toggle (Photoshop F or Windows F11)
      if ((key === 'f' && !shift) || e.key === 'F11') {
        e.preventDefault();
        void toggleNativeFullscreen();
        return;
      }

      // Shift+Backspace opens Fill dialog (authentic Photoshop)
      if (shift && !ctrl && !alt && (e.key === 'Backspace' || e.key === 'Delete')) {
        e.preventDefault();
        setActiveModal({ type: 'fill' });
        return;
      }

      // Backslash toggles active layer mask visibility (authentic Photoshop)
      if (!ctrl && !alt && !shift && (e.key === '\\' || code === 'Backslash') && activeLayer?.mask) {
        e.preventDefault();
        updateLayer(activeLayer.id, (l) => ({ ...l, maskEnabled: l.maskEnabled === false }), 'Toggle Layer Mask');
        notify(activeLayer.maskEnabled === false ? 'Layer mask enabled' : 'Layer mask disabled');
        return;
      }

      // Delete / Backspace: clear selected pixels if a selection exists on a pixel/shape/text/fill layer (or mask);
      // otherwise delete the active layer (matching Adobe Photoshop).
      if ((e.key === 'Delete' || e.key === 'Backspace') && !ctrl && !alt && activeDoc && activeLayer) {
        if (activeDoc.selection && activeLayer.editingMask && activeLayer.mask) {
          e.preventDefault();
          if (activeLayer.locked) {
            notify('Layer is locked — unlock it first', 'error');
            return;
          }
          const filledMask = fillSelectionPixels(activeLayer.mask, '#000000', 100, activeDoc.selection, 0, 0);
          updateLayer(activeLayer.id, (l) => ({ ...l, mask: filledMask, maskEnabled: true }), 'Clear Selection on Mask');
          return;
        }
        if (activeDoc.selection && (activeLayer.pixels || activeLayer.type === 'shape' || activeLayer.type === 'text' || activeLayer.type === 'fill')) {
          e.preventDefault();
          if (activeLayer.locked) {
            notify('Layer is locked — unlock it first', 'error');
            return;
          }
          if (activeLayer.pixels && !hasComplexLayerTransform(activeLayer.transform)) {
            const cleared = clearSelectionPixels(
              activeLayer.pixels,
              activeDoc.selection,
              activeLayer.transform.x,
              activeLayer.transform.y
            );
            updateLayer(activeLayer.id, (l) => ({ ...l, pixels: cleared }), 'Clear Selection');
          } else {
            const selBounds = activeDoc.selection.bounds;
            const coversWholeCanvas =
              Boolean(selBounds) &&
              selBounds!.x <= 1 &&
              selBounds!.y <= 1 &&
              selBounds!.width >= activeDoc.width - 2 &&
              selBounds!.height >= activeDoc.height - 2;
            if (activeLayer.type === 'fill' && coversWholeCanvas) {
              updateLayer(activeLayer.id, (l) => ({ ...l, fillOpacity: 0 }), 'Clear Selection');
            } else {
              const workDims = computeWorkingRasterDimensions(activeDoc.width, activeDoc.height);
              const raster = rasterizeLayerToBuffer(activeLayer, workDims.width, workDims.height, activeDoc.paths);
              const cleared = clearSelectionPixels(raster, activeDoc.selection, 0, 0);
              updateLayer(
                activeLayer.id,
                (l) => ({
                  ...l,
                  type: 'pixel',
                  pixels: cleared,
                  transform: workDims.isProxy
                    ? { ...defaultTransform(), scaleX: activeDoc.width / workDims.width, scaleY: activeDoc.height / workDims.height }
                    : defaultTransform(),
                }),
                'Clear Selection'
              );
            }
          }
          return;
        }
        if (activeModal) return;
        e.preventDefault();
        if (activeLayer.locked) {
          notify('Layer is locked — unlock it first to delete', 'error');
          return;
        }
        const deletedName = activeLayer.name;
        handleDeleteLayer(activeLayer.id);
        notify(`Deleted layer "${deletedName}"`);
        return;
      }

      // All Photoshop Tool Shortcuts (Shift cycles sub-tools; bare key selects primary or cycles if already in group)
      const toolGroup = PHOTOSHOP_TOOL_SHORTCUT_GROUPS[key];
      if (toolGroup) {
        setActiveTool((prev) => {
          if (shift) return cycleToolInGroup(prev, toolGroup, true);
          return toolGroup.includes(prev) ? prev : toolGroup[0];
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeDoc, activeLayer, activeModal, activeTool, applyProcessedBufferToActive, backgroundColor,
    computeFitZoom, cropPending, foregroundColor, freeTransformActive, getTargetBufferForProcessing, handleTriggerFreeTransform, isEditingText,
    handleAddLayer, handleApplyCrop, handleCopy, handleCopyMerged, handleCut, handleDeleteLayer, handleDuplicateLayer, handleFlattenImage,
    handleLayerViaCut, handleMergeDown, handleMoveLayerOrder, handlePaste, handlePasteInPlace, handleRedo, handleSaveNative, handleTriggerOpenFile, handleUndo,
    handleUngroupActive, licenseValid, notify, showAdminAuthGate, showAdminModal, showHome, updateDocument, updateLayer, visiblePanels,
  ]);

  const togglePanel = (id: PanelId) => {
    setVisiblePanels((prev) => (prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id]));
  };

  const applyWorkspacePreset = (preset: AppPreferences['general']['workspaceLayout']) => {
    if (preset === 'painting') setVisiblePanels(['navigator', 'color', 'swatches', 'brushes', 'layers']);
    else if (preset === 'typography') setVisiblePanels(['color', 'character', 'properties', 'layers', 'paths']);
    else if (preset === 'retouching') setVisiblePanels(['navigator', 'properties', 'layers', 'history', 'channels']);
    else setVisiblePanels(['navigator', 'color', 'properties', 'layers', 'history', 'brushes']);
    setPreferences((p) => {
      const next = { ...p, general: { ...p.general, workspaceLayout: preset } };
      savePreferences(next);
      return next;
    });
  };

  const docIdKey = activeDoc?.id ?? '';
  const docNameKey = activeDoc?.name ?? '';
  const docHistIdxKey = activeDoc?.historyIndex ?? 0;
  const docHistLenKey = activeDoc?.history.length ?? 0;
  const docColorModeKey = activeDoc?.colorMode ?? 'RGB';
  const docSoftProofKey = Boolean(activeDoc?.softProofing);
  const docHasSelKey = Boolean(activeDoc?.selection);
  const docHasSelBoundsKey = Boolean(activeDoc?.selection?.bounds);
  const docHasLastSelKey = Boolean(activeDoc?.lastSelection);
  const docSavedSelCount = activeDoc?.savedSelections.length ?? 0;
  const activeLayerIdKey = activeLayer?.id ?? '';
  const activeLayerTypeKey = activeLayer?.type ?? '';
  const activeLayerHasPixelsKey = Boolean(activeLayer?.pixels);
  const hasClipboardKey = Boolean(clipboardBuffer);
  const hasCopiedStyleKey = Boolean(copiedLayerStyle);
  const hasLastTransformKey = Boolean(lastTransformDelta);

  const menus: TopMenuDefinition[] = useMemo(() => {
    const docNow = activeDocRef.current;
    const layerNow = activeLayerRef.current;
    const clipNow = clipboardRef.current;
    const styleNow = copiedStyleRef.current;
    return [
    {
      id: 'file',
      label: 'File',
      items: [
        { label: 'New Project...', shortcut: 'Ctrl+N', action: () => setActiveModal({ type: 'new', tab: 'custom' }) },
        { label: 'Open...', shortcut: 'Ctrl+O', action: () => void handleTriggerOpenFile() },
        {
          label: 'Open Recent',
          submenu:
            recentProjects.length > 0
              ? recentProjects.map((r) => ({
                  label: `${r.name} (${r.width}×${r.height})`,
                  action: () => {
                    const loaded = deserializeNativeProject(r.serialized);
                    setDocuments((prev) => [...prev, loaded]);
                    setActiveDocId(loaded.id);
                    setShowHome(false);
                  },
                }))
              : [{ label: 'No recent projects', disabled: true }],
        },
        {
          label: 'Close Document',
          shortcut: 'Ctrl+W',
          action: () => {
            const cur = activeDocRef.current;
            const list = docsRef.current;
            if (!cur || list.length <= 1) return;
            setDeletedDocuments((prev) => [cur, ...prev.filter((x) => x.id !== cur.id)].slice(0, 12));
            const remaining = list.filter((d) => d.id !== cur.id);
            setDocuments(remaining);
            setActiveDocId(remaining[0].id);
          },
        },
        { divider: true, label: '' },
        { label: 'Save', shortcut: 'Ctrl+S', action: () => handleSaveNative() },
        { label: 'Save As...', shortcut: 'Ctrl+Shift+S', action: () => setActiveModal({ type: 'save-as', asCopy: false }) },
        { label: 'Save a Copy...', shortcut: 'Ctrl+Alt+S', action: () => setActiveModal({ type: 'save-as', asCopy: true }) },
        { label: 'Cloud Projects & Storage...', action: () => setActiveModal({ type: 'cloud-storage' }) },
        { label: 'Import Image as Layer...', action: () => importLayerInputRef.current?.click() },
        { divider: true, label: '' },
        { label: 'Quick Export as PNG', action: () => handleExportFormat('png', 1) },
        { label: 'Export As...', shortcut: 'Ctrl+Alt+Shift+S', action: () => setActiveModal({ type: 'export' }) },
        { label: 'Batch Process...', action: () => setActiveModal({ type: 'batch' }) },
        { label: 'Print / Export...', shortcut: 'Ctrl+P', action: () => setActiveModal({ type: 'export' }) },
        { divider: true, label: '' },
        { label: 'Document Properties...', action: () => setActiveModal({ type: 'doc-properties' }) },
        {
          label: 'Revert to Original',
          action: () => activeDocRef.current && activeDocRef.current.history.length > 0 && handleJumpHistory(0),
        },
        {
          label: 'Reset / New Blank Session',
          action: () => {
            const fresh = createStarterStudioDocument();
            setDocuments([fresh]);
            setActiveDocId(fresh.id);
          },
        },
      ],
    },
    {
      id: 'edit',
      label: 'Edit',
      items: [
        { label: 'Undo', shortcut: 'Ctrl+Z', disabled: !docNow || docNow.historyIndex <= 0, action: handleUndo },
        { label: 'Redo', shortcut: 'Ctrl+Shift+Z', disabled: !docNow || docNow.historyIndex >= docNow.history.length - 1, action: handleRedo },
        { divider: true, label: '' },
        { label: 'Cut', shortcut: 'Ctrl+X', action: handleCut },
        { label: 'Copy', shortcut: 'Ctrl+C', action: handleCopy },
        { label: 'Paste', shortcut: 'Ctrl+V', disabled: !clipNow, action: handlePaste },
        { label: 'Paste Special (In Place)', shortcut: 'Ctrl+Shift+V', disabled: !clipNow, action: handlePasteInPlace },
        {
          label: 'Clear',
          shortcut: 'Del',
          action: () => {
            const cur = activeDocRef.current;
            const lay = activeLayerRef.current;
            if (!cur || !lay || lay.locked) return;
            if (lay.editingMask && lay.mask) {
              const filledMask = fillSelectionPixels(lay.mask, '#000000', 100, cur.selection, 0, 0);
              updateLayer(lay.id, (l) => ({ ...l, mask: filledMask, maskEnabled: true }), 'Clear Mask');
              return;
            }
            if (lay.pixels && !hasComplexLayerTransform(lay.transform)) {
              updateLayer(
                lay.id,
                (l) => ({
                  ...l,
                  pixels: clearSelectionPixels(l.pixels!, cur.selection, l.transform.x, l.transform.y),
                }),
                'Clear'
              );
            } else if (lay.pixels || lay.type === 'shape' || lay.type === 'text' || lay.type === 'fill') {
              const selBounds = cur.selection?.bounds;
              const coversWholeCanvas =
                !cur.selection ||
                (Boolean(selBounds) &&
                  selBounds!.x <= 1 &&
                  selBounds!.y <= 1 &&
                  selBounds!.width >= cur.width - 2 &&
                  selBounds!.height >= cur.height - 2);
              if (lay.type === 'fill' && coversWholeCanvas) {
                updateLayer(lay.id, (l) => ({ ...l, fillOpacity: 0 }), 'Clear');
              } else {
                const workDims = computeWorkingRasterDimensions(cur.width, cur.height);
                const raster = rasterizeLayerToBuffer(lay, workDims.width, workDims.height, cur.paths);
                const cleared = clearSelectionPixels(raster, cur.selection, 0, 0);
                updateLayer(
                  lay.id,
                  (l) => ({
                    ...l,
                    type: 'pixel',
                    pixels: cleared,
                    transform: workDims.isProxy
                      ? { ...defaultTransform(), scaleX: cur.width / workDims.width, scaleY: cur.height / workDims.height }
                      : defaultTransform(),
                  }),
                  'Clear'
                );
              }
            }
          },
        },
        { divider: true, label: '' },
        { label: 'Fill...', shortcut: 'Shift+F5', action: () => setActiveModal({ type: 'fill' }) },
        { label: 'Stroke...', action: () => setActiveModal({ type: 'stroke' }) },
        {
          label: 'Content-Aware Fill',
          disabled: !docNow?.selection || !layerNow?.pixels,
          action: () => {
            const cur = activeDocRef.current;
            const lay = activeLayerRef.current;
            if (!cur?.selection || !lay?.pixels) return;
            const res = applyContentAwareFillSelection(lay.pixels, cur.selection);
            updateLayer(lay.id, (l) => ({ ...l, pixels: res }), 'Content-Aware Fill');
          },
        },
        { divider: true, label: '' },
        { label: 'Free Transform', shortcut: 'Ctrl+T / Alt+T', action: handleTriggerFreeTransform },
        {
          label: 'Transform Again',
          disabled: !hasLastTransformKey || !layerNow,
          action: () => {
            const lay = activeLayerRef.current;
            if (!lastTransformDelta || !lay) return;
            updateLayer(lay.id, (l) => ({
              ...l,
              transform: {
                ...l.transform,
                rotation: l.transform.rotation + lastTransformDelta.rotation,
                scaleX: l.transform.scaleX * lastTransformDelta.scaleX,
                scaleY: l.transform.scaleY * lastTransformDelta.scaleY,
              },
            }), 'Transform Again');
          },
        },
        { divider: true, label: '' },
        { label: 'Keyboard Shortcuts...', shortcut: 'Ctrl+Alt+Shift+K', action: () => setActiveModal({ type: 'shortcuts' }) },
        { label: 'Preferences...', shortcut: 'Ctrl+K', action: () => setActiveModal({ type: 'preferences' }) },
        {
          label: 'Color Settings (Soft Proof CMYK)',
          checked: docSoftProofKey,
          action: () => updateDocument((d) => ({ ...d, softProofing: !d.softProofing })),
        },
      ],
    },
    {
      id: 'image',
      label: 'Image',
      items: [
        {
          label: 'Image Mode',
          submenu: [
            ...(['RGB', 'CMYK', 'Grayscale', 'Lab'] as ColorMode[]).map((m) => ({
              label: m,
              checked: docColorModeKey === m,
              action: () => updateDocument((d) => ({ ...d, colorMode: m }), `Color Mode: ${m}`),
            })),
            { divider: true, label: '' },
            ...([8, 16, 32] as const).map((depth) => ({
              label: `${depth} Bits/Channel`,
              checked: (activeDocRef.current?.bitDepth ?? 8) === depth,
              action: () => {
                updateDocument((d) => ({ ...d, bitDepth: depth }), `Bit Depth: ${depth}-bit`);
                notify(`Document bit depth set to ${depth}-bit/channel`);
              },
            })),
          ],
        },
        {
          label: 'Adjustments',
          submenu: (
            [
              ['brightness-contrast', 'Brightness / Contrast'],
              ['levels', 'Levels'],
              ['curves', 'Curves'],
              ['exposure', 'Exposure'],
              ['vibrance', 'Vibrance'],
              ['hue-saturation', 'Hue / Saturation'],
              ['color-balance', 'Color Balance'],
              ['black-white', 'Black & White'],
              ['photo-filter', 'Photo Filter'],
              ['channel-mixer', 'Channel Mixer'],
              ['color-lookup', 'Color Lookup'],
              ['invert', 'Invert'],
              ['posterize', 'Posterize'],
              ['threshold', 'Threshold'],
              ['gradient-map', 'Gradient Map'],
              ['selective-color', 'Selective Color'],
              ['shadows-highlights', 'Shadows / Highlights'],
              ['white-balance', 'White Balance'],
            ] as Array<[AdjustmentType, string]>
          ).map(([adj, label]) => ({
            label,
            action: () => handleAddLayer('adjustment', adj),
          })),
        },
        { divider: true, label: '' },
        {
          label: 'Auto Tone',
          action: () => {
            const buf = getTargetBufferForProcessing();
            if (buf) applyProcessedBufferToActive(applyAutoTone(buf), 'Auto Tone');
          },
        },
        {
          label: 'Auto Contrast',
          action: () => {
            const buf = getTargetBufferForProcessing();
            if (buf) applyProcessedBufferToActive(applyAutoContrast(buf), 'Auto Contrast');
          },
        },
        {
          label: 'Auto Color',
          action: () => {
            const buf = getTargetBufferForProcessing();
            if (buf) applyProcessedBufferToActive(applyAutoColor(buf), 'Auto Color');
          },
        },
        { divider: true, label: '' },
        {
          label: 'Image Size...',
          action: () => {
            const cur = activeDocRef.current;
            if (!cur) return;
            setSizeUnit('px');
            setSizeInputW(String(cur.width));
            setSizeInputH(String(cur.height));
            setSizeDpiInput(String(cur.dpi));
            setSizeConstrain(true);
            setSizeResample(true);
            setActiveModal({ type: 'image-size' });
          },
        },
        {
          label: 'Canvas Size...',
          action: () => {
            const cur = activeDocRef.current;
            if (!cur) return;
            setSizeUnit('px');
            setSizeInputW(String(cur.width));
            setSizeInputH(String(cur.height));
            setSizeDpiInput(String(cur.dpi));
            setSizeConstrain(false);
            setSizeResample(false);
            setActiveModal({ type: 'canvas-size' });
          },
        },
        {
          label: 'Document Settings (100×100ft · Print)...',
          action: () => setActiveModal({ type: 'document-settings' }),
        },
        {
          label: 'Framework & Borders...',
          action: () => setActiveModal({ type: 'framework-border' }),
        },
        {
          label: 'Large-Format & Virtual Canvas...',
          action: () => setActiveModal({ type: 'large-format-config' }),
        },
        {
          label: 'Image Rotation',
          submenu: [
            { label: '90° Clockwise', action: () => handleRotateDocument(90) },
            { label: '90° Counter-Clockwise', action: () => handleRotateDocument(270) },
            { label: '180°', action: () => handleRotateDocument(180) },
            { label: 'Flip Horizontal', action: () => handleRotateDocument('flipH') },
            { label: 'Flip Vertical', action: () => handleRotateDocument('flipV') },
          ],
        },
        {
          label: 'Crop to Selection',
          disabled: !docHasSelBoundsKey,
          action: () => {
            const cur = activeDocRef.current;
            if (!cur?.selection?.bounds) return;
            setCropPending(cur.selection.bounds);
            setActiveTool('crop');
          },
        },
        {
          label: 'Trim Transparent Pixels',
          action: () => {
            const buf = getTargetBufferForProcessing();
            if (!buf) return;
            let minX = buf.width, minY = buf.height, maxX = 0, maxY = 0;
            for (let y = 0; y < buf.height; y++) {
              for (let x = 0; x < buf.width; x++) {
                if (buf.data[(y * buf.width + x) * 4 + 3] > 0) {
                  if (x < minX) minX = x;
                  if (y < minY) minY = y;
                  if (x > maxX) maxX = x;
                  if (y > maxY) maxY = y;
                }
              }
            }
            if (maxX >= minX && maxY >= minY) {
              setCropPending({ x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 });
              setActiveTool('crop');
            }
          },
        },
        {
          label: 'Duplicate Document',
          action: () => {
            const cur = activeDocRef.current;
            if (!cur) return;
            const dup: DocumentState = {
              ...cur,
              id: `doc_${Date.now()}`,
              name: `${cur.name} Copy`,
              layers: cloneLayers(cur.layers),
            };
            setDocuments((prev) => [...prev, dup]);
            setActiveDocId(dup.id);
          },
        },
      ],
    },
    {
      id: 'layer',
      label: 'Layer',
      items: [
        { label: 'New Pixel Layer', action: () => handleAddLayer('pixel') },
        { label: 'Duplicate Layer', shortcut: 'Ctrl+J', disabled: !layerNow, action: () => activeLayerRef.current && handleDuplicateLayer(activeLayerRef.current.id) },
        { label: 'Delete Layer', disabled: !layerNow, action: () => activeLayerRef.current && handleDeleteLayer(activeLayerRef.current.id) },
        {
          label: 'Rename Layer...',
          disabled: !layerNow,
          action: () => {
            const lay = activeLayerRef.current;
            if (lay) triggerInlineRename(lay.id);
          },
        },
        { divider: true, label: '' },
        { label: 'New Layer Group', action: () => handleAddLayer('group') },
        {
          label: 'New Fill Layer',
          submenu: [
            { label: 'Solid Color...', action: () => handleAddLayer('fill', 'solid') },
            { label: 'Gradient...', action: () => handleAddLayer('fill', 'gradient') },
            { label: 'Pattern...', action: () => handleAddLayer('fill', 'pattern') },
          ],
        },
        {
          label: 'New Adjustment Layer',
          submenu: (Object.keys(ADJUSTMENT_LABELS) as AdjustmentType[]).map((adj) => ({
            label: `${ADJUSTMENT_LABELS[adj]}...`,
            action: () => handleAddLayer('adjustment', adj),
          })),
        },
        {
          label: 'Add Layer Mask (Reveal All / Selection)',
          disabled: !layerNow || !docNow,
          action: () => activeLayerRef.current && handleAddLayerMask(activeLayerRef.current.id, false),
        },
        {
          label: 'Add Layer Mask (Hide All / Selection)',
          disabled: !layerNow || !docNow,
          action: () => activeLayerRef.current && handleAddLayerMask(activeLayerRef.current.id, true),
        },
        {
          label: 'Toggle Clipping Mask',
          disabled: !layerNow,
          action: () => activeLayerRef.current && updateLayer(activeLayerRef.current.id, (l) => ({ ...l, clippingMask: !l.clippingMask }), 'Toggle Clipping Mask'),
        },
        {
          label: 'Convert to Smart Object Layer',
          disabled: !layerNow?.pixels,
          action: () => activeLayerRef.current?.pixels && updateLayer(activeLayerRef.current.id, (l) => ({
            ...l,
            type: 'smart',
            smartSource: { originalName: l.name, pixels: clonePixelBuffer(l.pixels!) },
          }), 'Convert to Smart Object'),
        },
        {
          label: 'Rasterize Layer',
          disabled: !layerNow || !docNow || layerNow.type === 'pixel',
          action: () => {
            const cur = activeDocRef.current;
            const lay = activeLayerRef.current;
            if (!lay || !cur) return;
            const raster = rasterizeLayerToBuffer(lay, cur.width, cur.height, cur.paths);
            updateLayer(lay.id, (l) => ({
              ...l,
              type: 'pixel',
              pixels: raster,
              transform: defaultTransform(),
            }), 'Rasterize Layer');
          },
        },
        {
          label: 'Layer Style',
          submenu: [
            { label: 'Blending Options...', disabled: !layerNow, action: () => activeLayerRef.current && openLayerStylesModal(activeLayerRef.current.id, 'blending-options') },
            { divider: true, label: '' },
            { label: 'Bevel & Emboss...', disabled: !layerNow, action: () => activeLayerRef.current && openLayerStylesModal(activeLayerRef.current.id, 'bevel-emboss') },
            { label: 'Stroke...', disabled: !layerNow, action: () => activeLayerRef.current && openLayerStylesModal(activeLayerRef.current.id, 'stroke') },
            { label: 'Inner Shadow...', disabled: !layerNow, action: () => activeLayerRef.current && openLayerStylesModal(activeLayerRef.current.id, 'inner-shadow') },
            { label: 'Inner Glow...', disabled: !layerNow, action: () => activeLayerRef.current && openLayerStylesModal(activeLayerRef.current.id, 'inner-glow') },
            { label: 'Satin...', disabled: !layerNow, action: () => activeLayerRef.current && openLayerStylesModal(activeLayerRef.current.id, 'satin') },
            { label: 'Color Overlay...', disabled: !layerNow, action: () => activeLayerRef.current && openLayerStylesModal(activeLayerRef.current.id, 'color-overlay') },
            { label: 'Gradient Overlay...', disabled: !layerNow, action: () => activeLayerRef.current && openLayerStylesModal(activeLayerRef.current.id, 'gradient-overlay') },
            { label: 'Pattern Overlay...', disabled: !layerNow, action: () => activeLayerRef.current && openLayerStylesModal(activeLayerRef.current.id, 'pattern-overlay') },
            { label: 'Outer Glow...', disabled: !layerNow, action: () => activeLayerRef.current && openLayerStylesModal(activeLayerRef.current.id, 'outer-glow') },
            { label: 'Drop Shadow...', disabled: !layerNow, action: () => activeLayerRef.current && openLayerStylesModal(activeLayerRef.current.id, 'drop-shadow') },
            { divider: true, label: '' },
            {
              label: 'Copy Layer Style',
              disabled: !layerNow,
              action: () => {
                const lay = activeLayerRef.current;
                if (!lay) return;
                setCopiedLayerStyle(JSON.parse(JSON.stringify(lay.styles)));
                notify('Copied Layer Style');
              },
            },
            {
              label: 'Paste Layer Style',
              disabled: !layerNow || !styleNow,
              action: () => {
                const lay = activeLayerRef.current;
                const st = copiedStyleRef.current;
                if (!lay || !st) return;
                updateLayer(lay.id, (l) => ({ ...l, styles: JSON.parse(JSON.stringify(st)) }), 'Paste Layer Style');
              },
            },
            {
              label: 'Clear Layer Styles',
              disabled: !layerNow,
              action: () => activeLayerRef.current && updateLayer(activeLayerRef.current.id, (l) => ({ ...l, styles: {} }), 'Clear Layer Styles'),
            },
          ],
        },
        { divider: true, label: '' },
        { label: 'Merge Down', action: handleMergeDown },
        { label: 'Flatten Image', action: handleFlattenImage },
        { label: 'Bring Layer Forward', disabled: !layerNow, action: () => activeLayerRef.current && handleMoveLayerOrder(activeLayerRef.current.id, 'up') },
        { label: 'Send Layer Backward', disabled: !layerNow, action: () => activeLayerRef.current && handleMoveLayerOrder(activeLayerRef.current.id, 'down') },
        { label: 'Lock / Unlock Layer', disabled: !layerNow, action: () => activeLayerRef.current && updateLayer(activeLayerRef.current.id, (l) => ({ ...l, locked: !l.locked })) },
      ],
    },
    {
      id: 'select',
      label: 'Select',
      items: [
        { label: 'Select All', shortcut: 'Ctrl+A', action: () => activeDocRef.current && updateDocument((d) => ({ ...d, selection: createSelectAll(d.width, d.height) })) },
        { label: 'Deselect', shortcut: 'Ctrl+D', action: () => updateDocument((d) => ({ ...d, selection: null })) },
        { label: 'Reselect', disabled: !docHasLastSelKey, action: () => updateDocument((d) => ({ ...d, selection: d.lastSelection })) },
        { label: 'Inverse', disabled: !docHasSelKey, action: () => activeDocRef.current?.selection && updateDocument((d) => ({ ...d, selection: invertSelection(d.selection!) })) },
        { divider: true, label: '' },
        {
          label: 'Modify Selection',
          submenu: [
            { label: 'Feather (4px)', disabled: !docHasSelKey, action: () => activeDocRef.current?.selection && updateDocument((d) => ({ ...d, selection: featherSelection(d.selection!, 4) }), 'Feather Selection') },
            { label: 'Smooth (4px)', disabled: !docHasSelKey, action: () => activeDocRef.current?.selection && updateDocument((d) => ({ ...d, selection: smoothSelection(d.selection!, 4) }), 'Smooth Selection') },
            { label: 'Expand (4px)', disabled: !docHasSelKey, action: () => activeDocRef.current?.selection && updateDocument((d) => ({ ...d, selection: expandOrContractSelection(d.selection!, 4) }), 'Expand Selection') },
            { label: 'Contract (4px)', disabled: !docHasSelKey, action: () => activeDocRef.current?.selection && updateDocument((d) => ({ ...d, selection: expandOrContractSelection(d.selection!, -4) }), 'Contract Selection') },
            { divider: true, label: '' },
            {
              label: 'Make Work Path (Selection → Path)',
              disabled: !docHasSelKey,
              action: () => {
                const cur = activeDocRef.current;
                if (!cur?.selection) return;
                const p = selectionToPath(cur.selection, 2, `Work Path ${cur.paths.length + 1}`);
                if (p) {
                  updateDocument((d) => ({ ...d, paths: [...d.paths, p], activePathId: p.id }), 'Selection to Path');
                  notify(`Created vector path "${p.name}" (${p.points.length} anchor points)`);
                }
              },
            },
          ],
        },
        { label: 'Color Range...', action: () => setActiveModal({ type: 'color-range' }) },
        { label: 'Subject Selection (AI)', action: () => setActiveModal({ type: 'ai' }) },
        { label: 'Object Selection Tool', action: () => setActiveTool('object-select') },
        { divider: true, label: '' },
        {
          label: 'Save Selection',
          disabled: !docHasSelKey,
          action: () => {
            const cur = activeDocRef.current;
            if (!cur?.selection) return;
            const name = window.prompt('Selection Name:', `Selection ${cur.savedSelections.length + 1}`);
            if (name) {
              updateDocument((d) => ({
                ...d,
                savedSelections: [...d.savedSelections, { id: `sel_${Date.now()}`, name, mask: d.selection! }],
              }));
              notify(`Saved selection "${name}"`);
            }
          },
        },
        {
          label: 'Load Selection',
          submenu:
            docNow && docNow.savedSelections.length > 0
              ? docNow.savedSelections.map((s) => ({
                  label: s.name,
                  action: () => updateDocument((d) => ({ ...d, selection: s.mask })),
                }))
              : [{ label: 'No saved selections', disabled: true }],
        },
      ],
    },
    {
      id: 'filter',
      label: 'Filter',
      items: [
        {
          label: 'Blur',
          submenu: [
            { label: 'Gaussian Blur...', action: () => setActiveModal({ type: 'filter', filterId: 'gaussian-blur' }) },
            { label: 'Motion Blur...', action: () => setActiveModal({ type: 'filter', filterId: 'motion-blur' }) },
            { label: 'Radial Blur...', action: () => setActiveModal({ type: 'filter', filterId: 'radial-blur' }) },
            { label: 'Lens Blur...', action: () => setActiveModal({ type: 'filter', filterId: 'lens-blur' }) },
            { label: 'Surface Blur...', action: () => setActiveModal({ type: 'filter', filterId: 'surface-blur' }) },
          ],
        },
        {
          label: 'Sharpen',
          submenu: [
            { label: 'Smart Sharpen...', action: () => setActiveModal({ type: 'filter', filterId: 'smart-sharpen' }) },
            { label: 'Unsharp Mask...', action: () => setActiveModal({ type: 'filter', filterId: 'unsharp-mask' }) },
          ],
        },
        {
          label: 'Noise',
          submenu: [
            { label: 'Noise Reduction...', action: () => setActiveModal({ type: 'filter', filterId: 'noise-reduction' }) },
            { label: 'Add Noise...', action: () => setActiveModal({ type: 'filter', filterId: 'add-noise' }) },
            { label: 'Median...', action: () => setActiveModal({ type: 'filter', filterId: 'median' }) },
          ],
        },
        {
          label: 'Distort',
          submenu: [
            { label: 'Lens Correction...', action: () => setActiveModal({ type: 'filter', filterId: 'lens-correction' }) },
            { label: 'Perspective Correction...', action: () => setActiveModal({ type: 'filter', filterId: 'perspective-correction' }) },
            { label: 'Wave...', action: () => setActiveModal({ type: 'filter', filterId: 'wave' }) },
            { label: 'Ripple...', action: () => setActiveModal({ type: 'filter', filterId: 'ripple' }) },
            { label: 'Twirl...', action: () => setActiveModal({ type: 'filter', filterId: 'twirl' }) },
            { label: 'Pinch...', action: () => setActiveModal({ type: 'filter', filterId: 'pinch' }) },
          ],
        },
        {
          label: 'Stylize & Pixelate',
          submenu: [
            { label: 'Oil Paint...', action: () => setActiveModal({ type: 'filter', filterId: 'oil-paint' }) },
            { label: 'Emboss...', action: () => setActiveModal({ type: 'filter', filterId: 'emboss' }) },
            { label: 'Posterize...', action: () => setActiveModal({ type: 'filter', filterId: 'posterize' }) },
            { label: 'Pixelate (Mosaic)...', action: () => setActiveModal({ type: 'filter', filterId: 'pixelate' }) },
            { label: 'High Pass...', action: () => setActiveModal({ type: 'filter', filterId: 'high-pass' }) },
          ],
        },
        {
          label: 'Render & Finish',
          submenu: [
            { label: 'Vignette...', action: () => setActiveModal({ type: 'filter', filterId: 'vignette' }) },
            { label: 'Film Grain...', action: () => setActiveModal({ type: 'filter', filterId: 'film-grain' }) },
          ],
        },
        { divider: true, label: '' },
        { label: 'Liquify Studio...', action: () => setActiveModal({ type: 'liquify' }) },
        { label: 'Camera RAW Studio...', action: () => setActiveModal({ type: 'camera-raw' }) },
        { label: 'Portrait & Skin Retouching...', action: () => setActiveModal({ type: 'portrait' }) },
        { label: 'Neural / AI Studio...', action: () => setActiveModal({ type: 'ai' }) },
      ],
    },
    {
      id: 'view',
      label: 'View',
      items: [
        { label: 'Zoom In', shortcut: 'Ctrl++', action: () => updateDocument((d) => ({ ...d, zoom: Math.min(MAX_ZOOM, d.zoom * 1.25) })) },
        { label: 'Zoom Out', shortcut: 'Ctrl+-', action: () => updateDocument((d) => ({ ...d, zoom: Math.max(computeDynamicMinZoom(d.width, d.height), d.zoom * 0.8) })) },
        { label: 'Actual Pixels (100%)', action: () => updateDocument((d) => ({ ...d, zoom: 1, panX: 0, panY: 0, rotation: 0 })) },
        { label: 'Fit on Screen', shortcut: 'Ctrl+0', action: () => updateDocument((d) => ({ ...d, zoom: computeFitZoom(d.width, d.height, 'contain'), panX: 0, panY: 0, rotation: 0 })) },
        { label: 'Fit Width', action: () => updateDocument((d) => ({ ...d, zoom: computeFitZoom(d.width, d.height, 'width'), panX: 0, panY: 0 })) },
        { label: 'Fit Height', action: () => updateDocument((d) => ({ ...d, zoom: computeFitZoom(d.width, d.height, 'height'), panX: 0, panY: 0 })) },
        {
          label: 'Fit Selected Object',
          action: () => {
            updateDocument((d) => {
              const active = d.layers.find((l) => l.id === d.activeLayerId);
              if (!active) return d;
              const bounds = getLayerBounds(active, d.width, d.height);
              const availW = Math.max(240, window.innerWidth - 420);
              const availH = Math.max(200, window.innerHeight - 170);
              return { ...d, ...computeFitSelectionViewport(bounds, d.width, d.height, availW, availH) };
            });
          },
        },
        { divider: true, label: '' },
        {
          label: 'Rulers',
          checked: preferences.guidesAndGrids.showRulers,
          action: () => setPreferences((p) => ({ ...p, guidesAndGrids: { ...p.guidesAndGrids, showRulers: !p.guidesAndGrids.showRulers } })),
        },
        {
          label: 'Guides',
          checked: preferences.guidesAndGrids.showGuides,
          action: () => setPreferences((p) => ({ ...p, guidesAndGrids: { ...p.guidesAndGrids, showGuides: !p.guidesAndGrids.showGuides } })),
        },
        {
          label: 'Grid',
          checked: preferences.guidesAndGrids.showGrid,
          action: () => setPreferences((p) => ({ ...p, guidesAndGrids: { ...p.guidesAndGrids, showGrid: !p.guidesAndGrids.showGrid } })),
        },
        {
          label: 'Snap to Grid & Guides',
          checked: preferences.guidesAndGrids.snapEnabled,
          action: () => setPreferences((p) => ({ ...p, guidesAndGrids: { ...p.guidesAndGrids, snapEnabled: !p.guidesAndGrids.snapEnabled } })),
        },
        {
          label: 'Show/Hide Extras',
          action: () => setPreferences((p) => ({
            ...p,
            guidesAndGrids: { ...p.guidesAndGrids, showGuides: !p.guidesAndGrids.showGuides, showGrid: false },
          })),
        },
        { divider: true, label: '' },
        {
          label: 'Screen Fit & UI Scale',
          submenu: [
            {
              label: 'Auto Fit Any Screen (Recommended)',
              checked: (preferences.general.screenFitMode ?? 'auto') === 'auto',
              action: () => {
                setPreferences((p) => {
                  const next = { ...p, general: { ...p.general, screenFitMode: 'auto' as const } };
                  savePreferences(next);
                  return next;
                });
                updateDocument((d) => ({ ...d, zoom: computeFitZoom(d.width, d.height), panX: 0, panY: 0, rotation: 0 }));
                notify('Auto Fit enabled for your screen size');
              },
            },
            { divider: true, label: '' },
            ...[0.8, 0.9, 1, 1.1, 1.25, 1.5].map((scale) => ({
              label: `${Math.round(scale * 100)}% ${scale === 0.8 ? '(Mini Laptop)' : scale === 0.9 ? '(Laptop)' : scale === 1 ? '(Standard PC)' : scale === 1.5 ? '(4K)' : ''}`.trim(),
              checked: (preferences.general.screenFitMode ?? 'auto') === 'manual' && preferences.general.uiScale === scale,
              action: () => {
                setPreferences((p) => {
                  const next = { ...p, general: { ...p.general, screenFitMode: 'manual' as const, uiScale: scale } };
                  savePreferences(next);
                  return next;
                });
                notify(`Interface scale set to ${Math.round(scale * 100)}%`);
              },
            })),
            { divider: true, label: '' },
            {
              label: 'Screen Fit Settings...',
              action: () => setActiveModal({ type: 'preferences' }),
            },
          ],
        },
        {
          label: 'Full Screen Mode',
          action: () => {
            void toggleNativeFullscreen();
          },
        },
      ],
    },
    {
      id: 'window',
      label: 'Window',
      items: [
        ...(['layers', 'properties', 'info', 'history', 'brushes', 'swatches', 'color', 'navigator', 'character', 'actions', 'channels', 'paths'] as PanelId[]).map((pId) => ({
          label: pId === 'info' ? 'Histogram & Info' : pId.charAt(0).toUpperCase() + pId.slice(1),
          checked: visiblePanels.includes(pId),
          action: () => togglePanel(pId),
        })),
        { divider: true, label: '' },
        {
          label: 'Workspace Layout',
          submenu: (['essentials', 'painting', 'typography', 'retouching'] as const).map((ws) => ({
            label: ws.charAt(0).toUpperCase() + ws.slice(1),
            checked: preferences.general.workspaceLayout === ws,
            action: () => applyWorkspacePreset(ws),
          })),
        },
        { divider: true, label: '' },
        {
          label: 'Performance Monitor...',
          action: () => setActiveModal({ type: 'performance-monitor' }),
        },
        {
          label: 'Photoshop Parity Matrix...',
          action: () => setActiveModal({ type: 'verification-matrix' }),
        },
      ],
    },
  ];
  }, [
    activeLayerHasPixelsKey, activeLayerIdKey, activeLayerTypeKey, applyProcessedBufferToActive,
    computeFitZoom, docColorModeKey, docHasLastSelKey, docHasSelBoundsKey, docHasSelKey,
    docHistIdxKey, docHistLenKey, docIdKey, docNameKey, docSavedSelCount, docSoftProofKey,
    docsRef, getTargetBufferForProcessing, handleAddLayer, handleAddLayerMask, handleCopy, handleCut, handleDeleteLayer,
    handleDuplicateLayer, handleExportFormat, handleFlattenImage, handleJumpHistory, handleMergeDown,
    handleMoveLayerOrder, handlePaste, handlePasteInPlace, handleRedo, handleRotateDocument, handleSaveNative, handleTriggerOpenFile, handleUndo,
    hasClipboardKey, hasCopiedStyleKey, hasLastTransformKey, lastTransformDelta, notify, openLayerStylesModal,
    preferences.general.screenFitMode, preferences.general.uiScale,
    preferences.general.workspaceLayout, preferences.guidesAndGrids, recentProjects, updateDocument, updateLayer, visiblePanels,
  ]);

  if (!activeDoc) return null;

  const rootThemeClass =
    preferences.general.theme === 'midnight'
      ? 'bg-[#0f1014]'
      : preferences.general.theme === 'slate'
        ? 'bg-[#23262d]'
        : 'bg-[#16171a]';

  return (
    <div
      className={`h-screen w-screen flex flex-col ${rootThemeClass} text-[#e5e7eb] overflow-hidden`}
      style={
        {
          fontSize: `${effectiveUiScale * 100}%`,
          '--ui-scale': effectiveUiScale,
        } as React.CSSProperties
      }
    >
      {/* Hidden File Inputs */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".png,.jpg,.jpeg,.webp,.bmp,.tif,.tiff,.btf,.gif,.svg,.psd,.psd_d,.psdl,.pdf"
        className="hidden"
        onChange={(e) => e.target.files && handleOpenFiles(e.target.files, false)}
      />
      <input
        ref={importLayerInputRef}
        type="file"
        multiple
        accept=".png,.jpg,.jpeg,.webp,.bmp,.tif,.tiff,.gif,.svg"
        className="hidden"
        onChange={(e) => e.target.files && handleOpenFiles(e.target.files, true)}
      />

      {!licenseValid && (
        <DeviceLockerModal
          lockMessage={lockReasonMessage}
          onValidated={() => {
            setLockReasonMessage(null);
            setLicenseValid(true);
          }}
          onAdminAuthenticated={(openAdminImmediately) => {
            setLockReasonMessage(null);
            setLicenseValid(true);
            setShowAdminModal(openAdminImmediately);
          }}
        />
      )}

      {showAdminAuthGate && (
        <AdminPasswordGateModal
          onSuccess={() => {
            setShowAdminAuthGate(false);
            setShowAdminModal(true);
          }}
          onCancel={() => setShowAdminAuthGate(false)}
        />
      )}

      {showAdminModal && (
        <AdminPanelModal
          onClose={() => {
            showAdminModalRef.current = false;
            setShowAdminModal(false);
            enforceCurrentLicenseAccess(false);
          }}
          onLogoutAdmin={() => {
            triggerLicenseLockout(null);
          }}
        />
      )}

      {licenseValid && (showHome ? (
        <HomeView
          documents={documents}
          activeDocId={activeDoc.id}
          recentProjects={recentProjects}
          deletedDocuments={deletedDocuments}
          onEnterWorkspace={(docId) => {
            if (docId) setActiveDocId(docId);
            setShowHome(false);
          }}
          onNewFile={(tab = 'custom') => setActiveModal({ type: 'new', tab })}
          onOpenFilePicker={() => void handleTriggerOpenFile()}
          onDropFiles={(files) => handleOpenFiles(files, false)}
          onOpenRecent={(rec) => {
            try {
              const loaded = deserializeNativeProject(rec.serialized);
              setDocuments((prev) => (prev.some((d) => d.id === loaded.id) ? prev : [...prev, loaded]));
              setActiveDocId(loaded.id);
              setShowHome(false);
            } catch {
              notify('Could not open recent project', 'error');
            }
          }}
          onSelectTemplate={(tpl) => {
            const doc = createDocumentFromDimensions(tpl.name, tpl.width, tpl.height, tpl.dpi, 'transparent', tpl.buildLayers());
            doc.zoom = computeFitZoom(doc.width, doc.height);
            setDocuments((prev) => [...prev, doc]);
            setActiveDocId(doc.id);
            setShowHome(false);
          }}
          onCreateLightroomSample={handleCreateLightroomSample}
          onRestoreDeleted={(docId) => {
            const target = deletedDocuments.find((d) => d.id === docId);
            if (!target) return;
            setDeletedDocuments((prev) => prev.filter((d) => d.id !== docId));
            setDocuments((prev) => (prev.some((d) => d.id === target.id) ? prev : [...prev, target]));
            setActiveDocId(target.id);
            setShowHome(false);
            notify(`Restored "${target.name}"`);
          }}
          onEmptyDeleted={() => {
            setDeletedDocuments([]);
            notify('Emptied deleted files');
          }}
          onOpenPreferences={() => setActiveModal({ type: 'preferences' })}
          onOpenAiStudio={() => {
            setShowHome(false);
            setActiveModal({ type: 'ai' });
          }}
          onSelectToolAndEnter={(tool) => {
            setActiveTool(tool);
            setShowHome(false);
          }}
          onOpenAdmin={handleRequestOpenAdmin}
          profileAvatar={profileAvatar}
          onUpdateProfileAvatar={handleUpdateProfileAvatar}
        />
      ) : (
        <>
          {/* Top Menu Bar */}
          <TopMenuBar
            menus={menus}
            documentName={activeDoc.name}
            onGoHome={() => setShowHome(true)}
            onOpenAiStudio={() => setActiveModal({ type: 'ai' })}
            onOpenTemplates={() => setActiveModal({ type: 'new', tab: 'templates' })}
            onOpenAdmin={handleRequestOpenAdmin}
            profileAvatar={profileAvatar}
            onUpdateProfileAvatar={handleUpdateProfileAvatar}
          />

          {/* Crash Recovery Banner */}
          {recoveryCandidates.length > 0 && (
            <div className="bg-[#1e3a8a] border-b border-[#3b82f6] px-4 py-1.5 flex items-center justify-between text-[12px] text-white shrink-0">
              <span>Unsaved autosave recovery session found ({recoveryCandidates.length} document{recoveryCandidates.length > 1 ? 's' : ''}).</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setDocuments(recoveryCandidates);
                    setActiveDocId(recoveryCandidates[0].id);
                    setRecoveryCandidates([]);
                    setShowHome(false);
                    notify('Recovered autosaved project session');
                  }}
                  className="px-2.5 py-0.5 rounded bg-white text-[#1e3a8a] font-semibold text-[11px]"
                >
                  Restore Session
                </button>
                <button
                  type="button"
                  onClick={() => setRecoveryCandidates([])}
                  className="px-2 py-0.5 rounded bg-white/15 hover:bg-white/25 text-[11px]"
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

      {/* Dynamic Tool Options Bar */}
      <ToolOptionsBar
        activeTool={activeTool}
        brush={brush}
        onChangeBrush={(patch) => setBrush((b) => ({ ...b, ...patch }))}
        options={toolOptions}
        onChangeOptions={(patch) => {
          setToolOptions((o) => ({ ...o, ...patch }));
          if (patch.cropAspect && (activeTool === 'crop' || activeTool === 'perspective-crop') && activeDoc) {
            const ratioMap: Record<string, number> = {
              '1:1': 1,
              '4:5': 4 / 5,
              '4:3': 4 / 3,
              '3:2': 3 / 2,
              '16:9': 16 / 9,
            };
            const ratio = ratioMap[patch.cropAspect];
            if (!ratio) {
              setCropPending({ x: 0, y: 0, width: activeDoc.width, height: activeDoc.height });
            } else {
              let cw = activeDoc.width;
              let ch = Math.round(cw / ratio);
              if (ch > activeDoc.height) {
                ch = activeDoc.height;
                cw = Math.round(ch * ratio);
              }
              setCropPending({
                x: Math.round((activeDoc.width - cw) / 2),
                y: Math.round((activeDoc.height - ch) / 2),
                width: Math.max(16, cw),
                height: Math.max(16, ch),
              });
            }
          }
        }}
        doc={activeDoc}
        activeLayer={activeLayer}
        onUpdateActiveLayer={(updater, label) => activeLayer && updateLayer(activeLayer.id, updater, label)}
        freeTransformActive={freeTransformActive}
        onCommitTransform={() => {
          if (activeLayer) {
            setLastTransformDelta({
              rotation: activeLayer.transform.rotation,
              scaleX: activeLayer.transform.scaleX,
              scaleY: activeLayer.transform.scaleY,
            });
          }
          setFreeTransformActive(false);
          updateDocument((d) => ({ ...d }), 'Commit Transform');
        }}
        onCancelTransform={() => setFreeTransformActive(false)}
        cropPending={cropPending}
        onApplyCrop={handleApplyCrop}
        onCancelCrop={() =>
          setCropPending(activeDoc ? { x: 0, y: 0, width: activeDoc.width, height: activeDoc.height } : null)
        }
          onOpenSelectAndMask={() => {
          if (!activeDoc.selection) {
            setActiveModal({ type: 'color-range' });
          } else {
            updateDocument((d) => ({ ...d, selection: d.selection ? smoothSelection(d.selection, Math.max(2, toolOptions.feather || 4)) : null }), 'Select & Mask Smooth');
            notify('Smoothed selection boundary');
          }
        }}
        onPathCommand={handlePathCommand}
        onResetView={handleResetView}
        defaultTextStyle={defaultTextStyle}
        onChangeTextStyle={handleChangeTextStyle}
        onOpenWarpText={handleOpenWarpText}
        onOpenCharacterPanel={handleOpenCharacterPanel}
        isEditingText={isEditingText}
        onCommitTextEdit={handleCommitTextEdit}
        onCancelTextEdit={handleCancelTextEdit}
        onToggleFreeTransform={handleTriggerFreeTransform}
        alignReferenceMode={alignReferenceMode}
        onChangeAlignReferenceMode={setAlignReferenceMode}
        selectedLayerCount={(() => {
          const valid = selectedLayerIds.filter((id) => activeDoc.layers.some((l) => l.id === id));
          return activeLayer && valid.includes(activeLayer.id) ? valid.length : activeLayer ? 1 : 0;
        })()}
        onAlignLayer={(mode) => {
          if (!activeLayer) return;
          const validSelected = selectedLayerIds.filter((id) => activeDoc.layers.some((l) => l.id === id));
          const effectiveIds =
            validSelected.length > 0 && validSelected.includes(activeLayer.id) ? validSelected : [activeLayer.id];
          const res = alignLayersInDocument(activeDoc, mode, effectiveIds, alignReferenceMode);
          if (!res.changed) {
            if (res.notice) notify(res.notice);
            return;
          }
          const labelMap: Record<typeof mode, string> = {
            left: 'Align Left Edges',
            'center-h': 'Align Horizontal Centers',
            right: 'Align Right Edges',
            top: 'Align Top Edges',
            'center-v': 'Align Vertical Centers',
            bottom: 'Align Bottom Edges',
            'distribute-h': 'Distribute Horizontally',
            'distribute-v': 'Distribute Vertically',
          };
          updateDocument(() => res.doc, labelMap[mode]);
        }}
      />

      {/* Document Tabs Bar */}
      <div className="h-8 bg-[#181a1f] border-b border-[#2b2e36] px-2 flex items-center gap-1 overflow-x-auto shrink-0 select-none">
        {documents.map((d) => (
          <div
            key={d.id}
            onClick={() => setActiveDocId(d.id)}
            className={`h-6 px-2.5 rounded-t flex items-center gap-2 text-[11px] cursor-pointer border-t border-x transition-colors ${
              d.id === activeDoc.id
                ? 'bg-[#22252c] border-[#323640] text-white font-medium'
                : 'bg-[#15171b] border-transparent text-[#9ca3af] hover:text-white'
            }`}
          >
            <span className="truncate max-w-[160px]">
              {d.name}{d.dirty ? ' *' : ''}
            </span>
            <span className="font-mono text-[10px] opacity-60 tabular-nums">{Math.round(d.zoom * 100)}%</span>
            {documents.length > 1 && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setDeletedDocuments((prev) => [d, ...prev.filter((x) => x.id !== d.id)].slice(0, 12));
                  const rem = documents.filter((x) => x.id !== d.id);
                  setDocuments(rem);
                  if (activeDocId === d.id) setActiveDocId(rem[0].id);
                }}
                className="hover:text-red-400"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        ))}
        <button
          type="button"
          onClick={() => setActiveModal({ type: 'new', tab: 'custom' })}
          title="New Document"
          className="h-6 w-6 rounded flex items-center justify-center text-[#9ca3af] hover:text-white hover:bg-[#252830]"
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Main Workspace Split */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <LeftToolbar
          activeTool={activeTool}
          onSelectTool={setActiveTool}
          foregroundColor={foregroundColor}
          backgroundColor={backgroundColor}
          onSwapColors={() => {
            setForegroundColor(backgroundColor);
            setBackgroundColor(foregroundColor);
          }}
          onResetColors={() => {
            setForegroundColor('#000000');
            setBackgroundColor('#FFFFFF');
          }}
          onOpenColorPicker={() => {
            if (!visiblePanels.includes('color')) togglePanel('color');
          }}
          editingMask={Boolean(activeLayer?.editingMask)}
          hasActiveLayerMask={Boolean(activeLayer?.mask)}
          toolbarMode={preferences.general.compactToolbar ?? 'auto'}
          viewportHeight={viewportSize.height}
          onToggleEditMask={() =>
            activeLayer && updateLayer(activeLayer.id, (l) => ({ ...l, editingMask: !l.editingMask }))
          }
        />

        <CanvasWorkspace
          doc={activeDoc}
          nudgeRef={canvasNudgeRef}
          activeTool={activeTool}
          brush={brush}
          toolOptions={toolOptions}
          foregroundColor={foregroundColor}
          backgroundColor={backgroundColor}
          preferences={preferences}
          freeTransformActive={freeTransformActive}
          beforeAfter={beforeAfter}
          splitView={splitView}
          infoPanelOpen={visiblePanels.includes('info')}
          onUpdateDocument={updateDocument}
          onCommitPixelEdit={handleCommitPixelEdit}
          onEnsureEditableLayer={handleEnsureEditableLayer}
          onSampleColor={handleUserPickForegroundColor}
          onCursorMove={handleCursorMove}
          onCompositeReady={handleCompositeReady}
          cropPending={cropPending}
          onSetCropPending={setCropPending}
          onApplyCrop={handleApplyCrop}
          onUpdateToolOptions={(patch) => setToolOptions((o) => ({ ...o, ...patch }))}
          onDropFiles={(files) => handleOpenFiles(files, false)}
          defaultTextStyle={defaultTextStyle}
          textCommitSignal={textCommitSignal}
          onEditingTextChange={setIsEditingText}
          onContextAction={(cmd) => {
            if (cmd.startsWith('path:')) {
              handlePathCommand(
                cmd.slice(5) as
                  | 'create-vector-mask'
                  | 'delete-path'
                  | 'define-custom-shape'
                  | 'make-selection'
                  | 'fill-path'
                  | 'stroke-path'
                  | 'clipping-path'
                  | 'free-transform-points'
                  | 'copy-path'
                  | 'copy-complete-stroke'
                  | 'paste-path'
                  | 'paste-complete-stroke'
              );
              return;
            }
            if (cmd === 'free-transform') setFreeTransformActive(true);
            else if (cmd === 'rename-layer' && activeLayer) triggerInlineRename(activeLayer.id);
            else if (cmd === 'duplicate-layer' && activeLayer) handleDuplicateLayer(activeLayer.id);
            else if (cmd === 'layer-styles' && activeLayer) openLayerStylesModal(activeLayer.id, 'blending-options');
            else if (cmd === 'merge-down') handleMergeDown();
            else if (cmd === 'delete-layer' && activeLayer) handleDeleteLayer(activeLayer.id);
            else if (cmd === 'rasterize-layer' && activeLayer) {
              const raster = rasterizeLayerToBuffer(activeLayer, activeDoc.width, activeDoc.height, activeDoc.paths);
              updateLayer(activeLayer.id, (l) => ({ ...l, type: 'pixel', pixels: raster, transform: defaultTransform() }), 'Rasterize Layer');
            } else if (cmd === 'select-all') updateDocument((d) => ({ ...d, selection: createSelectAll(d.width, d.height) }));
            else if (cmd === 'deselect') updateDocument((d) => ({ ...d, selection: null }));
            else if (cmd === 'inverse-selection' && activeDoc.selection) updateDocument((d) => ({ ...d, selection: invertSelection(d.selection!) }));
            else if (cmd === 'content-aware-fill' && activeDoc.selection && activeLayer?.pixels) {
              const res = applyContentAwareFillSelection(activeLayer.pixels, activeDoc.selection);
              updateLayer(activeLayer.id, (l) => ({ ...l, pixels: res }), 'Content-Aware Fill');
            } else if (cmd === 'fill-dialog') setActiveModal({ type: 'fill' });
            else if (cmd === 'stroke-dialog') setActiveModal({ type: 'stroke' });
            else if (cmd === 'add-h-guide') {
              updateDocument((d) => ({ ...d, guides: [...d.guides, { id: `g_${Date.now()}`, orientation: 'horizontal', position: Math.round(d.height / 2) }] }));
            } else if (cmd === 'add-v-guide') {
              updateDocument((d) => ({ ...d, guides: [...d.guides, { id: `g_${Date.now()}`, orientation: 'vertical', position: Math.round(d.width / 2) }] }));
            }
          }}
        />

        <RightPanelDock
          doc={activeDoc}
          compositeCanvasRef={compositeCanvasRef}
          compositeVersion={compositeVersion}
          infoReadoutRef={infoReadoutRef}
          dockWidth={dockWidth}
          onChangeDockWidth={setDockWidth}
          viewportWidth={viewportSize.width}
          autoCollapseOnSmall={preferences.general.autoCollapseOnSmall ?? true}
          visiblePanels={visiblePanels}
          panelOrder={panelOrder}
          onReorderPanels={setPanelOrder}
          onTogglePanel={togglePanel}
          focusPropertiesToken={focusPropertiesToken}
          foregroundColor={foregroundColor}
          onChangeForegroundColor={handleUserPickForegroundColor}
          swatches={swatches}
          onAddSwatch={(hex) => {
            const next = Array.from(new Set([hex.toUpperCase(), ...swatches])).slice(0, 260);
            setSwatches(next);
            saveCustomSwatches(next);
          }}
          brush={brush}
          brushPresets={brushPresets}
          onSelectBrushPreset={(bp) => setBrush({ ...bp })}
          onChangeBrush={(patch) => setBrush((b) => ({ ...b, ...patch }))}
          onSaveCustomBrush={() => {
            const name = window.prompt('Custom Brush Name:', `${brush.name} Custom`);
            if (!name) return;
            const custom = { ...brush, id: `brush_${Date.now()}`, name };
            const next = [...brushPresets, custom];
            setBrushPresets(next);
            setBrush(custom);
            saveCustomBrushes(next);
          }}
          onImportBrushes={async (file) => {
            try {
              const parsed = JSON.parse(await file.text());
              if (Array.isArray(parsed)) {
                setBrushPresets(parsed);
                saveCustomBrushes(parsed);
                notify(`Imported ${parsed.length} brush presets`);
              }
            } catch {
              notify('Invalid brush preset JSON file', 'error');
            }
          }}
          onExportBrushes={() => {
            const blob = new Blob([JSON.stringify(brushPresets, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'photoshop_d_brushes.json';
            a.click();
            window.setTimeout(() => URL.revokeObjectURL(url), 1500);
          }}
          actions={actions}
          recordingAction={recordingAction}
          onStartRecordAction={() => {
            recordedStepsRef.current = [];
            setRecordingAction(true);
            notify('Action recording started');
          }}
          onStopRecordAction={() => {
            setRecordingAction(false);
            const name = window.prompt('Save Recorded Action As:', `Action ${actions.length + 1}`);
            if (name && recordedStepsRef.current.length > 0) {
              const next = [...actions, { id: `act_${Date.now()}`, name, steps: [...recordedStepsRef.current], createdAt: Date.now() }];
              setActions(next);
              saveActions(next);
            }
          }}
          onPlayAction={handlePlayAction}
          onOpenBatch={() => setActiveModal({ type: 'batch' })}
          selectedLayerIds={selectedLayerIds}
          onSelectLayer={(id, mods) => {
            if (mods?.shiftKey && activeDoc.activeLayerId) {
              const display = [...activeDoc.layers].reverse().map((l) => l.id);
              const a = display.indexOf(activeDoc.activeLayerId);
              const b = display.indexOf(id);
              if (a !== -1 && b !== -1) {
                const start = Math.min(a, b);
                const end = Math.max(a, b);
                setSelectedLayerIds(display.slice(start, end + 1));
                updateDocument((d) => ({ ...d, activeLayerId: id }));
                return;
              }
            }
            if (mods?.ctrlOrMetaKey) {
              const base = selectedLayerIds.length > 0 ? selectedLayerIds : activeDoc.activeLayerId ? [activeDoc.activeLayerId] : [];
              const exists = base.includes(id);
              const next = exists ? base.filter((x) => x !== id) : [...base, id];
              const finalIds = next.length > 0 ? next : [id];
              setSelectedLayerIds(finalIds);
              updateDocument((d) => ({ ...d, activeLayerId: finalIds[finalIds.length - 1] }));
              return;
            }
            setSelectedLayerIds([id]);
            updateDocument((d) => ({ ...d, activeLayerId: id }));
          }}
          onUpdateLayer={updateLayer}
          renameLayerSignal={renameLayerSignal}
          onAddLayer={handleAddLayer}
          onDeleteLayer={handleDeleteLayer}
          onDuplicateLayer={handleDuplicateLayer}
          onMoveLayerOrder={handleMoveLayerOrder}
          onReorderLayers={handleReorderLayers}
          onAddMask={(id, invert) => handleAddLayerMask(id, Boolean(invert))}
          onOpenLayerStyles={(id, tab) => openLayerStylesModal(id, tab)}
          onCopyLayerStyle={(id) => {
            const target = activeDoc.layers.find((l) => l.id === id);
            if (!target) return;
            setCopiedLayerStyle(JSON.parse(JSON.stringify(target.styles)));
            notify('Copied Layer Style');
          }}
          onPasteLayerStyle={(id) => {
            if (!copiedLayerStyle) return;
            updateLayer(id, (l) => ({ ...l, styles: JSON.parse(JSON.stringify(copiedLayerStyle)) }), 'Paste Layer Style');
          }}
          onClearLayerStyles={(id) => updateLayer(id, (l) => ({ ...l, styles: {} }), 'Clear Layer Styles')}
          hasCopiedLayerStyle={Boolean(copiedLayerStyle)}
          onLayerContextCommand={(layerId, cmd) => {
            const target = activeDoc.layers.find((l) => l.id === layerId);
            if (!target) return;
            if (cmd === 'duplicate') handleDuplicateLayer(layerId);
            else if (cmd === 'delete') handleDeleteLayer(layerId);
            else if (cmd === 'clip') updateLayer(layerId, (l) => ({ ...l, clippingMask: !l.clippingMask }), 'Toggle Clipping Mask');
            else if (cmd === 'merge-down') handleMergeDown();
            else if (cmd === 'flatten') handleFlattenImage();
            else if (cmd === 'smart' && target.pixels) {
              updateLayer(layerId, (l) => ({
                ...l,
                type: 'smart',
                smartSource: { originalName: l.name, pixels: clonePixelBuffer(l.pixels!), linked: false },
              }), 'Convert to Smart Object');
            } else if (cmd === 'vector-mask') {
              updateLayer(
                layerId,
                (l) => {
                  if (l.vectorMask) {
                    return { ...l, vectorMaskEnabled: l.vectorMaskEnabled === false };
                  }
                  const padX = Math.round(activeDoc.width * 0.12);
                  const padY = Math.round(activeDoc.height * 0.12);
                  return {
                    ...l,
                    vectorMask: [
                      { x: padX, y: padY, inX: padX, inY: padY, outX: padX, outY: padY },
                      { x: activeDoc.width - padX, y: padY, inX: activeDoc.width - padX, inY: padY, outX: activeDoc.width - padX, outY: padY },
                      { x: activeDoc.width - padX, y: activeDoc.height - padY, inX: activeDoc.width - padX, inY: activeDoc.height - padY, outX: activeDoc.width - padX, outY: activeDoc.height - padY },
                      { x: padX, y: activeDoc.height - padY, inX: padX, inY: activeDoc.height - padY, outX: padX, outY: activeDoc.height - padY },
                    ],
                    vectorMaskClosed: true,
                    vectorMaskEnabled: true,
                    vectorMaskFeather: 0,
                    vectorMaskInverted: false,
                  };
                },
                'Toggle Vector Mask'
              );
            } else if (cmd === 'rasterize') {
              const raster = rasterizeLayerToBuffer(target, activeDoc.width, activeDoc.height, activeDoc.paths);
              updateLayer(layerId, (l) => ({ ...l, type: 'pixel', pixels: raster, transform: defaultTransform() }), 'Rasterize Layer');
            }
          }}
          onJumpHistory={handleJumpHistory}
          onTakeSnapshot={() => updateDocument((d) => ({ ...d }), `Snapshot (${new Date().toLocaleTimeString()})`)}
          onUpdateDoc={updateDocument}
          onConvertPathToSelection={(pathId) => {
            const path = activeDoc.paths.find((p) => p.id === pathId);
            if (!path || path.points.length < 3) return;
            import('./engine/selection').then(({ createPolygonSelection }) => {
              const sel = createPolygonSelection(activeDoc.width, activeDoc.height, path.points);
              updateDocument((d) => ({ ...d, selection: sel }), 'Path to Selection');
            });
          }}
          defaultTextStyle={defaultTextStyle}
          onChangeTextStyle={handleChangeTextStyle}
          onOpenWarpText={handleOpenWarpText}
        />
      </div>

      {/* Bottom Status Bar */}
      <footer className="h-7 bg-[#1b1d22] border-t border-[#2b2e36] px-2 sm:px-3 flex items-center justify-between gap-2 text-[10.5px] sm:text-[11px] text-[#9ca3af] shrink-0 select-none overflow-x-auto scrollbar-none">
        <div className="flex items-center gap-2 sm:gap-4 shrink-0">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => updateDocument((d) => ({ ...d, zoom: Math.max(computeDynamicMinZoom(d.width, d.height), d.zoom * 0.8) }))}
              className="hover:text-white"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="font-mono tabular-nums text-[#e5e7eb] w-14 text-center">{formatZoomPct(activeDoc.zoom)}</span>
            <button type="button" onClick={() => updateDocument((d) => ({ ...d, zoom: Math.min(MAX_ZOOM, d.zoom * 1.25) }))} className="hover:text-white">
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <button type="button" onClick={() => updateDocument((d) => ({ ...d, zoom: computeFitZoom(d.width, d.height, 'contain'), panX: 0, panY: 0, rotation: 0 }))} title="Fit Page to Screen (Ctrl+0)" className="hover:text-white ml-1">
              <Maximize2 className="w-3 h-3" />
            </button>
          </div>
          <button
            type="button"
            onClick={() => setActiveModal({ type: 'large-format-config' })}
            title="Open Large-Format Document & Virtual Canvas Configuration"
            className="hidden md:inline font-mono tabular-nums whitespace-nowrap hover:text-white cursor-pointer"
          >
            Doc:{' '}
            {preferences.guidesAndGrids.units === 'in' || preferences.guidesAndGrids.units === 'cm' || preferences.guidesAndGrids.units === 'ft'
              ? `${fromPixels(activeDoc.width, preferences.guidesAndGrids.units, activeDoc.dpi)} × ${fromPixels(activeDoc.height, preferences.guidesAndGrids.units, activeDoc.dpi)} ${preferences.guidesAndGrids.units}`
              : `${activeDoc.width.toLocaleString()} × ${activeDoc.height.toLocaleString()} px`}{' '}
            {Math.max(activeDoc.width, activeDoc.height) > 4096
              ? `(${formatPhysicalDimensions(activeDoc.width, activeDoc.height, activeDoc.dpi).split(' (')[0]}) `
              : ''}
            · {activeDoc.dpi} ppi · {activeDoc.colorMode} ({preferences.colorManagement?.workingSpace ?? activeDoc.colorProfile})
            {activeDoc.softProofing ? ' (Proofing)' : ''}
          </button>
        </div>

        <div className="flex items-center gap-2 sm:gap-4 font-mono tabular-nums shrink-0">
          <button
            type="button"
            onClick={() => setActiveModal({ type: 'preferences' })}
            title="Screen Fit & Laptop/PC Scale Settings (Ctrl+K)"
            className="px-1.5 py-0.5 rounded bg-[#252830] hover:bg-[#323642] border border-[#323640] text-[10px] text-[#cbd5e1] hover:text-white whitespace-nowrap"
          >
            Fit: {(preferences.general.screenFitMode ?? 'auto') === 'auto' ? `Auto ${Math.round(effectiveUiScale * 100)}%` : `${Math.round(effectiveUiScale * 100)}%`}
          </button>
          <span ref={footerCoordsRef} className="whitespace-nowrap">X: 0  Y: 0</span>
          <span className="hidden sm:inline whitespace-nowrap">Layers: {activeDoc.layers.length}</span>
          {(() => {
            const running = bgTasks.filter((t) => t.status === 'running');
            const topTask = running[0];
            return (
              <button
                type="button"
                onClick={() => setActiveModal({ type: 'performance-monitor' })}
                title="Open Performance Monitor & Background Task Manager"
                className={`px-1.5 py-0.5 rounded border text-[10px] whitespace-nowrap cursor-pointer ${
                  topTask
                    ? 'bg-sky-950/60 border-sky-700/70 text-sky-200'
                    : 'bg-[#252830] hover:bg-[#323642] border-[#323640] text-[#cbd5e1]'
                }`}
              >
                {topTask ? `Tasks: ${running.length} (${topTask.progress}%)` : 'Tasks & Perf'}
              </button>
            );
          })()}
          <button
            type="button"
            onClick={() => setActiveModal({ type: 'cloud-storage' })}
            title="Open Cloud Projects & Storage"
            className={`px-1.5 py-0.5 rounded border text-[10px] whitespace-nowrap cursor-pointer ${
              cloudConn.state === 'connected'
                ? 'bg-emerald-950/50 border-emerald-700/60 text-emerald-300'
                : 'bg-amber-950/40 border-amber-700/50 text-amber-300'
            }`}
          >
            Cloud: {cloudConn.state === 'connected' ? `Live${cloudConn.rttMs ? ` ${cloudConn.rttMs}ms` : ''}` : 'Offline'}
            {cloudConn.pendingCount > 0 ? ` (${cloudConn.pendingCount})` : ''}
          </button>
          <span className="hidden lg:inline whitespace-nowrap">{activeDoc.dirty ? 'Modified · Autosave active' : 'Saved'}</span>
        </div>
      </footer>
        </>
      ))}

      {licenseValid && (
        <>
          {/* Toast Notification */}
          {toast && (
            <div
              className={`fixed bottom-10 right-4 z-50 px-3.5 py-2 rounded-md shadow-xl border text-[12px] flex items-center gap-2 ${
                toast.kind === 'error'
                  ? 'bg-red-950/95 border-red-700 text-red-100'
                  : 'bg-[#1f222a]/95 border-[#3b82f6]/60 text-white'
              }`}
            >
              {toast.kind === 'error' ? <AlertTriangle className="w-4 h-4 text-red-400" /> : <CheckCircle2 className="w-4 h-4 text-emerald-400" />}
              <span>{toast.message}</span>
            </div>
          )}

          {/* Active Modals */}
          {activeModal?.type === 'new' && (
        <NewProjectModal
          initialTab={activeModal.tab}
          prefs={preferences}
          onUpdatePrefs={(next) => {
            setPreferences(next);
            savePreferences(next);
          }}
          onClose={() => setActiveModal(null)}
          onCreateBlank={(name, w, h, dpi, bg, colorMode, colorProfile, lfOverride) => {
            const doc = createDocumentFromDimensions(name, w, h, dpi, bg, undefined, colorMode, colorProfile);
            if (lfOverride) {
              doc.largeFormatConfig = {
                maxPhysicalFeet: lfOverride.maxPhysicalFeet,
                maxVirtualPx: lfOverride.maxVirtualPx,
                virtualCanvasEnabled: lfOverride.virtualCanvasEnabled,
                tiledRenderingEnabled: lfOverride.tiledRenderingEnabled,
                resolutionMode: 'preserve-quality',
              };
            }
            doc.zoom = computeFitZoom(doc.width, doc.height);
            setDocuments((prev) => [...prev, doc]);
            setActiveDocId(doc.id);
            setShowHome(false);
          }}
          onCreateTemplate={(tpl: DesignTemplate) => {
            const doc = createDocumentFromDimensions(tpl.name, tpl.width, tpl.height, tpl.dpi, 'transparent', tpl.buildLayers());
            doc.zoom = computeFitZoom(doc.width, doc.height);
            setDocuments((prev) => [...prev, doc]);
            setActiveDocId(doc.id);
            setShowHome(false);
          }}
        />
      )}

      {activeModal?.type === 'save-as' && (
        <SaveAsModal
          doc={activeDoc}
          initialAsCopy={Boolean(activeModal.asCopy)}
          onSaveAs={handleSaveAsExecute}
          onClose={() => setActiveModal(null)}
        />
      )}

      {activeModal?.type === 'export' && (
        <ExportModal
          doc={activeDoc}
          defaultQuality={preferences.fileHandling.defaultExportQuality}
          prefs={preferences}
          onUpdatePrefs={(next) => {
            setPreferences(next);
            savePreferences(next);
          }}
          onExport={handleExportFormat}
          onOpenLargeFormatConfig={() => setActiveModal({ type: 'large-format-config' })}
          onClose={() => setActiveModal(null)}
        />
      )}

      {activeModal?.type === 'large-format-config' && (
        <LargeFormatConfigModal
          doc={activeDoc}
          prefs={preferences}
          onUpdatePrefs={(next) => {
            setPreferences(next);
            savePreferences(next);
          }}
          onApplyDocumentResolution={({ widthPx, heightPx, dpi, scaleMode, resample, algorithm }) => {
            handleResizeDocument(widthPx, heightPx, resample, dpi, algorithm);
            updateDocument((d) => ({
              ...d,
              largeFormatConfig: {
                ...(d.largeFormatConfig ?? {
                  maxPhysicalFeet: preferences.performance.maxPhysicalFeet ?? 100,
                  maxVirtualPx: preferences.performance.maxVirtualPx ?? 360_000,
                  virtualCanvasEnabled: preferences.performance.enableVirtualCanvas !== false,
                  tiledRenderingEnabled: preferences.performance.enableTiledRendering !== false,
                }),
                resolutionMode: scaleMode,
              },
            }));
          }}
          onTriggerExport={({ format, quality, strategy, optimizedDpi, useServerSession, resumeSessionId, maxTileDim, preferStreaming }) => {
            void handleExportFormat(format, quality, {
              strategy,
              optimizedDpi,
              useServerSession,
              resumeSessionId,
              maxTileDim,
              preferStreaming,
            });
          }}
          onClose={() => setActiveModal(null)}
        />
      )}

      {activeModal?.type === 'framework-border' && (
        <FrameworkBorderModal
          doc={activeDoc}
          onApply={(border) => {
            updateDocument((d) => ({ ...d, frameworkBorder: border }), border.enabled ? 'Apply Framework Border' : 'Remove Framework Border');
            notify(border.enabled ? `Applied ${border.type} framework border.` : 'Framework border removed.');
          }}
          onClose={() => setActiveModal(null)}
        />
      )}

      {activeModal?.type === 'document-settings' && (
        <DocumentSettingsModal
          activeDoc={activeDoc}
          prefs={preferences}
          onUpdatePrefs={(next) => {
            setPreferences(next);
            savePreferences(next);
          }}
          onCreateDocument={({ name, widthPx, heightPx, dpi, colorMode, background, printProduction }) => {
            const doc = createDocumentFromDimensions(name, widthPx, heightPx, dpi, background, undefined, colorMode);
            doc.printProduction = printProduction;
            doc.largeFormatConfig = {
              maxPhysicalFeet: 100,
              maxVirtualPx: Math.max(720_000, widthPx, heightPx),
              virtualCanvasEnabled: true,
              tiledRenderingEnabled: true,
              resolutionMode: 'preserve-quality',
            };
            doc.zoom = computeFitZoom(doc.width, doc.height);
            setDocuments((prev) => [...prev, doc]);
            setActiveDocId(doc.id);
            setShowHome(false);
            notify(`Created ${name} (${widthPx.toLocaleString()} × ${heightPx.toLocaleString()} px @ ${dpi} DPI · ${colorMode}).`);
          }}
          onApplyToActive={({ widthPx, heightPx, dpi, colorMode, printProduction, softProofing }) => {
            updateDocument(
              (d) => ({
                ...d,
                width: widthPx,
                height: heightPx,
                dpi,
                colorMode,
                printProduction,
                softProofing,
                largeFormatConfig: {
                  ...(d.largeFormatConfig ?? {
                    virtualCanvasEnabled: true,
                    tiledRenderingEnabled: true,
                    maxPhysicalFeet: 100,
                    maxVirtualPx: 720_000,
                    resolutionMode: 'preserve-quality',
                  }),
                  maxVirtualPx: Math.max(720_000, widthPx, heightPx),
                },
              }),
              'Update Document Settings'
            );
            notify(`Updated document settings (${widthPx.toLocaleString()} × ${heightPx.toLocaleString()} px @ ${dpi} DPI · ${colorMode}).`);
          }}
          onOpenPrintExport={() => setActiveModal({ type: 'export' })}
          onClose={() => setActiveModal(null)}
        />
      )}

      {activeModal?.type === 'preferences' && (
        <PreferencesModal
          prefs={preferences}
          onSave={(next) => {
            setPreferences(next);
            savePreferences(next);
            setToolOptions((o) => ({ ...o, tolerance: next.tools.selectionTolerance }));
            notify('Preferences saved');
          }}
          onOpenPerformanceMonitor={() => setActiveModal({ type: 'performance-monitor' })}
          onOpenCloudStorage={() => setActiveModal({ type: 'cloud-storage' })}
          onClose={() => setActiveModal(null)}
        />
      )}

      {activeModal?.type === 'performance-monitor' && (
        <PerformanceMonitorModal doc={activeDoc} onClose={() => setActiveModal(null)} />
      )}

      {tiledExportProgress && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-10 right-4 z-50 bg-[#1b1d23] border border-[#323640] rounded-lg shadow-2xl p-3.5 w-80 text-[12px] text-[#e5e7eb] space-y-2"
        >
          <div className="flex items-center justify-between">
            <span className="font-semibold text-white">Tiled Strip Export</span>
            <span className="font-mono text-sky-300">{tiledExportProgress.pct}%</span>
          </div>
          <div className="text-[11px] text-[#9ca3af] truncate">{tiledExportProgress.label}</div>
          <div className="h-2 w-full rounded bg-[#252830] overflow-hidden">
            <svg className="w-full h-full block" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
              <rect x="0" y="0" width={Math.max(2, Math.min(100, tiledExportProgress.pct))} height="8" fill="#3b82f6" />
            </svg>
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => {
                tiledExportCancelRef.current = true;
              }}
              className="px-2.5 py-1 rounded bg-[#2c303a] hover:bg-[#3a3f4c] text-[11px] text-white cursor-pointer"
            >
              Cancel Export
            </button>
          </div>
        </div>
      )}

      {activeModal?.type === 'cloud-storage' && (
        <CloudStorageModal
          doc={activeDoc}
          onClose={() => setActiveModal(null)}
          onOpenCloudProject={(proj: CloudProjectSummary & { layers: Array<Record<string, unknown>> }) => {
            const restored = createDocumentFromDimensions(
              proj.name,
              proj.width,
              proj.height,
              proj.dpi,
              'white',
              undefined,
              (proj.colorMode === 'CMYK' || proj.colorMode === 'Grayscale' ? proj.colorMode : 'RGB')
            );
            restored.id = proj.id;
            if (Array.isArray(proj.layers) && proj.layers.length > 0) {
              const cloudLayers: Layer[] = proj.layers.map((raw, idx) => {
                const t = (raw.transform as Record<string, unknown>) || {};
                const shape = raw.shape as Layer['shape'];
                const text = raw.text as Layer['text'];
                const fill = raw.fill as Layer['fill'];
                return {
                  id: String(raw.id || `layer_${idx}`),
                  name: String(raw.name || `Layer ${idx + 1}`),
                  type: (['pixel', 'shape', 'text', 'fill', 'group', 'smart', 'adjustment'].includes(String(raw.type))
                    ? String(raw.type)
                    : 'pixel') as Layer['type'],
                  visible: raw.visible !== false,
                  opacity: Number(raw.opacity ?? 100),
                  fillOpacity: Number(raw.fillOpacity ?? 100),
                  blendMode: String(raw.blendMode || 'normal') as BlendMode,
                  transform: {
                    x: Number(t.x ?? 0),
                    y: Number(t.y ?? 0),
                    scaleX: Number(t.scaleX ?? 1),
                    scaleY: Number(t.scaleY ?? 1),
                    rotation: Number(t.rotation ?? 0),
                    skewX: Number(t.skewX ?? 0),
                    skewY: Number(t.skewY ?? 0),
                    flipH: Boolean(t.flipH),
                    flipV: Boolean(t.flipV),
                  },
                  styles: (raw.styles as LayerStyles) ?? {},
                  parentId: raw.parentId ? String(raw.parentId) : null,
                  shape: shape ?? undefined,
                  text: text ?? undefined,
                  fill: fill ?? undefined,
                  locked: Boolean(raw.locked),
                  lockedPosition: Boolean(raw.lockedPosition),
                  clippingMask: Boolean(raw.clippingMask),
                };
              });
              // Keep base background if cloud project had only vector/shape layers
              restored.layers = cloudLayers;
              restored.activeLayerId = cloudLayers[cloudLayers.length - 1].id;
            }
            setDocuments((prev) => [...prev.filter((d) => d.id !== restored.id), restored]);
            setActiveDocId(restored.id);
            setShowHome(false);
            notify(`Opened cloud project "${proj.name}" v${proj.version}`);
          }}
        />
      )}

      {activeModal?.type === 'verification-matrix' && (
        <VerificationMatrixModal onClose={() => setActiveModal(null)} />
      )}

      {activeModal?.type === 'batch' && (
        <BatchModal actions={actions} onClose={() => setActiveModal(null)} />
      )}

      {activeModal?.type === 'filter' && studioSnapshot && studioSnapshot.key === studioPreviewKey && (
        <FilterModal
          filterId={activeModal.filterId}
          source={studioSnapshot.source}
          onLivePreview={handleLiveStudioPreview}
          onClose={handleCancelStudioModal}
          onApply={(res, fParams) => {
            if (recordingAction) {
              recordedStepsRef.current.push({ id: `step_${Date.now()}`, command: 'filter', params: fParams as unknown as Record<string, unknown> });
            }
            handleApplyStudioModal(res, `Filter: ${activeModal.filterId}`);
          }}
        />
      )}

      {activeModal?.type === 'liquify' && studioSnapshot && studioSnapshot.key === studioPreviewKey && (
        <LiquifyModal
          source={studioSnapshot.source}
          onClose={handleCancelStudioModal}
          onApply={(res) => {
            handleApplyStudioModal(res, 'Liquify Warp');
          }}
        />
      )}

      {activeModal?.type === 'camera-raw' && studioSnapshot && studioSnapshot.key === studioPreviewKey && (
        <CameraRawModal
          source={studioSnapshot.source}
          onLivePreview={handleLiveStudioPreview}
          onClose={handleCancelStudioModal}
          onApply={(res) => {
            handleApplyStudioModal(res, 'Camera RAW Grade');
          }}
        />
      )}

      {activeModal?.type === 'portrait' && studioSnapshot && studioSnapshot.key === studioPreviewKey && (
        <PortraitRetouchModal
          source={studioSnapshot.source}
          onLivePreview={handleLiveStudioPreview}
          onClose={handleCancelStudioModal}
          onApply={(res) => {
            handleApplyStudioModal(res, 'Portrait Retouch');
          }}
        />
      )}

      {activeModal?.type === 'layer-styles' && activeDoc.layers.find((l) => l.id === activeModal.layerId) && (
        <LayerStyleModal
          layer={activeDoc.layers.find((l) => l.id === activeModal.layerId)!}
          initialTab={activeModal.tab}
          pickedColorSignal={styleColorPickSignal}
          onLivePreview={handleLivePreviewLayerStyles}
          onCancel={() => {
            const snap = layerStyleSnapshotRef.current;
            if (snap && snap.layerId === activeModal.layerId) {
              updateLayer(activeModal.layerId, (l) => ({
                ...l,
                styles: snap.styles,
                blendMode: snap.blendMode,
                opacity: snap.opacity,
                fillOpacity: snap.fillOpacity,
              }));
            }
            layerStyleSnapshotRef.current = null;
            setActiveModal(null);
          }}
          onSave={(patch) => {
            layerStyleSnapshotRef.current = null;
            updateLayer(
              activeModal.layerId,
              (l) => ({
                ...l,
                styles: patch.styles,
                blendMode: patch.blendMode,
                opacity: patch.opacity,
                fillOpacity: patch.fillOpacity,
              }),
              'Layer Style'
            );
            setActiveModal(null);
          }}
        />
      )}

      {activeModal?.type === 'ai' && (
        <AiStudioModal
          doc={activeDoc}
          onClose={() => setActiveModal(null)}
          onApplySelection={(x, y, w, h, label) => {
            import('./engine/selection').then(({ createRectSelection }) => {
              const sel = createRectSelection(activeDoc.width, activeDoc.height, x, y, w, h);
              updateDocument((d) => ({ ...d, selection: sel }), `AI Select: ${label}`);
            });
          }}
          onApplyAdjustmentLayer={(name, params) => {
            const id = `layer_ai_adj_${Date.now()}`;
            const layer: Layer = {
              id,
              name,
              type: 'adjustment',
              visible: true,
              locked: false,
              opacity: 100,
              fillOpacity: 100,
              blendMode: 'normal',
              parentId: null,
              clippingMask: false,
              transform: defaultTransform(),
              adjustment: params,
              styles: {},
            };
            updateDocument((d) => ({ ...d, layers: [...d.layers, layer], activeLayerId: id }), name);
          }}
          onAddPixelLayerFromUrl={(name, dataUrl) => {
            const img = new Image();
            img.onload = () => {
              const canvas = document.createElement('canvas');
              canvas.width = img.width;
              canvas.height = img.height;
              const ctx = canvas.getContext('2d');
              if (!ctx) return;
              ctx.drawImage(img, 0, 0);
              const id = `layer_ai_pixel_${Date.now()}`;
              const newLayer: Layer = {
                id,
                name,
                type: 'pixel',
                visible: true,
                locked: false,
                opacity: 100,
                fillOpacity: 100,
                blendMode: 'normal',
                parentId: null,
                clippingMask: false,
                transform: {
                  ...defaultTransform(),
                  x: Math.round((activeDoc.width - img.width) / 2),
                  y: Math.round((activeDoc.height - img.height) / 2),
                },
                pixels: {
                  data: ctx.getImageData(0, 0, img.width, img.height).data,
                  width: img.width,
                  height: img.height,
                },
                styles: {},
              };
              updateDocument((d) => ({
                ...d,
                layers: [...d.layers, newLayer],
                activeLayerId: id,
              }), `AI Pixel Layer: ${name}`);
              notify(`Created layer: ${name}`);
            };
            img.src = dataUrl;
          }}
        />
      )}

      {(activeModal?.type === 'image-size' || activeModal?.type === 'canvas-size') && (() => {
        const isImageSize = activeModal.type === 'image-size';
        const parsedDpiRaw = Number(sizeDpiInput);
        const effDpi = Number.isFinite(parsedDpiRaw) && parsedDpiRaw >= 1 ? Math.min(MAX_SUPPORTED_DPI, Math.round(parsedDpiRaw)) : Math.min(MAX_SUPPORTED_DPI, activeDoc.dpi);
        const parsedW = Number(sizeInputW);
        const parsedH = Number(sizeInputH);
        const safeW = Number.isFinite(parsedW) && parsedW > 0 ? parsedW : 1;
        const safeH = Number.isFinite(parsedH) && parsedH > 0 ? parsedH : 1;
        const safeMaxVirtual =
          preferences.performance.enableVirtualCanvas !== false
            ? MAX_VIRTUAL_CANVAS_DIMENSION_PX
            : preferences.performance.maxVirtualPx ?? 360_000;
        const pxW =
          isImageSize && !sizeResample
            ? activeDoc.width
            : Math.max(16, Math.min(safeMaxVirtual, Math.round(toPixels(safeW, sizeUnit, effDpi))));
        const pxH =
          isImageSize && !sizeResample
            ? activeDoc.height
            : Math.max(16, Math.min(safeMaxVirtual, Math.round(toPixels(safeH, sizeUnit, effDpi))));
        const aspect = activeDoc.width / Math.max(1, activeDoc.height);

        const handleUnitChange = (nextU: DimensionUnit) => {
          const curW = Number.isFinite(parsedW) && parsedW > 0 ? parsedW : fromPixels(activeDoc.width, sizeUnit, effDpi);
          const curH = Number.isFinite(parsedH) && parsedH > 0 ? parsedH : fromPixels(activeDoc.height, sizeUnit, effDpi);
          setSizeInputW(String(convertUnitValue(curW, sizeUnit, nextU, effDpi)));
          setSizeInputH(String(convertUnitValue(curH, sizeUnit, nextU, effDpi)));
          setSizeUnit(nextU);
        };

        return (
          <DraggableModalShell>
            {({ windowRef, dragging, resetPosition, headerProps }) => (
              <div ref={windowRef} className="bg-[#1c1e24] border border-[#323640] rounded-lg overflow-hidden w-[420px] text-[12px] shadow-2xl">
                <div
                  {...headerProps}
                  className={`px-4 py-2.5 bg-[#22252c] border-b border-[#2f333d] flex items-center justify-between select-none ${
                    dragging ? 'cursor-grabbing' : 'cursor-grab'
                  }`}
                >
                  <h3 className="font-semibold text-[13px]">{isImageSize ? 'Image Size' : 'Canvas Size'}</h3>
                  <div className="flex items-center gap-1.5">
                    <DragGripIndicator onReset={resetPosition} />
                    <button type="button" onClick={() => setActiveModal(null)} className="text-[#9ca3af] hover:text-white"><X className="w-4 h-4" /></button>
                  </div>
                </div>
                <div className="p-4 space-y-3">
                  <div className="text-[11px] font-mono tabular-nums text-[#9ca3af] bg-[#14161a] border border-[#2c303a] rounded px-2.5 py-1.5 flex items-center justify-between">
                    <span>Dimensions: {pxW} × {pxH} px</span>
                    <span>{(pxW / effDpi).toFixed(2)} × {(pxH / effDpi).toFixed(2)} in</span>
                  </div>

                  <label className="block space-y-1">
                    <span className="text-[#cbd5e1]">Units (Pixel, Inch, Feet, Centimeter, Millimeter)</span>
                    <select
                      value={sizeUnit}
                      onChange={(e) => handleUnitChange(e.target.value as DimensionUnit)}
                      className="w-full bg-[#14161a] border border-[#323640] rounded px-2 py-1.5 text-white"
                    >
                      {DIMENSION_UNITS.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.label} ({u.short})
                        </option>
                      ))}
                    </select>
                  </label>

                  <div className="grid grid-cols-[1fr_auto_1fr] gap-2 items-end">
                    <label className="block space-y-1">
                      <span className="text-[#cbd5e1]">Width ({sizeUnit})</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={sizeInputW}
                        onChange={(e) => {
                          const cleaned = e.target.value.replace(/[^0-9.]/g, '');
                          const dotParts = cleaned.split('.');
                          const val = dotParts.length > 2 ? `${dotParts[0]}.${dotParts.slice(1).join('')}` : cleaned;
                          setSizeInputW(val);
                          const num = Number(val);
                          if (sizeConstrain && val !== '' && Number.isFinite(num) && num > 0) {
                            const nextH = num / aspect;
                            setSizeInputH(sizeUnit === 'px' ? String(Math.max(1, Math.round(nextH))) : String(Number(nextH.toFixed(3))));
                          }
                        }}
                        className="w-full bg-[#14161a] border border-[#323640] focus:border-[#3b82f6] rounded px-2 py-1.5 font-mono tabular-nums text-white outline-none"
                      />
                    </label>

                    <button
                      type="button"
                      onClick={() => setSizeConstrain((c) => !c)}
                      title={sizeConstrain ? 'Aspect Ratio Locked (Click to unlock)' : 'Aspect Ratio Unlocked (Click to lock)'}
                      className={`px-2 py-1.5 rounded border text-[11px] font-mono ${
                        sizeConstrain
                          ? 'bg-[#2563eb]/20 border-[#3b82f6] text-[#93c5fd]'
                          : 'bg-[#14161a] border-[#323640] text-[#9ca3af]'
                      }`}
                    >
                      {sizeConstrain ? 'Link' : 'Free'}
                    </button>

                    <label className="block space-y-1">
                      <span className="text-[#cbd5e1]">Height ({sizeUnit})</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={sizeInputH}
                        onChange={(e) => {
                          const cleaned = e.target.value.replace(/[^0-9.]/g, '');
                          const dotParts = cleaned.split('.');
                          const val = dotParts.length > 2 ? `${dotParts[0]}.${dotParts.slice(1).join('')}` : cleaned;
                          setSizeInputH(val);
                          const num = Number(val);
                          if (sizeConstrain && val !== '' && Number.isFinite(num) && num > 0) {
                            const nextW = num * aspect;
                            setSizeInputW(sizeUnit === 'px' ? String(Math.max(1, Math.round(nextW))) : String(Number(nextW.toFixed(3))));
                          }
                        }}
                        className="w-full bg-[#14161a] border border-[#323640] focus:border-[#3b82f6] rounded px-2 py-1.5 font-mono tabular-nums text-white outline-none"
                      />
                    </label>
                  </div>

                  <div className="space-y-1.5">
                    <div className="space-y-1.5">
                      <label className="block space-y-1">
                        <span className="text-[#cbd5e1]">Resolution (DPI / PPI, Max {MAX_SUPPORTED_DPI})</span>
                        <input
                          type="text"
                          inputMode="numeric"
                          value={sizeDpiInput}
                          onChange={(e) => {
                            const raw = e.target.value.replace(/[^0-9]/g, '');
                            const clampedStr = raw !== '' && Number(raw) > MAX_SUPPORTED_DPI ? String(MAX_SUPPORTED_DPI) : raw;
                            setSizeDpiInput(clampedStr);
                            const nextDpi = Number(clampedStr);
                            if (isImageSize && !sizeResample && clampedStr !== '' && Number.isFinite(nextDpi) && nextDpi >= 1) {
                              setSizeInputW(String(fromPixels(activeDoc.width, sizeUnit, nextDpi)));
                              setSizeInputH(String(fromPixels(activeDoc.height, sizeUnit, nextDpi)));
                            }
                          }}
                          className="w-full bg-[#14161a] border border-[#323640] focus:border-[#3b82f6] rounded px-2 py-1.5 font-mono tabular-nums text-white outline-none"
                        />
                      </label>
                      <div className="flex flex-wrap items-center gap-1">
                        {SELECTABLE_DPI_PRESETS.map((presetDpi) => (
                          <button
                            key={presetDpi}
                            type="button"
                            onClick={() => {
                              setSizeDpiInput(String(presetDpi));
                              if (isImageSize && !sizeResample) {
                                setSizeInputW(String(fromPixels(activeDoc.width, sizeUnit, presetDpi)));
                                setSizeInputH(String(fromPixels(activeDoc.height, sizeUnit, presetDpi)));
                              }
                            }}
                            className={`px-2 py-1 rounded border font-mono text-[10px] ${
                              effDpi === presetDpi
                                ? 'bg-[#2563eb] border-[#3b82f6] text-white'
                                : 'bg-[#14161a] border-[#323640] text-[#9ca3af] hover:text-white'
                            }`}
                          >
                            {presetDpi} DPI
                          </button>
                        ))}
                        {isImageSize && (
                          <button
                            type="button"
                            onClick={() => {
                              setSizeDpiInput(String(MAX_SUPPORTED_DPI));
                              if (!sizeResample) {
                                setSizeInputW(String(fromPixels(activeDoc.width, sizeUnit, MAX_SUPPORTED_DPI)));
                                setSizeInputH(String(fromPixels(activeDoc.height, sizeUnit, MAX_SUPPORTED_DPI)));
                              }
                            }}
                            className="px-2 py-1 rounded border bg-emerald-700/80 hover:bg-emerald-600 border-emerald-500/70 text-white font-medium text-[10px]"
                          >
                            Apply Recommended 300 DPI
                          </button>
                        )}
                      </div>
                    </div>

                    {isImageSize && (
                      <div className="space-y-2 pt-1">
                        <label className="flex items-center gap-2 text-[11px] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={sizeResample}
                            onChange={(e) => setSizeResample(e.target.checked)}
                            className="accent-[#3b82f6]"
                          />
                          <span>Resample Image Pixels (Uncheck to change print resolution only)</span>
                        </label>
                        {sizeResample && (
                          <label className="block space-y-1">
                            <span className="text-[#cbd5e1] text-[11px]">Resampling Algorithm</span>
                            <select
                              value={sizeResamplingAlgo}
                              onChange={(e) => setSizeResamplingAlgo(e.target.value as ResamplingAlgorithm)}
                              className="w-full bg-[#14161a] border border-[#323640] rounded px-2 py-1.5 text-[11px] text-white"
                            >
                              {RESAMPLING_ALGORITHMS.map((alg) => (
                                <option key={alg.id} value={alg.id}>
                                  {alg.label}
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="text-[11px] font-mono tabular-nums text-[#9ca3af] bg-[#14161a] border border-[#2c303a] rounded px-2.5 py-1.5">
                    Result: {pxW.toLocaleString()} × {pxH.toLocaleString()} px @ {effDpi} DPI/PPI
                  </div>

                  <div className="flex justify-end gap-2 pt-2">
                    <button type="button" onClick={() => setActiveModal(null)} className="px-3 py-1.5 rounded bg-[#272a33]">Cancel</button>
                    <button
                      type="button"
                      onClick={() => {
                        handleResizeDocument(pxW, pxH, isImageSize && sizeResample, effDpi, sizeResamplingAlgo);
                        setActiveModal(null);
                      }}
                      className="px-4 py-1.5 rounded bg-[#2563eb] text-white font-medium"
                    >
                      OK
                    </button>
                  </div>
                </div>
              </div>
            )}
          </DraggableModalShell>
        );
      })()}

      {activeModal?.type === 'fill' && (
        <DraggableModalShell>
          {({ windowRef, dragging, resetPosition, headerProps }) => (
            <div ref={windowRef} className="bg-[#1c1e24] border border-[#323640] rounded-lg overflow-hidden w-80 text-[12px] shadow-2xl">
              <div
                {...headerProps}
                className={`px-4 py-2.5 bg-[#22252c] border-b border-[#2f333d] flex items-center justify-between select-none ${
                  dragging ? 'cursor-grabbing' : 'cursor-grab'
                }`}
              >
                <h3 className="font-semibold text-[13px]">Fill Selection / Layer</h3>
                <div className="flex items-center gap-1.5">
                  <DragGripIndicator onReset={resetPosition} />
                  <button type="button" onClick={() => setActiveModal(null)} className="text-[#9ca3af] hover:text-white"><X className="w-4 h-4" /></button>
                </div>
              </div>
              <div className="p-4 space-y-3">
                <label className="flex items-center justify-between">
                  <span>Color</span>
                  <input type="color" value={fillColorInput} onChange={(e) => setFillColorInput(e.target.value)} />
                </label>
                <label className="flex items-center justify-between">
                  <span>Opacity (%)</span>
                  <input type="number" min={1} max={100} value={fillOpacityInput} onChange={(e) => setFillOpacityInput(Number(e.target.value))} className="w-16 bg-[#14161a] border border-[#323640] rounded px-2 py-1 font-mono" />
                </label>
                <div className="flex justify-end gap-2 pt-2">
                  <button type="button" onClick={() => setActiveModal(null)} className="px-3 py-1 rounded bg-[#272a33]">Cancel</button>
                  <button
                    type="button"
                    onClick={() => {
                      if (activeLayer?.type === 'fill' && !activeLayer.editingMask && !activeDoc.selection) {
                        updateLayer(
                          activeLayer.id,
                          (l) => ({
                            ...l,
                            fillOpacity: fillOpacityInput,
                            fill: { kind: 'solid', color: fillColorInput },
                          }),
                          'Fill Layer'
                        );
                      } else {
                        const buf = getTargetBufferForProcessing();
                        if (buf) {
                          applyProcessedBufferToActive(
                            fillSelectionPixels(
                              buf,
                              fillColorInput,
                              fillOpacityInput,
                              activeDoc.selection,
                              activeLayer?.transform.x ?? 0,
                              activeLayer?.transform.y ?? 0
                            ),
                            'Fill'
                          );
                        }
                      }
                      setActiveModal(null);
                    }}
                    className="px-3 py-1 rounded bg-[#2563eb] text-white"
                  >
                    Fill
                  </button>
                </div>
              </div>
            </div>
          )}
        </DraggableModalShell>
      )}

      {activeModal?.type === 'stroke' && (
        <DraggableModalShell>
          {({ windowRef, dragging, resetPosition, headerProps }) => (
            <div ref={windowRef} className="bg-[#1c1e24] border border-[#323640] rounded-lg overflow-hidden w-80 text-[12px] shadow-2xl">
              <div
                {...headerProps}
                className={`px-4 py-2.5 bg-[#22252c] border-b border-[#2f333d] flex items-center justify-between select-none ${
                  dragging ? 'cursor-grabbing' : 'cursor-grab'
                }`}
              >
                <h3 className="font-semibold text-[13px]">Stroke Selection / Border</h3>
                <div className="flex items-center gap-1.5">
                  <DragGripIndicator onReset={resetPosition} />
                  <button type="button" onClick={() => setActiveModal(null)} className="text-[#9ca3af] hover:text-white"><X className="w-4 h-4" /></button>
                </div>
              </div>
              <div className="p-4 space-y-3">
                <label className="flex items-center justify-between">
                  <span>Color</span>
                  <input type="color" value={fillColorInput} onChange={(e) => setFillColorInput(e.target.value)} />
                </label>
                <label className="flex items-center justify-between">
                  <span>Width (px)</span>
                  <input type="number" min={1} max={64} value={strokeWidthInput} onChange={(e) => setStrokeWidthInput(Number(e.target.value))} className="w-16 bg-[#14161a] border border-[#323640] rounded px-2 py-1 font-mono" />
                </label>
                <div className="flex justify-end gap-2 pt-2">
                  <button type="button" onClick={() => setActiveModal(null)} className="px-3 py-1 rounded bg-[#272a33]">Cancel</button>
                  <button
                    type="button"
                    onClick={() => {
                      const buf = getTargetBufferForProcessing();
                      if (buf) {
                        applyProcessedBufferToActive(
                          strokeSelectionPixels(buf, fillColorInput, strokeWidthInput, activeDoc.selection, activeLayer?.transform.x ?? 0, activeLayer?.transform.y ?? 0),
                          'Stroke'
                        );
                      }
                      setActiveModal(null);
                    }}
                    className="px-3 py-1 rounded bg-[#2563eb] text-white"
                  >
                    Stroke
                  </button>
                </div>
              </div>
            </div>
          )}
        </DraggableModalShell>
      )}

      {activeModal?.type === 'color-range' && (
        <DraggableModalShell>
          {({ windowRef, dragging, resetPosition, headerProps }) => (
            <div ref={windowRef} className="bg-[#1c1e24] border border-[#323640] rounded-lg overflow-hidden w-80 text-[12px] shadow-2xl">
              <div
                {...headerProps}
                className={`px-4 py-2.5 bg-[#22252c] border-b border-[#2f333d] flex items-center justify-between select-none ${
                  dragging ? 'cursor-grabbing' : 'cursor-grab'
                }`}
              >
                <h3 className="font-semibold text-[13px]">Select by Color Range</h3>
                <div className="flex items-center gap-1.5">
                  <DragGripIndicator onReset={resetPosition} />
                  <button type="button" onClick={() => setActiveModal(null)} className="text-[#9ca3af] hover:text-white"><X className="w-4 h-4" /></button>
                </div>
              </div>
              <div className="p-4 space-y-3">
                <label className="flex items-center justify-between">
                  <span>Sample Color</span>
                  <input type="color" value={foregroundColor} onChange={(e) => handleUserPickForegroundColor(e.target.value)} />
                </label>
                <label className="block space-y-1">
                  <div className="flex justify-between"><span>Fuzziness</span><span className="font-mono">{fuzzinessInput}</span></div>
                  <input type="range" min={5} max={150} value={fuzzinessInput} onChange={(e) => setFuzzinessInput(Number(e.target.value))} className="w-full accent-[#3b82f6]" />
                </label>
                <div className="flex justify-end gap-2 pt-2">
                  <button type="button" onClick={() => setActiveModal(null)} className="px-3 py-1 rounded bg-[#272a33]">Cancel</button>
                  <button
                    type="button"
                    onClick={() => {
                      const buf = getTargetBufferForProcessing();
                      if (buf) updateDocument((d) => ({ ...d, selection: selectByColorRange(buf, foregroundColor, fuzzinessInput) }), 'Color Range');
                      setActiveModal(null);
                    }}
                    className="px-3 py-1 rounded bg-[#2563eb] text-white"
                  >
                    Select
                  </button>
                </div>
              </div>
            </div>
          )}
        </DraggableModalShell>
      )}

      {activeModal?.type === 'doc-properties' && (
        <DraggableModalShell>
          {({ windowRef, dragging, resetPosition, headerProps }) => (
            <div ref={windowRef} className="bg-[#1c1e24] border border-[#323640] rounded-lg overflow-hidden w-96 text-[12px] shadow-2xl">
              <div
                {...headerProps}
                className={`px-4 py-2.5 bg-[#22252c] border-b border-[#2f333d] flex items-center justify-between select-none ${
                  dragging ? 'cursor-grabbing' : 'cursor-grab'
                }`}
              >
                <h3 className="font-semibold text-[13px]">Document Properties</h3>
                <div className="flex items-center gap-1.5">
                  <DragGripIndicator onReset={resetPosition} />
                  <button type="button" onClick={() => setActiveModal(null)} className="text-[#9ca3af] hover:text-white"><X className="w-4 h-4" /></button>
                </div>
              </div>
              <div className="p-4 space-y-2.5">
                <div className="space-y-1 font-mono text-[11px] bg-[#14161a] p-3 rounded border border-[#2c303a]">
                  <div>Name: {activeDoc.name}</div>
                  <div>Dimensions: {activeDoc.width.toLocaleString()} × {activeDoc.height.toLocaleString()} px</div>
                  <div>Physical Size: {formatPhysicalDimensions(activeDoc.width, activeDoc.height, activeDoc.dpi)}</div>
                  <div>Resolution: {activeDoc.dpi} DPI (Max 300 DPI)</div>
                  <div>Color Mode: {activeDoc.colorMode} ({activeDoc.colorProfile})</div>
                  <div>Layers: {activeDoc.layers.length}</div>
                  <div>History States: {activeDoc.history.length}</div>
                </div>
                <div className="flex justify-end">
                  <button type="button" onClick={() => setActiveModal(null)} className="px-3 py-1 rounded bg-[#2563eb] text-white">Close</button>
                </div>
              </div>
            </div>
          )}
        </DraggableModalShell>
      )}

      {activeModal?.type === 'warp-text' && (() => {
        const target = activeModal.layerId
          ? activeDoc.layers.find((l) => l.id === activeModal.layerId)?.text ?? defaultTextStyle
          : defaultTextStyle;
        return (
          <WarpTextModal
            initial={{
              warp: target.warp ?? 'none',
              warpAxis: target.warpAxis ?? 'horizontal',
              warpBend: target.warpBend ?? 50,
              warpH: target.warpH ?? 0,
              warpV: target.warpV ?? 0,
            }}
            onLivePreview={handleLiveWarpPreview}
            onCancel={() => {
              const snap = warpSnapshotRef.current;
              if (snap) {
                setDefaultTextStyle(snap.text);
                if (snap.layerId) {
                  updateLayer(snap.layerId, (l) => ({ ...l, text: snap.text }));
                }
              }
              warpSnapshotRef.current = null;
              setActiveModal(null);
            }}
            onApply={(patch) => {
              warpSnapshotRef.current = null;
              setDefaultTextStyle((prev) => ({ ...prev, ...patch }));
              if (activeModal.layerId) {
                updateLayer(
                  activeModal.layerId,
                  (l) => ({ ...l, text: l.text ? { ...l.text, ...patch } : l.text }),
                  'Warp Text'
                );
              }
              setActiveModal(null);
            }}
          />
        );
      })()}

      {activeModal?.type === 'shortcuts' && (() => {
        const q = shortcutQuery.trim().toLowerCase();
        const categories = PHOTOSHOP_SHORTCUT_CATEGORIES.map((cat) => ({
          ...cat,
          items: q
            ? cat.items.filter((it) => it.label.toLowerCase().includes(q) || it.keys.toLowerCase().includes(q) || cat.title.toLowerCase().includes(q))
            : cat.items,
        })).filter((cat) => cat.items.length > 0);
        return (
          <DraggableModalShell>
            {({ windowRef, dragging, resetPosition, headerProps }) => (
              <div ref={windowRef} className="bg-[#1c1e24]/95 backdrop-blur-sm border border-[#454a57] rounded-lg overflow-hidden w-full max-w-3xl max-h-[82vh] flex flex-col text-[12px] text-[#e5e7eb] shadow-2xl">
                <div
                  {...headerProps}
                  className={`px-4 py-2.5 bg-[#22252c] border-b border-[#323640] flex items-center justify-between select-none ${
                    dragging ? 'cursor-grabbing' : 'cursor-grab'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <h3 className="font-semibold text-[13px] text-white">Photoshop Keyboard Shortcuts</h3>
                    <span className="text-[10px] text-[#9ca3af] font-mono">F1 / Ctrl+Alt+Shift+K</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <DragGripIndicator onReset={resetPosition} />
                    <button type="button" onClick={() => setActiveModal(null)} className="text-[#9ca3af] hover:text-white">
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                </div>
                <div className="px-4 py-2.5 border-b border-[#2b2e36] bg-[#181a1f]">
                  <input
                    type="text"
                    autoFocus
                    value={shortcutQuery}
                    onChange={(e) => setShortcutQuery(e.target.value)}
                    placeholder="Search shortcut or command (e.g. Brush, Merge, Ctrl+T, Layers)..."
                    className="w-full bg-[#111318] border border-[#363b47] rounded px-3 py-1.5 text-[12px] text-white outline-none focus:border-[#3b82f6]"
                  />
                </div>
                <div className="p-4 overflow-y-auto grid grid-cols-1 md:grid-cols-2 gap-4 flex-1">
                  {categories.map((cat) => (
                    <div key={cat.id} className="bg-[#16181d] border border-[#2a2e38] rounded-md overflow-hidden">
                      <div className="px-3 py-1.5 bg-[#20232b] border-b border-[#2a2e38] text-[11px] font-semibold text-[#93c5fd]">
                        {cat.title}
                      </div>
                      <div className="divide-y divide-[#22252d]">
                        {cat.items.map((item) => (
                          <div key={`${cat.id}-${item.keys}-${item.label}`} className="px-3 py-1.5 flex items-center justify-between gap-2 text-[11px]">
                            <span className="text-[#d1d5db] truncate">{item.label}</span>
                            <kbd className="px-1.5 py-0.5 rounded bg-[#272b35] border border-[#3a404f] text-[10px] font-mono text-white whitespace-nowrap shrink-0">
                              {item.keys}
                            </kbd>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                  {categories.length === 0 && (
                    <div className="md:col-span-2 text-center py-8 text-[#9ca3af]">No matching shortcuts found.</div>
                  )}
                </div>
                <div className="px-4 py-2 bg-[#181a1f] border-t border-[#2b2e36] flex justify-end">
                  <button type="button" onClick={() => setActiveModal(null)} className="px-4 py-1 rounded bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-medium text-[11.5px]">
                    Done
                  </button>
                </div>
              </div>
            )}
          </DraggableModalShell>
        );
      })()}

      {activeModal?.type === 'psd-report' && (
        <DraggableModalShell>
          {({ windowRef, dragging, resetPosition, headerProps }) => (
            <div ref={windowRef} className="bg-[#1c1e24] border border-[#323640] rounded-lg overflow-hidden w-full max-w-lg text-[12px] shadow-2xl">
              <div
                {...headerProps}
                className={`px-4 py-2.5 bg-[#22252c] border-b border-[#2f333d] flex items-center justify-between select-none ${
                  dragging ? 'cursor-grabbing' : 'cursor-grab'
                }`}
              >
                <h3 className="font-semibold text-[13px] text-amber-300">PSD Import Compatibility Report</h3>
                <div className="flex items-center gap-1.5">
                  <DragGripIndicator onReset={resetPosition} />
                  <button type="button" onClick={() => setActiveModal(null)} className="text-[#9ca3af] hover:text-white"><X className="w-4 h-4" /></button>
                </div>
              </div>
              <div className="p-4 space-y-3">
                <p className="text-[#9ca3af]">The PSD file was imported with layered structure intact. The following Photoshop-specific features could not be mapped natively:</p>
                <ul className="list-disc pl-5 space-y-1 max-h-52 overflow-y-auto text-[#e5e7eb]">
                  {activeModal.warnings.map((w, i) => <li key={i}>{w}</li>)}
                </ul>
                <div className="flex justify-end">
                  <button type="button" onClick={() => setActiveModal(null)} className="px-4 py-1.5 rounded bg-[#2563eb] text-white">Acknowledge</button>
                </div>
              </div>
            </div>
          )}
        </DraggableModalShell>
      )}
        </>
      )}
    </div>
  );
}
