/**
 * Web Worker + OffscreenCanvas Tile Renderer.
 * Renders multi-resolution pyramid tiles off the main UI thread when OffscreenCanvas
 * is supported, returning zero-copy ImageBitmaps or RGBA pixel payloads.
 */

export interface WorkerSerializableShape {
  kind: 'rect' | 'rounded' | 'ellipse' | 'polygon' | 'line' | 'arrow' | 'star' | 'custom';
  width: number;
  height: number;
  fillColor: string;
  fillGradient?: { enabled: boolean; color2: string; angle: number };
  strokeColor: string;
  strokeWidth: number;
  cornerRadius?: number;
  sides?: number;
  fillEnabled?: boolean;
  strokeEnabled?: boolean;
  customShapePath?: string;
  customShapeFillRule?: 'nonzero' | 'evenodd';
  points?: Array<{ x: number; y: number; inX: number; inY: number; outX: number; outY: number }>;
  closed?: boolean;
}

export interface WorkerSerializableFill {
  kind: 'solid' | 'gradient' | 'pattern';
  color: string;
  color2?: string;
  angle?: number;
  scale?: number;
  pattern?: 'checker' | 'dots' | 'grid' | 'carbon' | 'waves' | 'diagonal';
}

export interface WorkerSerializableText {
  text: string;
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  italic: boolean;
  color: string;
  align: 'left' | 'center' | 'right';
  lineHeight: number;
  allCaps: boolean;
}

export interface WorkerSerializableLayer {
  id: string;
  type: 'fill' | 'shape' | 'text' | 'pixel' | 'smart';
  visible: boolean;
  opacity: number;
  fillOpacity: number;
  blendMode: string;
  transform: {
    x: number;
    y: number;
    scaleX: number;
    scaleY: number;
    rotation: number;
    skewX: number;
    skewY: number;
    flipH?: boolean;
    flipV?: boolean;
  };
  fill?: WorkerSerializableFill;
  shape?: WorkerSerializableShape;
  text?: WorkerSerializableText;
  logicalWidth?: number;
  logicalHeight?: number;
  pixelCacheKey?: string;
}

export interface TileWorkerSyncPixelsMsg {
  kind: 'sync-layer-pixels';
  key: string;
  width: number;
  height: number;
  rgbaBuffer: ArrayBuffer;
}

export interface TileWorkerRenderMsg {
  kind: 'render-tile';
  jobId: number;
  tileKey: string;
  docWidth: number;
  docHeight: number;
  regionX: number;
  regionY: number;
  regionW: number;
  regionH: number;
  outW: number;
  outH: number;
  layers: WorkerSerializableLayer[];
}

export type TileWorkerRequest = TileWorkerSyncPixelsMsg | TileWorkerRenderMsg;

export interface TileWorkerResponse {
  kind: 'tile-rendered' | 'tile-error';
  jobId: number;
  tileKey: string;
  bitmap?: ImageBitmap;
  error?: string;
}

const workerLayerBitmaps = new Map<string, ImageBitmap | ImageData>();

function mapBlendOp(mode: string): GlobalCompositeOperation {
  switch (mode) {
    case 'multiply':
    case 'screen':
    case 'overlay':
    case 'darken':
    case 'lighten':
    case 'color-dodge':
    case 'color-burn':
    case 'hard-light':
    case 'soft-light':
    case 'difference':
    case 'exclusion':
    case 'hue':
    case 'saturation':
    case 'color':
    case 'luminosity':
      return mode;
    default:
      return 'source-over';
  }
}

