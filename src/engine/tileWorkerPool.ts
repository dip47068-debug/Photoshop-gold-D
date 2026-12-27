import type { DocumentState, Layer } from './types';
import { renderDocumentRegionToCanvas } from './compositor';
import { getCustomShapeById } from './customShapes';
import { getPyramidLevelScale, pyramidTileCache, type PyramidTileCoord } from './largeFormatEngine';
import { perfMetrics } from './performanceEngine';
import type {
  TileWorkerRequest,
  TileWorkerResponse,
  WorkerSerializableLayer,
} from '../workers/tileRenderWorker';

interface WorkerSlot {
  worker: Worker;
  busy: number;
  syncedKeys: Set<string>;
}

interface PendingTileJob {
  jobId: number;
  tileKey: string;
  slot: WorkerSlot;
  resolve: (bmp: ImageBitmap | null) => void;
  cancelled: boolean;
}

class TileWorkerPool {
  private slots: WorkerSlot[] = [];
  private failed = false;
  private nextJobId = 1;
  private pendingByJobId = new Map<number, PendingTileJob>();
  private inFlightByTileKey = new Map<string, Promise<HTMLCanvasElement | null>>();
  private layerBufferVersions = new WeakMap<Uint8ClampedArray, string>();
  private nextVersionSeq = 1;

  isSupported(): boolean {
    return (
      !this.failed &&
      typeof Worker !== 'undefined' &&
      typeof OffscreenCanvas !== 'undefined' &&
      typeof document !== 'undefined'
    );
  }

  /**
   * Returns true if all visible document layers can be rendered cleanly inside the OffscreenCanvas worker.
   * Documents using DOM-dependent features (clipping masks, layer styles, adjustments, tiled raster sources, or pattern fills)
   * fall back cleanly to the main-thread compositor without altering visual output.
   */
  canRenderDocumentInWorker(doc: DocumentState): boolean {
    if (!this.isSupported()) return false;
    for (const l of doc.layers) {
      if (!l.visible) continue;
      if (l.type === 'group') continue;
      if (l.type === 'adjustment' || l.tiledSource || l.clippingMask) return false;
      if (l.mask || (l.vectorMask && l.vectorMask.length >= 3)) return false;
      if (l.fill?.kind === 'pattern') return false;
      if (l.text?.pathId || (l.text?.warp && l.text.warp !== 'none')) return false;
      if (l.styles && Object.values(l.styles).some((v) => v && typeof v === 'object' && 'enabled' in v && v.enabled)) {
        return false;
      }
      if (l.type === 'pixel' || l.type === 'smart') {
        if (l.pixels && l.pixels.width * l.pixels.height > 4096 * 4096) return false;
      }
    }
    return true;
  }

  private getSlot(): WorkerSlot | null {
    if (!this.isSupported()) return null;
    const maxWorkers = Math.max(1, Math.min(3, Math.floor((typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4) / 2)));
    let best: WorkerSlot | null = null;
    for (const s of this.slots) {
      if (s.busy === 0) return s;
      if (!best || s.busy < best.busy) best = s;
    }
    if (this.slots.length < maxWorkers) {
      try {
        const w = new Worker(new URL('../workers/tileRenderWorker.ts', import.meta.url), { type: 'module' });
        const slot: WorkerSlot = { worker: w, busy: 0, syncedKeys: new Set() };
        w.onmessage = (ev: MessageEvent<TileWorkerResponse>) => {
          const msg = ev.data;
          const job = this.pendingByJobId.get(msg.jobId);
          if (!job) {
            if (msg.bitmap) msg.bitmap.close();
            return;
          }
          this.pendingByJobId.delete(msg.jobId);
          job.slot.busy = Math.max(0, job.slot.busy - 1);
          perfMetrics.setActiveWorkerTasks(this.pendingByJobId.size);
          if (job.cancelled || msg.kind !== 'tile-rendered' || !msg.bitmap) {
            if (msg.bitmap) msg.bitmap.close();
            job.resolve(null);
            return;
          }
          job.resolve(msg.bitmap);
        };
        w.onerror = () => {
          const idx = this.slots.indexOf(slot);
          if (idx >= 0) this.slots.splice(idx, 1);
          if (this.slots.length === 0) this.failed = true;
          for (const [id, job] of this.pendingByJobId.entries()) {
            if (job.slot === slot) {
              this.pendingByJobId.delete(id);
              job.resolve(null);
            }
          }
          perfMetrics.setActiveWorkerTasks(this.pendingByJobId.size);
        };
        this.slots.push(slot);
        return slot;
      } catch {
        this.failed = true;
        return null;
      }
    }
    return best;
  }

