use rayon::prelude::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResampleAlgorithm {
    Nearest,
    Bilinear,
    Bicubic,
    Lanczos3,
}

impl ResampleAlgorithm {
    pub fn from_str(raw: &str) -> Self {
        match raw.to_ascii_lowercase().as_str() {
            "nearest" | "nearest-neighbor" => Self::Nearest,
            "bilinear" => Self::Bilinear,
            "lanczos" | "lanczos3" => Self::Lanczos3,
            _ => Self::Bicubic,
        }
    }
}

pub struct TileEngine;

impl TileEngine {
    /// Parallel Rayon-accelerated RGBA tile resampler supporting Nearest, Bilinear, Bicubic, and Lanczos3.
    pub fn resample_rgba(
        src: &[u8],
        src_w: u32,
        src_h: u32,
        dst_w: u32,
        dst_h: u32,
        algorithm: ResampleAlgorithm,
    ) -> Result<Vec<u8>, String> {
        let sw = src_w as usize;
        let sh = src_h as usize;
        let dw = dst_w.max(1) as usize;
        let dh = dst_h.max(1) as usize;
        let expected = sw
            .checked_mul(sh)
            .and_then(|p| p.checked_mul(4))
            .ok_or_else(|| "Source tile dimensions overflow".to_string())?;
        if src.len() < expected || sw == 0 || sh == 0 {
            return Err("Source RGBA buffer is smaller than declared dimensions".to_string());
        }

        let out_len = dw
            .checked_mul(dh)
            .and_then(|p| p.checked_mul(4))
            .ok_or_else(|| "Destination tile dimensions overflow".to_string())?;
        let mut out = vec![0u8; out_len];

        let scale_x = sw as f32 / dw as f32;
        let scale_y = sh as f32 / dh as f32;

        out.par_chunks_mut(dw * 4)
            .enumerate()
            .for_each(|(dy, row)| {
                let sy = (dy as f32 + 0.5) * scale_y - 0.5;
                for dx in 0..dw {
                    let sx = (dx as f32 + 0.5) * scale_x - 0.5;
                    let px = match algorithm {
                        ResampleAlgorithm::Nearest => sample_nearest(src, sw, sh, sx, sy),
                        ResampleAlgorithm::Bilinear => sample_bilinear(src, sw, sh, sx, sy),
                        ResampleAlgorithm::Bicubic => sample_bicubic(src, sw, sh, sx, sy),
                        ResampleAlgorithm::Lanczos3 => sample_lanczos3(src, sw, sh, sx, sy),
                    };
                    let o = dx * 4;
                    row[o] = px[0];
                    row[o + 1] = px[1];
                    row[o + 2] = px[2];
                    row[o + 3] = px[3];
                }
            });

        Ok(out)
    }
}

#[inline]
fn clamp_idx(v: isize, max: usize) -> usize {
    v.clamp(0, max as isize - 1) as usize
}

fn sample_nearest(src: &[u8], w: usize, h: usize, sx: f32, sy: f32) -> [u8; 4] {
    let x = clamp_idx(sx.round() as isize, w);
    let y = clamp_idx(sy.round() as isize, h);
    let i = (y * w + x) * 4;
    [src[i], src[i + 1], src[i + 2], src[i + 3]]
}

fn sample_bilinear(src: &[u8], w: usize, h: usize, sx: f32, sy: f32) -> [u8; 4] {
    let x0 = sx.floor() as isize;
    let y0 = sy.floor() as isize;
    let fx = sx - x0 as f32;
    let fy = sy - y0 as f32;

    let ix0 = clamp_idx(x0, w);
    let ix1 = clamp_idx(x0 + 1, w);
    let iy0 = clamp_idx(y0, h);
    let iy1 = clamp_idx(y0 + 1, h);

    let p00 = (iy0 * w + ix0) * 4;
    let p10 = (iy0 * w + ix1) * 4;
    let p01 = (iy1 * w + ix0) * 4;
    let p11 = (iy1 * w + ix1) * 4;

    let mut res = [0u8; 4];
    for c in 0..4 {
        let top = src[p00 + c] as f32 * (1.0 - fx) + src[p10 + c] as f32 * fx;
        let bot = src[p01 + c] as f32 * (1.0 - fx) + src[p11 + c] as f32 * fx;
        res[c] = (top * (1.0 - fy) + bot * fy).round().clamp(0.0, 255.0) as u8;
    }
    res
}

