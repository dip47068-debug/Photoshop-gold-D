import { PixelBuffer } from './types';

export type ResamplingAlgorithm = 'nearest' | 'bilinear' | 'bicubic' | 'lanczos';

export interface ResamplingAlgorithmOption {
  id: ResamplingAlgorithm;
  label: string;
  description: string;
}

export const RESAMPLING_ALGORITHMS: ResamplingAlgorithmOption[] = [
  {
    id: 'nearest',
    label: 'Nearest Neighbor (Hard Edges)',
    description: 'Zero smoothing; preserves crisp pixel art, barcodes, and hard edges.',
  },
  {
    id: 'bilinear',
    label: 'Bilinear (Fast Smooth)',
    description: 'Linear 2×2 weighted interpolation with low CPU overhead.',
  },
  {
    id: 'bicubic',
    label: 'Bicubic (Sharper Print)',
    description: '4×4 Catmull-Rom cubic spline ideal for photographic enlargement.',
  },
  {
    id: 'lanczos',
    label: 'Lanczos-3 (Maximum Detail)',
    description: '6×6 windowed sinc filter preserving fine edges and print sharpness at 300 DPI.',
  },
];

function clampInt(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function catmullRomWeight(x: number): number {
  const ax = Math.abs(x);
  if (ax >= 2) return 0;
  if (ax < 1) {
    return (1.5 * ax * ax * ax) - (2.5 * ax * ax) + 1;
  }
  return (-0.5 * ax * ax * ax) + (2.5 * ax * ax) - (4 * ax) + 2;
}

function lanczosWeight(x: number, lobes = 3): number {
  const ax = Math.abs(x);
  if (ax < 1e-6) return 1;
  if (ax >= lobes) return 0;
  const pix = Math.PI * ax;
  return (Math.sin(pix) / pix) * (Math.sin(pix / lobes) / (pix / lobes));
}

function resampleNearest(src: PixelBuffer, dstW: number, dstH: number): PixelBuffer {
  const dst = new Uint8ClampedArray(dstW * dstH * 4);
  const sw = src.width;
  const sh = src.height;
  const sData = src.data;
  const scaleX = sw / dstW;
  const scaleY = sh / dstH;

  for (let y = 0; y < dstH; y++) {
    const sy = clampInt(Math.floor((y + 0.5) * scaleY), 0, sh - 1);
    const sRow = sy * sw * 4;
    const dRow = y * dstW * 4;
    for (let x = 0; x < dstW; x++) {
      const sx = clampInt(Math.floor((x + 0.5) * scaleX), 0, sw - 1);
      const si = sRow + sx * 4;
      const di = dRow + x * 4;
      dst[di] = sData[si];
      dst[di + 1] = sData[si + 1];
      dst[di + 2] = sData[si + 2];
      dst[di + 3] = sData[si + 3];
    }
  }
  return { width: dstW, height: dstH, data: dst };
}

function resampleBilinear(src: PixelBuffer, dstW: number, dstH: number): PixelBuffer {
  const dst = new Uint8ClampedArray(dstW * dstH * 4);
  const sw = src.width;
  const sh = src.height;
  const sData = src.data;
  const scaleX = sw / dstW;
  const scaleY = sh / dstH;

  for (let y = 0; y < dstH; y++) {
    const fy = (y + 0.5) * scaleY - 0.5;
    const y0 = clampInt(Math.floor(fy), 0, sh - 1);
    const y1 = clampInt(y0 + 1, 0, sh - 1);
    const wy1 = Math.max(0, Math.min(1, fy - y0));
    const wy0 = 1 - wy1;
    const row0 = y0 * sw * 4;
    const row1 = y1 * sw * 4;
    const dRow = y * dstW * 4;

    for (let x = 0; x < dstW; x++) {
      const fx = (x + 0.5) * scaleX - 0.5;
      const x0 = clampInt(Math.floor(fx), 0, sw - 1);
      const x1 = clampInt(x0 + 1, 0, sw - 1);
      const wx1 = Math.max(0, Math.min(1, fx - x0));
      const wx0 = 1 - wx1;

      const i00 = row0 + x0 * 4;
      const i10 = row0 + x1 * 4;
      const i01 = row1 + x0 * 4;
      const i11 = row1 + x1 * 4;

      const w00 = wx0 * wy0;
      const w10 = wx1 * wy0;
      const w01 = wx0 * wy1;
      const w11 = wx1 * wy1;

      const a00 = sData[i00 + 3] / 255;
      const a10 = sData[i10 + 3] / 255;
      const a01 = sData[i01 + 3] / 255;
      const a11 = sData[i11 + 3] / 255;

      const outA = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;
      const di = dRow + x * 4;
      if (outA <= 1e-6) {
        dst[di] = 0;
        dst[di + 1] = 0;
        dst[di + 2] = 0;
        dst[di + 3] = 0;
      } else {
        const pr =
          sData[i00] * a00 * w00 +
          sData[i10] * a10 * w10 +
          sData[i01] * a01 * w01 +
          sData[i11] * a11 * w11;
        const pg =
          sData[i00 + 1] * a00 * w00 +
          sData[i10 + 1] * a10 * w10 +
          sData[i01 + 1] * a01 * w01 +
          sData[i11 + 1] * a11 * w11;
        const pb =
          sData[i00 + 2] * a00 * w00 +
          sData[i10 + 2] * a10 * w10 +
          sData[i01 + 2] * a01 * w01 +
          sData[i11 + 2] * a11 * w11;

        dst[di] = Math.round(clampInt(pr / outA, 0, 255));
        dst[di + 1] = Math.round(clampInt(pg / outA, 0, 255));
        dst[di + 2] = Math.round(clampInt(pb / outA, 0, 255));
        dst[di + 3] = Math.round(clampInt(outA * 255, 0, 255));
      }
    }
  }
  return { width: dstW, height: dstH, data: dst };
}

function resampleSeparableKernel(
  src: PixelBuffer,
  dstW: number,
  dstH: number,
  radius: number,
  kernel: (x: number) => number
): PixelBuffer {
  const sw = src.width;
  const sh = src.height;
  const sData = src.data;

  // Premultiplied alpha intermediate float buffer for horizontal pass (dstW × sh × 4)
  const tmp = new Float32Array(dstW * sh * 4);
  const scaleX = sw / dstW;
  const supportX = scaleX > 1 ? radius * scaleX : radius;
  const filterScaleX = scaleX > 1 ? 1 / scaleX : 1;

  for (let x = 0; x < dstW; x++) {
    const center = (x + 0.5) * scaleX - 0.5;
    const start = Math.floor(center - supportX);
    const end = Math.ceil(center + supportX);
    const weights: number[] = [];
    const indices: number[] = [];
    let wSum = 0;

    for (let sx = start; sx <= end; sx++) {
      const w = kernel((sx - center) * filterScaleX);
      if (w !== 0) {
        weights.push(w);
        indices.push(clampInt(sx, 0, sw - 1));
        wSum += w;
      }
    }
    if (wSum === 0) {
      weights.push(1);
      indices.push(clampInt(Math.round(center), 0, sw - 1));
      wSum = 1;
    }

    for (let y = 0; y < sh; y++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      const rowOffset = y * sw * 4;
      for (let k = 0; k < weights.length; k++) {
        const w = weights[k] / wSum;
        const si = rowOffset + indices[k] * 4;
        const sa = sData[si + 3] / 255;
        r += sData[si] * sa * w;
        g += sData[si + 1] * sa * w;
        b += sData[si + 2] * sa * w;
        a += sa * w;
      }
      const ti = (y * dstW + x) * 4;
      tmp[ti] = r;
      tmp[ti + 1] = g;
      tmp[ti + 2] = b;
      tmp[ti + 3] = a;
    }
  }

  // Vertical pass into final RGBA PixelBuffer
  const dst = new Uint8ClampedArray(dstW * dstH * 4);
  const scaleY = sh / dstH;
  const supportY = scaleY > 1 ? radius * scaleY : radius;
  const filterScaleY = scaleY > 1 ? 1 / scaleY : 1;

  for (let y = 0; y < dstH; y++) {
    const center = (y + 0.5) * scaleY - 0.5;
    const start = Math.floor(center - supportY);
    const end = Math.ceil(center + supportY);
    const weights: number[] = [];
    const indices: number[] = [];
    let wSum = 0;

    for (let sy = start; sy <= end; sy++) {
      const w = kernel((sy - center) * filterScaleY);
      if (w !== 0) {
        weights.push(w);
        indices.push(clampInt(sy, 0, sh - 1));
        wSum += w;
      }
    }
    if (wSum === 0) {
      weights.push(1);
      indices.push(clampInt(Math.round(center), 0, sh - 1));
      wSum = 1;
    }

    const dRow = y * dstW * 4;
    for (let x = 0; x < dstW; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let k = 0; k < weights.length; k++) {
        const w = weights[k] / wSum;
        const ti = (indices[k] * dstW + x) * 4;
        r += tmp[ti] * w;
        g += tmp[ti + 1] * w;
        b += tmp[ti + 2] * w;
        a += tmp[ti + 3] * w;
      }
      const di = dRow + x * 4;
      const outA = Math.max(0, Math.min(1, a));
      if (outA <= 1e-6) {
        dst[di] = 0;
        dst[di + 1] = 0;
        dst[di + 2] = 0;
        dst[di + 3] = 0;
      } else {
        dst[di] = Math.round(clampInt(r / outA, 0, 255));
        dst[di + 1] = Math.round(clampInt(g / outA, 0, 255));
        dst[di + 2] = Math.round(clampInt(b / outA, 0, 255));
        dst[di + 3] = Math.round(clampInt(outA * 255, 0, 255));
      }
    }
  }

  return { width: dstW, height: dstH, data: dst };
}