function drawShape(ctx: OffscreenCanvasRenderingContext2D, s: WorkerSerializableShape) {
  if (s.kind === 'custom' && (!s.points || s.points.length === 0) && s.customShapePath && typeof Path2D !== 'undefined') {
    const sx = Math.max(0.01, Math.abs(s.width) / 100);
    const sy = Math.max(0.01, Math.abs(s.height) / 100);
    const tx = s.width < 0 ? s.width : 0;
    const ty = s.height < 0 ? s.height : 0;
    const fillRule: CanvasFillRule = s.customShapeFillRule ?? 'evenodd';
    ctx.save();
    ctx.translate(tx, ty);
    ctx.scale(sx, sy);
    const p = new Path2D(s.customShapePath);
    if (s.fillEnabled !== false) {
      ctx.fillStyle = s.fillColor;
      ctx.fill(p, fillRule);
    }
    if (s.strokeEnabled !== false && s.strokeWidth > 0) {
      ctx.strokeStyle = s.strokeColor;
      ctx.lineWidth = s.strokeWidth / Math.max(0.01, Math.sqrt(sx * sy));
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke(p);
    }
    ctx.restore();
    return;
  }

  ctx.beginPath();
  if (s.points && s.points.length > 0) {
    ctx.moveTo(s.points[0].x, s.points[0].y);
    for (let i = 1; i < s.points.length; i++) {
      const prev = s.points[i - 1];
      const curr = s.points[i];
      ctx.bezierCurveTo(prev.outX, prev.outY, curr.inX, curr.inY, curr.x, curr.y);
    }
    if (s.closed && s.points.length > 2) {
      const last = s.points[s.points.length - 1];
      const first = s.points[0];
      ctx.bezierCurveTo(last.outX, last.outY, first.inX, first.inY, first.x, first.y);
      ctx.closePath();
    }
  } else if (s.kind === 'ellipse') {
    ctx.ellipse(s.width / 2, s.height / 2, Math.max(1, Math.abs(s.width) / 2), Math.max(1, Math.abs(s.height) / 2), 0, 0, Math.PI * 2);
  } else if (s.kind === 'rounded') {
    const r = Math.min(s.cornerRadius ?? 12, s.width / 2, s.height / 2);
    ctx.roundRect(0, 0, s.width, s.height, r);
  } else if (s.kind === 'polygon' || s.kind === 'star') {
    const sides = Math.max(3, s.sides ?? 5);
    const cx = s.width / 2;
    const cy = s.height / 2;
    const rx = Math.max(1, Math.abs(s.width) / 2);
    const ry = Math.max(1, Math.abs(s.height) / 2);
    const pts = s.kind === 'star' ? sides * 2 : sides;
    for (let i = 0; i < pts; i++) {
      const a = (i * Math.PI * 2) / pts - Math.PI / 2;
      const mul = s.kind === 'star' && i % 2 === 1 ? 0.45 : 1;
      const x = cx + Math.cos(a) * rx * mul;
      const y = cy + Math.sin(a) * ry * mul;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
  } else if (s.kind === 'line') {
    ctx.moveTo(0, 0);
    ctx.lineTo(s.width, s.height);
  } else if (s.kind === 'arrow') {
    const headLen = Math.min(40, Math.hypot(s.width, s.height) * 0.3);
    const angle = Math.atan2(s.height, s.width);
    ctx.moveTo(0, 0);
    ctx.lineTo(s.width, s.height);
    ctx.moveTo(s.width, s.height);
    ctx.lineTo(s.width - headLen * Math.cos(angle - Math.PI / 6), s.height - headLen * Math.sin(angle - Math.PI / 6));
    ctx.moveTo(s.width, s.height);
    ctx.lineTo(s.width - headLen * Math.cos(angle + Math.PI / 6), s.height - headLen * Math.sin(angle + Math.PI / 6));
  } else {
    ctx.rect(0, 0, s.width, s.height);
  }

  if (s.fillEnabled !== false && s.kind !== 'line' && s.kind !== 'arrow') {
    if (s.fillGradient?.enabled) {
      const ang = ((s.fillGradient.angle ?? 90) * Math.PI) / 180;
      const g = ctx.createLinearGradient(
        s.width / 2 - Math.cos(ang) * s.width * 0.5,
        s.height / 2 - Math.sin(ang) * s.height * 0.5,
        s.width / 2 + Math.cos(ang) * s.width * 0.5,
        s.height / 2 + Math.sin(ang) * s.height * 0.5
      );
      g.addColorStop(0, s.fillColor);
      g.addColorStop(1, s.fillGradient.color2);
      ctx.fillStyle = g;
    } else {
      ctx.fillStyle = s.fillColor;
    }
    ctx.fill();
  }

  if (s.strokeEnabled !== false && s.strokeWidth > 0) {
    ctx.strokeStyle = s.strokeColor;
    ctx.lineWidth = s.strokeWidth;
    ctx.stroke();
  }
}

if (typeof self !== 'undefined') {
  self.onmessage = async (ev: MessageEvent<TileWorkerRequest>) => {
    const msg = ev.data;
    if (msg.kind === 'sync-layer-pixels') {
      try {
        const clamped = new Uint8ClampedArray(msg.rgbaBuffer);
        const imgData = new ImageData(clamped, msg.width, msg.height);
        if (typeof createImageBitmap === 'function') {
          const bmp = await createImageBitmap(imgData);
          const prev = workerLayerBitmaps.get(msg.key);
          if (prev && 'close' in prev && typeof prev.close === 'function') {
            prev.close();
          }
          workerLayerBitmaps.set(msg.key, bmp);
        } else {
          workerLayerBitmaps.set(msg.key, imgData);
        }
        // Keep worker bitmap cache bounded
        if (workerLayerBitmaps.size > 48) {
          const firstKey = workerLayerBitmaps.keys().next().value;
          if (firstKey) {
            const stale = workerLayerBitmaps.get(firstKey);
            if (stale && 'close' in stale && typeof stale.close === 'function') stale.close();
            workerLayerBitmaps.delete(firstKey);
          }
        }
      } catch {
        // Ignore pixel sync error; fallback renderer will cover it
      }
      return;
    }

    if (msg.kind !== 'render-tile') return;
    const { jobId, tileKey, docWidth, docHeight, regionX, regionY, regionW, regionH, outW, outH, layers } = msg;

    try {
      if (typeof OffscreenCanvas === 'undefined') {
        throw new Error('OffscreenCanvas unsupported');
      }
      const canvas = new OffscreenCanvas(Math.max(1, outW), Math.max(1, outH));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('OffscreenCanvas 2D context unavailable');

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.scale(canvas.width / Math.max(1, regionW), canvas.height / Math.max(1, regionH));
      ctx.translate(-regionX, -regionY);

      for (const layer of layers) {
        if (!layer.visible) continue;
        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, (layer.opacity / 100) * (layer.fillOpacity / 100)));
        ctx.globalCompositeOperation = mapBlendOp(layer.blendMode);

        if (layer.type === 'fill' && layer.fill) {
          if (layer.fill.kind === 'pattern') {
            const patSize = Math.max(8, Math.round((24 * (layer.fill.scale ?? 100)) / 100));
            const pCanvas = new OffscreenCanvas(patSize, patSize);
            const pCtx = pCanvas.getContext('2d');
            if (pCtx) {
              const patKind = layer.fill.pattern ?? 'diagonal';
              if (patKind === 'checker') {
                const half = patSize / 2;
                pCtx.fillStyle = '#e5e7eb';
                pCtx.fillRect(0, 0, patSize, patSize);
                pCtx.fillStyle = '#9ca3af';
                pCtx.fillRect(0, 0, half, half);
                pCtx.fillRect(half, half, half, half);
              } else if (patKind === 'dots') {
                pCtx.fillStyle = '#1e293b';
                pCtx.fillRect(0, 0, patSize, patSize);
                pCtx.fillStyle = '#94a3b8';
                pCtx.beginPath();
                pCtx.arc(patSize / 2, patSize / 2, Math.max(2, patSize * 0.22), 0, Math.PI * 2);
                pCtx.fill();
              } else if (patKind === 'grid') {
                pCtx.fillStyle = '#0f172a';
                pCtx.fillRect(0, 0, patSize, patSize);
                pCtx.strokeStyle = '#475569';
                pCtx.lineWidth = 1;
                pCtx.strokeRect(0.5, 0.5, patSize - 1, patSize - 1);
              } else if (patKind === 'carbon') {
                pCtx.fillStyle = '#18181b';
                pCtx.fillRect(0, 0, patSize, patSize);
                pCtx.fillStyle = '#27272a';
                pCtx.fillRect(0, 0, patSize / 2, patSize / 2);
                pCtx.fillStyle = '#3f3f46';
                pCtx.fillRect(patSize / 2, patSize / 2, patSize / 2, patSize / 2);
              } else if (patKind === 'waves') {
                pCtx.fillStyle = '#0f172a';
                pCtx.fillRect(0, 0, patSize, patSize);
                pCtx.strokeStyle = '#38bdf8';
                pCtx.lineWidth = 2;
                pCtx.beginPath();
                pCtx.moveTo(0, patSize / 2);
                pCtx.quadraticCurveTo(patSize / 4, 0, patSize / 2, patSize / 2);
                pCtx.quadraticCurveTo((patSize * 3) / 4, patSize, patSize, patSize / 2);
                pCtx.stroke();
              } else {
                pCtx.fillStyle = '#1e293b';
                pCtx.fillRect(0, 0, patSize, patSize);
                pCtx.strokeStyle = '#64748b';
                pCtx.lineWidth = Math.max(1, patSize * 0.12);
                pCtx.beginPath();
                pCtx.moveTo(0, patSize);
                pCtx.lineTo(patSize, 0);
                pCtx.stroke();
              }
              const pat = ctx.createPattern(pCanvas, 'repeat');
              if (pat) {
                ctx.fillStyle = pat;
                ctx.fillRect(regionX, regionY, regionW, regionH);
              }
            }
          } else if (layer.fill.kind === 'gradient' && layer.fill.color2) {
            const ang = ((layer.fill.angle ?? 90) * Math.PI) / 180;
            const g = ctx.createLinearGradient(
              docWidth / 2 - Math.cos(ang) * docWidth * 0.5,
              docHeight / 2 - Math.sin(ang) * docHeight * 0.5,
              docWidth / 2 + Math.cos(ang) * docWidth * 0.5,
              docHeight / 2 + Math.sin(ang) * docHeight * 0.5
            );
            g.addColorStop(0, layer.fill.color);
            g.addColorStop(1, layer.fill.color2);
            ctx.fillStyle = g;
            ctx.fillRect(regionX, regionY, regionW, regionH);
          } else {
            ctx.fillStyle = layer.fill.color;
            ctx.fillRect(regionX, regionY, regionW, regionH);
          }
        } else if (layer.type === 'shape' && layer.shape) {
          const t = layer.transform;
          ctx.translate(t.x + layer.shape.width / 2, t.y + layer.shape.height / 2);
          if (t.rotation) ctx.rotate((t.rotation * Math.PI) / 180);
          ctx.scale((t.flipH ? -1 : 1) * t.scaleX, (t.flipV ? -1 : 1) * t.scaleY);
          ctx.translate(-layer.shape.width / 2, -layer.shape.height / 2);
          drawShape(ctx, layer.shape);
        } else if (layer.type === 'text' && layer.text) {
          const t = layer.transform;
          ctx.translate(t.x, t.y);
          if (t.rotation) ctx.rotate((t.rotation * Math.PI) / 180);
          ctx.scale((t.flipH ? -1 : 1) * t.scaleX, (t.flipV ? -1 : 1) * t.scaleY);
          const fontStyle = layer.text.italic ? 'italic ' : '';
          ctx.font = `${fontStyle}${layer.text.fontWeight || 400} ${layer.text.fontSize}px "${layer.text.fontFamily}"`;
          ctx.fillStyle = layer.text.color;
          ctx.textAlign = layer.text.align;
          ctx.textBaseline = 'top';
          const content = layer.text.allCaps ? layer.text.text.toUpperCase() : layer.text.text;
          const lines = content.split('\n');
          const lh = layer.text.fontSize * (layer.text.lineHeight || 1.2);
          for (let li = 0; li < lines.length; li++) {
            ctx.fillText(lines[li], 0, li * lh);
          }
        } else if ((layer.type === 'pixel' || layer.type === 'smart') && layer.pixelCacheKey) {
          const bmp = workerLayerBitmaps.get(layer.pixelCacheKey);
          if (bmp) {
            const lw = layer.logicalWidth ?? ('width' in bmp ? bmp.width : 1);
            const lh = layer.logicalHeight ?? ('height' in bmp ? bmp.height : 1);
            const t = layer.transform;
            ctx.translate(t.x + lw / 2, t.y + lh / 2);
            if (t.rotation) ctx.rotate((t.rotation * Math.PI) / 180);
            ctx.scale((t.flipH ? -1 : 1) * t.scaleX, (t.flipV ? -1 : 1) * t.scaleY);
            ctx.translate(-lw / 2, -lh / 2);
            if ('close' in bmp) {
              ctx.drawImage(bmp, 0, 0, lw, lh);
            }
          }
        }

        ctx.restore();
      }

      const bitmap = canvas.transferToImageBitmap();
      const resp: TileWorkerResponse = { kind: 'tile-rendered', jobId, tileKey, bitmap };
      (self as unknown as { postMessage: (m: TileWorkerResponse, transfer?: Transferable[]) => void }).postMessage(
        resp,
        [bitmap]
      );
    } catch (err) {
      const resp: TileWorkerResponse = {
        kind: 'tile-error',
        jobId,
        tileKey,
        error: err instanceof Error ? err.message : 'Worker tile render error',
      };
      (self as unknown as { postMessage: (m: TileWorkerResponse) => void }).postMessage(resp);
    }
  };
}