  private getLayerBufferKey(layer: Layer): string | undefined {
    if (!layer.pixels) return undefined;
    let ver = this.layerBufferVersions.get(layer.pixels.data);
    if (!ver) {
      ver = `${layer.id}:${this.nextVersionSeq++}`;
      this.layerBufferVersions.set(layer.pixels.data, ver);
    }
    return ver;
  }

  private serializeLayersForWorker(doc: DocumentState, slot: WorkerSlot): WorkerSerializableLayer[] {
    const out: WorkerSerializableLayer[] = [];
    for (const l of doc.layers) {
      if (!l.visible || l.type === 'group') continue;
      if (l.type === 'fill' && l.fill) {
        out.push({
          id: l.id,
          type: 'fill',
          visible: l.visible,
          opacity: l.opacity,
          fillOpacity: l.fillOpacity,
          blendMode: l.blendMode,
          transform: { ...l.transform },
          fill: {
            kind: l.fill.kind,
            color: l.fill.color,
            color2: l.fill.color2,
            angle: l.fill.angle,
            scale: l.fill.scale,
            pattern: l.fill.pattern,
          },
        });
      } else if (l.type === 'shape' && l.shape) {
        const mappedKind: 'rect' | 'rounded' | 'ellipse' | 'polygon' | 'line' | 'arrow' | 'star' | 'custom' =
          l.shape.kind === 'rectangle'
            ? 'rect'
            : l.shape.kind === 'rounded-rect'
              ? 'rounded'
              : l.shape.kind;
        const preset = l.shape.kind === 'custom' ? getCustomShapeById(l.shape.customShapeId) : null;
        out.push({
          id: l.id,
          type: 'shape',
          visible: l.visible,
          opacity: l.opacity,
          fillOpacity: l.fillOpacity,
          blendMode: l.blendMode,
          transform: { ...l.transform },
          shape: {
            kind: mappedKind,
            width: l.shape.width,
            height: l.shape.height,
            fillColor: l.shape.fillColor,
            strokeColor: l.shape.strokeColor,
            strokeWidth: l.shape.strokeWidth,
            cornerRadius: l.shape.cornerRadius,
            sides: l.shape.sides,
            fillEnabled: l.shape.fillOpacity > 0,
            strokeEnabled: l.shape.strokeWidth > 0,
            customShapePath: l.shape.customShapePath ?? preset?.svgPath,
            customShapeFillRule: l.shape.customShapeFillRule ?? preset?.fillRule,
            points: l.shape.points?.map((pt) => ({
              x: pt.x,
              y: pt.y,
              inX: pt.inX,
              inY: pt.inY,
              outX: pt.outX,
              outY: pt.outY,
            })),
            closed: l.shape.closed,
          },
        });
      } else if (l.type === 'text' && l.text) {
        out.push({
          id: l.id,
          type: 'text',
          visible: l.visible,
          opacity: l.opacity,
          fillOpacity: l.fillOpacity,
          blendMode: l.blendMode,
          transform: { ...l.transform },
          text: {
            text: l.text.text,
            fontFamily: l.text.fontFamily,
            fontSize: l.text.fontSize,
            fontWeight: l.text.fontWeight,
            italic: l.text.italic,
            color: l.text.color,
            align: l.text.align,
            lineHeight: l.text.lineHeight,
            allCaps: Boolean(l.text.allCaps),
          },
        });
      } else if ((l.type === 'pixel' || l.type === 'smart') && l.pixels) {
        const key = this.getLayerBufferKey(l);
        if (key && !slot.syncedKeys.has(key)) {
          const copy = new Uint8ClampedArray(l.pixels.data);
          slot.worker.postMessage(
            {
              kind: 'sync-layer-pixels',
              key,
              width: l.pixels.width,
              height: l.pixels.height,
              rgbaBuffer: copy.buffer,
            } satisfies TileWorkerRequest,
            [copy.buffer]
          );
          slot.syncedKeys.add(key);
        }
        out.push({
          id: l.id,
          type: l.type,
          visible: l.visible,
          opacity: l.opacity,
          fillOpacity: l.fillOpacity,
          blendMode: l.blendMode,
          transform: { ...l.transform },
          logicalWidth: l.logicalWidth ?? l.pixels.width,
          logicalHeight: l.logicalHeight ?? l.pixels.height,
          pixelCacheKey: key,
        });
      }
    }
    return out;
  }

