import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Frame, Lock, Unlock, Save, Trash2, RotateCcw, X, CheckCircle2 } from 'lucide-react';
import type {
  DocumentState,
  FrameworkBorderAlignment,
  FrameworkBorderConfig,
  FrameworkBorderPosition,
  FrameworkBorderShapeStyle,
  FrameworkBorderType,
  FrameworkBorderUnit,
} from '../engine/types';
import {
  BUILTIN_BORDER_PRESETS,
  DEFAULT_FRAMEWORK_BORDER,
  FRAMEWORK_BORDER_TYPES,
  loadCustomBorderPresets,
  renderFrameworkBorderOnContext,
  saveCustomBorderPresets,
  SavedBorderPreset,
} from '../engine/frameworkBorders';
import { DragGripIndicator, useDraggableDialog } from './FloatingWindow';

interface FrameworkBorderModalProps {
  doc: DocumentState;
  onApply: (border: FrameworkBorderConfig) => void;
  onClose: () => void;
}

const BORDER_UNITS: FrameworkBorderUnit[] = ['px', 'in', 'cm', 'mm', 'ft'];

export const FrameworkBorderModal: React.FC<FrameworkBorderModalProps> = ({
  doc,
  onApply,
  onClose,
}) => {
  const { windowRef, dragging, resetPosition, headerProps } = useDraggableDialog();
  const previewRef = useRef<HTMLCanvasElement>(null);

  const [draft, setDraft] = useState<FrameworkBorderConfig>(() => ({
    ...DEFAULT_FRAMEWORK_BORDER,
    ...(doc.frameworkBorder ?? {}),
    enabled: doc.frameworkBorder?.enabled ?? true,
    multiColors: doc.frameworkBorder?.multiColors
      ? ([...doc.frameworkBorder.multiColors] as [string, string, string, string])
      : [...DEFAULT_FRAMEWORK_BORDER.multiColors],
  }));
  const [customPresets, setCustomPresets] = useState<SavedBorderPreset[]>(() =>
    loadCustomBorderPresets()
  );
  const [presetName, setPresetName] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const updateSide = (side: 'top' | 'bottom' | 'left' | 'right', rawVal: number) => {
    const val = Math.max(0, Number.isFinite(rawVal) ? rawVal : 0);
    setDraft((prev) =>
      prev.lockUniform
        ? { ...prev, top: val, bottom: val, left: val, right: val }
        : { ...prev, [side]: val }
    );
  };

  // Live non-destructive canvas preview scaled proportionally to doc aspect ratio
  useEffect(() => {
    const canvas = previewRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const maxW = 300;
    const maxH = 210;
    const aspect = Math.max(0.25, Math.min(4, doc.width / Math.max(1, doc.height)));
    const pw = aspect >= maxW / maxH ? maxW : Math.round(maxH * aspect);
    const ph = aspect >= maxW / maxH ? Math.round(maxW / aspect) : maxH;
    canvas.width = pw;
    canvas.height = ph;

    ctx.clearRect(0, 0, pw, ph);
    // Subtle checkerboard backing for transparency
    const cell = 10;
    for (let y = 0; y < ph; y += cell) {
      for (let x = 0; x < pw; x += cell) {
        ctx.fillStyle = ((x / cell + y / cell) & 1) === 0 ? '#1f2937' : '#111827';
        ctx.fillRect(x, y, cell, cell);
      }
    }
    // Simulated artwork rectangle
    ctx.fillStyle = '#e5e7eb';
    ctx.fillRect(0, 0, pw, ph);
    ctx.fillStyle = '#334155';
    ctx.font = 'bold 11px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      `${doc.width.toLocaleString()} × ${doc.height.toLocaleString()} px`,
      pw / 2,
      ph / 2 - 8
    );
    ctx.font = '10px monospace';
    ctx.fillStyle = '#475569';
    ctx.fillText(`${doc.dpi} DPI · ${doc.colorMode}`, pw / 2, ph / 2 + 8);

    // Render border scaled to preview using proportional effective DPI
    const previewDpi = Math.max(1, doc.dpi * (pw / Math.max(1, doc.width)));
    renderFrameworkBorderOnContext(ctx, pw, ph, previewDpi, draft);
  }, [draft, doc.width, doc.height, doc.dpi, doc.colorMode]);

  const activeTypeMeta = useMemo(
    () => FRAMEWORK_BORDER_TYPES.find((t) => t.id === draft.type),
    [draft.type]
  );

  const handleSavePreset = () => {
    const clean = presetName.trim() || `${activeTypeMeta?.label ?? 'Border'} Preset`;
    const next: SavedBorderPreset[] = [
      {
        id: `bpreset_${Date.now()}`,
        name: clean,
        config: { ...draft, enabled: true, presetName: clean },
        createdAt: Date.now(),
      },
      ...customPresets.filter((p) => p.name !== clean),
    ];
    setCustomPresets(next);
    saveCustomBorderPresets(next);
    setPresetName('');
    setStatusMsg(`Saved preset "${clean}".`);
  };

  const handleDeletePreset = (id: string) => {
    const next = customPresets.filter((p) => p.id !== id);
    setCustomPresets(next);
    saveCustomBorderPresets(next);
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
            <Frame className="w-4 h-4 text-[#60a5fa]" />
            <h3 className="text-[13.5px] font-semibold">
              Framework &amp; Border Workspace (Non-Destructive)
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
          {/* Left: Live Preview + 13 Border Types */}
          <div className="lg:col-span-5 space-y-3">
            <div className="bg-[#14161a] border border-[#2c303a] rounded p-3 flex flex-col items-center gap-2">
              <div className="w-full flex items-center justify-between text-[11px]">
                <span className="font-semibold text-[#cbd5e1] uppercase tracking-wider">Live Border Preview</span>
                <label className="flex items-center gap-1.5 cursor-pointer text-[11px]">
                  <input
                    type="checkbox"
                    checked={draft.enabled}
                    onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
                    className="accent-[#3b82f6]"
                  />
                  <span>{draft.enabled ? 'Enabled' : 'Disabled'}</span>
                </label>
              </div>
              <div className="bg-[#0e1014] border border-[#272b35] rounded p-2 w-full flex items-center justify-center min-h-[220px]">
                <canvas ref={previewRef} className="rounded shadow-lg max-w-full" />
              </div>
              {activeTypeMeta && (
                <div className="w-full text-[10.5px] text-[#9ca3af] text-center">{activeTypeMeta.desc}</div>
              )}
            </div>

            {/* Border Types Grid */}
            <div className="bg-[#14161a] border border-[#2c303a] rounded p-3 space-y-2">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[#9ca3af]">
                Border Types (13 Styles)
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {FRAMEWORK_BORDER_TYPES.map((bt) => (
                  <button
                    key={bt.id}
                    type="button"
                    onClick={() => setDraft({ ...draft, type: bt.id, enabled: true })}
                    className={`px-2 py-1.5 rounded border text-left text-[11px] transition-colors cursor-pointer ${
                      draft.type === bt.id
                        ? 'bg-[#2563eb] border-[#3b82f6] text-white font-medium'
                        : 'bg-[#1a1d24] border-[#2c303a] text-[#cbd5e1] hover:border-[#3b82f6]/60'
                    }`}
                  >
                    {bt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Right: Advanced Controls + Presets */}
          <div className="lg:col-span-7 space-y-3">
            {/* Independent Side Thickness */}
            <div className="bg-[#14161a] border border-[#2c303a] rounded p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9ca3af]">
                  Independent Thickness &amp; Units
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setDraft((p) => ({ ...p, lockUniform: !p.lockUniform }))}
                    className={`px-2 py-0.5 rounded border text-[10.5px] flex items-center gap-1 cursor-pointer ${
                      draft.lockUniform
                        ? 'bg-sky-950/60 border-sky-700 text-sky-200'
                        : 'bg-[#1c1e24] border-[#323640] text-[#9ca3af]'
                    }`}
                  >
                    {draft.lockUniform ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
                    {draft.lockUniform ? 'Linked Sides' : 'Independent'}
                  </button>
                  <select
                    value={draft.unit}
                    onChange={(e) => setDraft({ ...draft, unit: e.target.value as FrameworkBorderUnit })}
                    className="bg-[#1c1e24] border border-[#323640] rounded px-1.5 py-0.5 font-mono text-[11px]"
                  >
                    {BORDER_UNITS.map((u) => (
                      <option key={u} value={u}>
                        {u}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {(['top', 'bottom', 'left', 'right'] as const).map((side) => (
                  <label key={side} className="space-y-1">
                    <span className="text-[10.5px] capitalize text-[#cbd5e1]">
                      {side} ({draft.unit})
                    </span>
                    <input
                      type="number"
                      min={0}
                      step={draft.unit === 'px' ? 1 : 0.25}
                      value={draft[side]}
                      onChange={(e) => updateSide(side, Number(e.target.value))}
                      className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 font-mono tabular-nums"
                    />
                  </label>
                ))}
              </div>

              <div className="grid grid-cols-3 gap-2">
                <label className="space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Opacity ({draft.opacity}%)</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={draft.opacity}
                    onChange={(e) => setDraft({ ...draft, opacity: Number(e.target.value) })}
                    className="w-full accent-[#3b82f6]"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Radius ({draft.unit})</span>
                  <input
                    type="number"
                    min={0}
                    step={draft.unit === 'px' ? 1 : 0.25}
                    value={draft.radius}
                    onChange={(e) => setDraft({ ...draft, radius: Math.max(0, Number(e.target.value) || 0) })}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 font-mono tabular-nums"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Spacing / Gap ({draft.unit})</span>
                  <input
                    type="number"
                    min={0}
                    step={draft.unit === 'px' ? 1 : 0.25}
                    value={draft.spacing}
                    onChange={(e) => setDraft({ ...draft, spacing: Math.max(0, Number(e.target.value) || 0) })}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 font-mono tabular-nums"
                  />
                </label>
              </div>
            </div>

            {/* Colors, Alignment, Position & Shape */}
            <div className="bg-[#14161a] border border-[#2c303a] rounded p-3 space-y-2.5">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[#9ca3af]">
                Colors, Alignment &amp; Position
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <label className="space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Primary Color</span>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="color"
                      value={draft.color}
                      onChange={(e) => setDraft({ ...draft, color: e.target.value })}
                      className="w-7 h-7 rounded bg-transparent border border-[#323640] cursor-pointer"
                    />
                    <span className="font-mono text-[10px] text-[#9ca3af]">{draft.color}</span>
                  </div>
                </label>
                <label className="space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Secondary / Gradient</span>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="color"
                      value={draft.secondaryColor}
                      onChange={(e) => setDraft({ ...draft, secondaryColor: e.target.value })}
                      className="w-7 h-7 rounded bg-transparent border border-[#323640] cursor-pointer"
                    />
                    <span className="font-mono text-[10px] text-[#9ca3af]">{draft.secondaryColor}</span>
                  </div>
                </label>
                <label className="space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Alignment</span>
                  <select
                    value={draft.alignment}
                    onChange={(e) => setDraft({ ...draft, alignment: e.target.value as FrameworkBorderAlignment })}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 text-[11px]"
                  >
                    <option value="outside">Outside Edge</option>
                    <option value="center">Centered</option>
                    <option value="inside">Inside Inset</option>
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Stack Position</span>
                  <select
                    value={draft.position}
                    onChange={(e) => setDraft({ ...draft, position: e.target.value as FrameworkBorderPosition })}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 text-[11px]"
                  >
                    <option value="overlay">Overlay (Above Layers)</option>
                    <option value="underlay">Underlay (Behind Layers)</option>
                  </select>
                </label>
              </div>

              {draft.type === 'multi-color' && (
                <div className="grid grid-cols-4 gap-2 pt-1">
                  {(['Top', 'Right', 'Bottom', 'Left'] as const).map((edge, idx) => (
                    <label key={edge} className="space-y-1">
                      <span className="text-[10px] text-[#9ca3af]">{edge} Color</span>
                      <input
                        type="color"
                        value={draft.multiColors[idx]}
                        onChange={(e) => {
                          const next = [...draft.multiColors] as [string, string, string, string];
                          next[idx] = e.target.value;
                          setDraft({ ...draft, multiColors: next });
                        }}
                        className="w-full h-7 rounded bg-transparent border border-[#323640] cursor-pointer"
                      />
                    </label>
                  ))}
                </div>
              )}

              {draft.type === 'custom-shape' && (
                <label className="block space-y-1 pt-1">
                  <span className="text-[10.5px] text-[#cbd5e1]">Custom Corner Shape Style</span>
                  <select
                    value={draft.shapeStyle}
                    onChange={(e) => setDraft({ ...draft, shapeStyle: e.target.value as FrameworkBorderShapeStyle })}
                    className="w-full bg-[#1c1e24] border border-[#323640] rounded px-2 py-1 text-[11px]"
                  >
                    <option value="beveled">Beveled Corners</option>
                    <option value="notched">Notched Architectural Corners</option>
                    <option value="diamond">Diamond Corner Accents</option>
                    <option value="scalloped">Scalloped Concave Corners</option>
                  </select>
                </label>
              )}
            </div>

            {/* Presets */}
            <div className="bg-[#14161a] border border-[#2c303a] rounded p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9ca3af]">
                  Border Presets
                </span>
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
              {statusMsg && <div className="text-[10.5px] text-emerald-400">{statusMsg}</div>}

              <div className="flex flex-wrap gap-1.5">
                {BUILTIN_BORDER_PRESETS.map((p) => (
                  <button
                    key={p.name}
                    type="button"
                    onClick={() => setDraft({ ...p.config, multiColors: [...p.config.multiColors] as [string, string, string, string] })}
                    className="px-2 py-1 rounded bg-[#1d2028] hover:bg-[#272b36] border border-[#2f3442] text-[10.5px] text-[#cbd5e1] cursor-pointer"
                  >
                    {p.name}
                  </button>
                ))}
                {customPresets.map((p) => (
                  <div key={p.id} className="flex items-center rounded bg-sky-950/50 border border-sky-700/60 overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setDraft({ ...p.config, multiColors: [...p.config.multiColors] as [string, string, string, string] })}
                      className="px-2 py-1 text-[10.5px] text-sky-200 hover:bg-sky-900/60 cursor-pointer"
                    >
                      {p.name}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeletePreset(p.id)}
                      aria-label={`Delete ${p.name}`}
                      className="px-1.5 py-1 text-sky-300 hover:text-red-400 cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Pinned Footer */}
        <div className="px-4 py-2.5 bg-[#22252c] border-t border-[#2f333d] flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setDraft({ ...DEFAULT_FRAMEWORK_BORDER, enabled: true, multiColors: [...DEFAULT_FRAMEWORK_BORDER.multiColors] });
                setStatusMsg('Reset border settings to defaults.');
              }}
              className="px-2.5 py-1.5 rounded bg-[#272a33] hover:bg-[#323640] text-[11px] flex items-center gap-1 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" /> Reset
            </button>
            <button
              type="button"
              onClick={() => {
                onApply({ ...draft, enabled: false });
                onClose();
              }}
              className="px-2.5 py-1.5 rounded bg-red-950/50 hover:bg-red-900/60 border border-red-800/60 text-red-200 text-[11px] cursor-pointer"
            >
              Remove Border
            </button>
          </div>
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
                onApply(draft);
                onClose();
              }}
              className="px-4 py-1.5 rounded bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-medium flex items-center gap-1.5 cursor-pointer"
            >
              <CheckCircle2 className="w-3.5 h-3.5" /> Apply Border
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