/**
 * Resamples an RGBA PixelBuffer cleanly without exceeding browser canvas constraints.
 */
export function resamplePixelBuffer(
  src: PixelBuffer,
  targetWidth: number,
  targetHeight: number,
  algorithm: ResamplingAlgorithm = 'bicubic'
): PixelBuffer {
  const dstW = Math.max(1, Math.round(targetWidth));
  const dstH = Math.max(1, Math.round(targetHeight));
  if (src.width === dstW && src.height === dstH) {
    return {
      width: dstW,
      height: dstH,
      data: new Uint8ClampedArray(src.data),
    };
  }
  switch (algorithm) {
    case 'nearest':
      return resampleNearest(src, dstW, dstH);
    case 'bilinear':
      return resampleBilinear(src, dstW, dstH);
    case 'bicubic':
      return resampleSeparableKernel(src, dstW, dstH, 2, catmullRomWeight);
    case 'lanczos':
      return resampleSeparableKernel(src, dstW, dstH, 3, (x) => lanczosWeight(x, 3));
  }
}

/**
 * Resamples a single-channel 0..255 mask (Layer.mask.data or SelectionMask.data).
 */
export function resampleGrayMask(
  data: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  algorithm: ResamplingAlgorithm = 'bilinear'
): Uint8ClampedArray {
  if (srcW === dstW && srcH === dstH) return new Uint8ClampedArray(data);
  const rgba = new Uint8ClampedArray(srcW * srcH * 4);
  for (let i = 0; i < srcW * srcH; i++) {
    const v = data[i];
    rgba[i * 4] = v;
    rgba[i * 4 + 1] = v;
    rgba[i * 4 + 2] = v;
    rgba[i * 4 + 3] = 255;
  }
  const resampled = resamplePixelBuffer({ width: srcW, height: srcH, data: rgba }, dstW, dstH, algorithm);
  const out = new Uint8ClampedArray(dstW * dstH);
  for (let i = 0; i < dstW * dstH; i++) {
    out[i] = resampled.data[i * 4];
  }
  return out;
}