fn cubic_weight(x: f32) -> f32 {
    let a = -0.5f32;
    let t = x.abs();
    if t <= 1.0 {
        (a + 2.0) * t * t * t - (a + 3.0) * t * t + 1.0
    } else if t < 2.0 {
        a * t * t * t - 5.0 * a * t * t + 8.0 * a * t - 4.0 * a
    } else {
        0.0
    }
}

fn sample_bicubic(src: &[u8], w: usize, h: usize, sx: f32, sy: f32) -> [u8; 4] {
    let bx = sx.floor() as isize;
    let by = sy.floor() as isize;
    let mut acc = [0.0f32; 4];
    let mut wsum = 0.0f32;

    for j in -1..=2 {
        let wy = cubic_weight(sy - (by + j) as f32);
        let iy = clamp_idx(by + j, h);
        for i in -1..=2 {
            let wx = cubic_weight(sx - (bx + i) as f32);
            let weight = wx * wy;
            let ix = clamp_idx(bx + i, w);
            let idx = (iy * w + ix) * 4;
            acc[0] += src[idx] as f32 * weight;
            acc[1] += src[idx + 1] as f32 * weight;
            acc[2] += src[idx + 2] as f32 * weight;
            acc[3] += src[idx + 3] as f32 * weight;
            wsum += weight;
        }
    }

    let inv = if wsum.abs() > 1e-6 { 1.0 / wsum } else { 1.0 };
    [
        (acc[0] * inv).round().clamp(0.0, 255.0) as u8,
        (acc[1] * inv).round().clamp(0.0, 255.0) as u8,
        (acc[2] * inv).round().clamp(0.0, 255.0) as u8,
        (acc[3] * inv).round().clamp(0.0, 255.0) as u8,
    ]
}

fn sinc(x: f32) -> f32 {
    if x.abs() < 1e-5 {
        1.0
    } else {
        let px = std::f32::consts::PI * x;
        px.sin() / px
    }
}

fn lanczos_weight(x: f32, a: f32) -> f32 {
    let ax = x.abs();
    if ax < a {
        sinc(x) * sinc(x / a)
    } else {
        0.0
    }
}

fn sample_lanczos3(src: &[u8], w: usize, h: usize, sx: f32, sy: f32) -> [u8; 4] {
    let a = 3.0f32;
    let bx = sx.floor() as isize;
    let by = sy.floor() as isize;
    let mut acc = [0.0f32; 4];
    let mut wsum = 0.0f32;

    for j in -2..=3 {
        let wy = lanczos_weight(sy - (by + j) as f32, a);
        let iy = clamp_idx(by + j, h);
        for i in -2..=3 {
            let wx = lanczos_weight(sx - (bx + i) as f32, a);
            let weight = wx * wy;
            let ix = clamp_idx(bx + i, w);
            let idx = (iy * w + ix) * 4;
            acc[0] += src[idx] as f32 * weight;
            acc[1] += src[idx + 1] as f32 * weight;
            acc[2] += src[idx + 2] as f32 * weight;
            acc[3] += src[idx + 3] as f32 * weight;
            wsum += weight;
        }
    }

    let inv = if wsum.abs() > 1e-6 { 1.0 / wsum } else { 1.0 };
    [
        (acc[0] * inv).round().clamp(0.0, 255.0) as u8,
        (acc[1] * inv).round().clamp(0.0, 255.0) as u8,
        (acc[2] * inv).round().clamp(0.0, 255.0) as u8,
        (acc[3] * inv).round().clamp(0.0, 255.0) as u8,
    ]
}