  /**
   * Renders a pyramid tile with deduplication, using OffscreenCanvas Web Worker when supported
   * and seamlessly falling back to synchronous main-thread Canvas2D when needed.
   */
  renderTile(
    doc: DocumentState,
    tile: PyramidTileCoord,
    version: number,
    isCancelled?: () => boolean
  ): Promise<HTMLCanvasElement | null> {
    const cached = pyramidTileCache.get(tile.key, version);
    if (cached && cached.width > 0) {
      return Promise.resolve(cached);
    }

    const dedupKey = `${tile.key}:v${version}`;
    const existingPromise = this.inFlightByTileKey.get(dedupKey);
    if (existingPromise) {
      return existingPromise;
    }

    const scale = getPyramidLevelScale(tile.level);
    const outW = Math.max(1, Math.min(4096, Math.round(tile.worldW * scale)));
    const outH = Math.max(1, Math.min(4096, Math.round(tile.worldH * scale)));

    const renderFallback = (): HTMLCanvasElement | null => {
      if (isCancelled?.()) return null;
      const canvas = document.createElement('canvas');
      renderDocumentRegionToCanvas(
        doc,
        canvas,
        { x: tile.worldX, y: tile.worldY, width: tile.worldW, height: tile.worldH },
        scale,
        { imageSmoothingQuality: 'high' }
      );
      pyramidTileCache.set({
        key: tile.key,
        docId: doc.id,
        level: tile.level,
        worldX: tile.worldX,
        worldY: tile.worldY,
        worldW: tile.worldW,
        worldH: tile.worldH,
        bytes: canvas.width * canvas.height * 4,
        version,
        payload: canvas,
      });
      return canvas;
    };

    const runPromise = (async (): Promise<HTMLCanvasElement | null> => {
      try {
        if (isCancelled?.()) return null;
        if (this.canRenderDocumentInWorker(doc)) {
          const slot = this.getSlot();
          if (slot) {
            const jobId = this.nextJobId++;
            slot.busy++;
            perfMetrics.setActiveWorkerTasks(this.pendingByJobId.size + 1);
            const bmp = await new Promise<ImageBitmap | null>((resolve) => {
              const job: PendingTileJob = {
                jobId,
                tileKey: tile.key,
                slot,
                resolve,
                cancelled: false,
              };
              this.pendingByJobId.set(jobId, job);
              slot.worker.postMessage({
                kind: 'render-tile',
                jobId,
                tileKey: tile.key,
                docWidth: doc.width,
                docHeight: doc.height,
                regionX: tile.worldX,
                regionY: tile.worldY,
                regionW: tile.worldW,
                regionH: tile.worldH,
                outW,
                outH,
                layers: this.serializeLayersForWorker(doc, slot),
              } satisfies TileWorkerRequest);
            });
            if (bmp) {
              if (isCancelled?.()) {
                bmp.close();
                return null;
              }
              const canvas = document.createElement('canvas');
              canvas.width = bmp.width;
              canvas.height = bmp.height;
              const ctx = canvas.getContext('2d');
              if (ctx) {
                ctx.drawImage(bmp, 0, 0);
                bmp.close();
                pyramidTileCache.set({
                  key: tile.key,
                  docId: doc.id,
                  level: tile.level,
                  worldX: tile.worldX,
                  worldY: tile.worldY,
                  worldW: tile.worldW,
                  worldH: tile.worldH,
                  bytes: canvas.width * canvas.height * 4,
                  version,
                  payload: canvas,
                });
                return canvas;
              }
              bmp.close();
            }
          }
        }
        return renderFallback();
      } catch {
        return renderFallback();
      } finally {
        this.inFlightByTileKey.delete(dedupKey);
      }
    })();

    this.inFlightByTileKey.set(dedupKey, runPromise);
    return runPromise;
  }
}

export const tileWorkerPool = new TileWorkerPool();
