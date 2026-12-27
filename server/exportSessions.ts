import fs from "fs";
import path from "path";
import crypto from "crypto";
import zlib from "zlib";

export type ServerExportFormat = "png" | "jpg" | "tiff" | "bigtiff";

export interface ExportSessionMeta {
  sessionId: string;
  fileName: string;
  format: ServerExportFormat;
  width: number;
  height: number;
  dpi: number;
  quality: number;
  includeAlpha: boolean;
  rowsPerBand: number;
  totalBands: number;
  completedBands: number[];
  bytesReceived: number;
  status: "active" | "finalizing" | "completed" | "failed" | "cancelled";
  outputFileName?: string;
  outputSize?: number;
  verified?: boolean;
  verificationMessage?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

const SESSIONS_ROOT = path.resolve(process.cwd(), ".export-sessions");
const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

// IEEE CRC32 lookup for streamed PNG chunks
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

function makePngChunkBuffer(type: string, data: Buffer): Buffer {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  if (data.length > 0) data.copy(chunk, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) {
    crc = CRC32_TABLE[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8);
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
  return chunk;
}

function sanitizeSessionId(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!/^exp_[a-f0-9]{16}$/.test(trimmed)) {
    throw new Error("Malformed export session ID");
  }
  return trimmed;
}

function ensureRootDir(): void {
  if (!fs.existsSync(SESSIONS_ROOT)) {
    fs.mkdirSync(SESSIONS_ROOT, { recursive: true });
  }
}

export function cleanupExpiredExportSessions(): void {
  try {
    ensureRootDir();
    const now = Date.now();
    for (const entry of fs.readdirSync(SESSIONS_ROOT)) {
      const dir = path.join(SESSIONS_ROOT, entry);
      const manifestPath = path.join(dir, "manifest.json");
      try {
        if (!fs.existsSync(manifestPath)) {
          fs.rmSync(dir, { recursive: true, force: true });
          continue;
        }
        const meta = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as ExportSessionMeta;
        if (now - (meta.updatedAt || meta.createdAt || now) > SESSION_TTL_MS) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      } catch {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  } catch {
    // non-fatal cleanup
  }
}

function getSessionDir(sessionId: string): string {
  return path.join(SESSIONS_ROOT, sanitizeSessionId(sessionId));
}

function readManifest(sessionId: string): ExportSessionMeta | null {
  const dir = getSessionDir(sessionId);
  const manifestPath = path.join(dir, "manifest.json");
  if (!fs.existsSync(manifestPath)) return null;
  return JSON.parse(fs.readFileSync(manifestPath, "utf8")) as ExportSessionMeta;
}

function writeManifest(meta: ExportSessionMeta): void {
  const dir = getSessionDir(meta.sessionId);
  const tmpPath = path.join(dir, "manifest.json.tmp");
  const finalPath = path.join(dir, "manifest.json");
  fs.writeFileSync(tmpPath, JSON.stringify(meta, null, 2), "utf8");
  fs.renameSync(tmpPath, finalPath);
}

export function createExportSession(params: {
  fileName?: string;
  format: ServerExportFormat;
  width: number;
  height: number;
  dpi?: number;
  quality?: number;
  includeAlpha?: boolean;
  rowsPerBand: number;
  totalBands: number;
}): ExportSessionMeta {
  cleanupExpiredExportSessions();
  ensureRootDir();

  const width = Math.round(params.width);
  const height = Math.round(params.height);
  const dpi = Math.max(1, Math.min(300, Math.round(params.dpi || 72)));
  const rowsPerBand = Math.max(1, Math.round(params.rowsPerBand));
  const totalBands = Math.max(1, Math.round(params.totalBands));

  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new Error("Invalid document dimensions for server export session");
  }
  const pixels = width * height;
  if (pixels > 4_000_000_000) {
    throw new Error(
      `Requested ${width.toLocaleString()} × ${height.toLocaleString()} px exceeds practical server single-raster disk limits (~16 GB raw). Export Optimized Version or Vector SVG instead.`
    );
  }
  if (!["png", "jpg", "tiff", "bigtiff"].includes(params.format)) {
    throw new Error(`Unsupported server streaming format: ${params.format}`);
  }

  const sessionId = `exp_${crypto.randomBytes(8).toString("hex")}`;
  const dir = path.join(SESSIONS_ROOT, sessionId);
  fs.mkdirSync(dir, { recursive: true });

  const safeBase =
    String(params.fileName || "photoshop_d_export")
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .slice(0, 80) || "photoshop_d_export";

  const meta: ExportSessionMeta = {
    sessionId,
    fileName: safeBase,
    format: params.format,
    width,
    height,
    dpi,
    quality: Math.max(0.1, Math.min(1, params.quality ?? 0.92)),
    includeAlpha: params.includeAlpha ?? params.format !== "jpg",
    rowsPerBand,
    totalBands,
    completedBands: [],
    bytesReceived: 0,
    status: "active",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  writeManifest(meta);
  return meta;
}

export function getExportSession(sessionId: string): ExportSessionMeta | null {
  return readManifest(sessionId);
}

export function writeExportSessionBand(
  sessionId: string,
  bandIndex: number,
  bytes: Buffer
): ExportSessionMeta {
  const meta = readManifest(sessionId);
  if (!meta) throw new Error("Export session not found or expired");
  if (meta.status === "cancelled") throw new Error("Export session was cancelled");
  if (!Number.isInteger(bandIndex) || bandIndex < 0 || bandIndex >= meta.totalBands) {
    throw new Error(`Invalid band index ${bandIndex} (expected 0..${meta.totalBands - 1})`);
  }
  if (!bytes || bytes.byteLength === 0) {
    throw new Error("Empty band payload");
  }

  const dir = getSessionDir(sessionId);
  const bandTmp = path.join(dir, `band_${bandIndex}.bin.tmp`);
  const bandPath = path.join(dir, `band_${bandIndex}.bin`);
  fs.writeFileSync(bandTmp, bytes);
  fs.renameSync(bandTmp, bandPath);

  if (!meta.completedBands.includes(bandIndex)) {
    meta.completedBands.push(bandIndex);
    meta.completedBands.sort((a, b) => a - b);
  }
  meta.bytesReceived += bytes.byteLength;
  meta.updatedAt = Date.now();
  writeManifest(meta);
  return meta;
}

function writeStreamAsync(ws: fs.WriteStream, buf: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ws.write(buf)) {
      resolve();
    } else {
      ws.once("drain", resolve);
      ws.once("error", reject);
    }
  });
}

function filterPngRowSubBuffer(src: Buffer, rowOffset: number, width: number, bpp: 3 | 4, outRow: Buffer): void {
  outRow[0] = 1; // PNG Sub filter
  if (bpp === 4) {
    const rowBytes = width * 4;
    for (let i = 0; i < 4; i++) outRow[1 + i] = src[rowOffset + i];
    for (let i = 4; i < rowBytes; i++) {
      outRow[1 + i] = (src[rowOffset + i] - src[rowOffset + i - 4]) & 0xff;
    }
  } else {
    for (let x = 0; x < width; x++) {
      const sp = rowOffset + x * 4;
      const dp = 1 + x * 3;
      const prevSp = sp - 4;
      outRow[dp] = x === 0 ? src[sp] : (src[sp] - src[prevSp]) & 0xff;
      outRow[dp + 1] = x === 0 ? src[sp + 1] : (src[sp + 1] - src[prevSp + 1]) & 0xff;
      outRow[dp + 2] = x === 0 ? src[sp + 2] : (src[sp + 2] - src[prevSp + 2]) & 0xff;
    }
  }
}

function verifyServerOutputFile(
  filePath: string,
  format: ServerExportFormat,
  expectedW: number,
  expectedH: number
): { ok: boolean; message: string } {
  const stat = fs.statSync(filePath);
  if (stat.size < 16) return { ok: false, message: "Output file truncated (<16 bytes)" };
  const fd = fs.openSync(filePath, "r");
  try {
    const head = Buffer.alloc(64);
    fs.readSync(fd, head, 0, 64, 0);
    const tailLen = Math.min(32, stat.size);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, stat.size - tailLen);

    if (format === "png") {
      const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      if (!head.subarray(0, 8).equals(sig)) return { ok: false, message: "Invalid PNG signature" };
      const w = head.readUInt32BE(16);
      const h = head.readUInt32BE(20);
      if (w !== expectedW || h !== expectedH) {
        return { ok: false, message: `PNG dimension mismatch: got ${w}×${h}, expected ${expectedW}×${expectedH}` };
      }
      const iendSig = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
      if (!tail.subarray(tailLen - 8).equals(iendSig)) {
        return { ok: false, message: "Missing PNG IEND trailer" };
      }
      return { ok: true, message: `Verified PNG ${w}×${h} px (${stat.size} bytes)` };
    }

    if (format === "jpg") {
      if (head[0] !== 0xff || head[1] !== 0xd8) return { ok: false, message: "Invalid JPEG SOI" };
      if (tail[tailLen - 2] !== 0xff || tail[tailLen - 1] !== 0xd9) {
        return { ok: false, message: "Missing JPEG EOI" };
      }
      return { ok: true, message: `Verified JPEG (${stat.size} bytes)` };
    }

    if (format === "tiff") {
      const magic = head.readUInt16LE(2);
      if (head[0] !== 0x49 || head[1] !== 0x49 || (magic !== 42 && magic !== 43)) {
        return { ok: false, message: "Invalid TIFF/BigTIFF header" };
      }
      return { ok: true, message: `Verified ${magic === 43 ? "BigTIFF" : "TIFF"} (${stat.size} bytes)` };
    }

    if (format === "bigtiff") {
      if (head[0] !== 0x49 || head[1] !== 0x49 || head.readUInt16LE(2) !== 43) {
        return { ok: false, message: "Invalid BigTIFF version 43 header" };
      }
      return { ok: true, message: `Verified 64-bit BigTIFF (${stat.size} bytes)` };
    }
  } finally {
    fs.closeSync(fd);
  }
  return { ok: false, message: "Unknown format" };
}

export async function finalizeExportSession(sessionId: string): Promise<ExportSessionMeta> {
  const meta = readManifest(sessionId);
  if (!meta) throw new Error("Export session not found or expired");

  for (let b = 0; b < meta.totalBands; b++) {
    if (!meta.completedBands.includes(b)) {
      throw new Error(`Missing band ${b + 1} of ${meta.totalBands}. Resume upload before finalizing.`);
    }
  }

  meta.status = "finalizing";
  meta.updatedAt = Date.now();
  writeManifest(meta);

  const dir = getSessionDir(sessionId);
  const ext = meta.format === "bigtiff" ? "btf" : meta.format;
  const outputFileName = `${meta.fileName}.${ext}`;
  const outPath = path.join(dir, outputFileName);
  const ws = fs.createWriteStream(outPath);

  try {
    if (meta.format === "png") {
      const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      const bpp: 3 | 4 = meta.includeAlpha ? 4 : 3;
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(meta.width, 0);
      ihdr.writeUInt32BE(meta.height, 4);
      ihdr[8] = 8;
      ihdr[9] = meta.includeAlpha ? 6 : 2;
      ihdr[10] = 0;
      ihdr[11] = 0;
      ihdr[12] = 0;

      const ppm = Math.round(meta.dpi / 0.0254);
      const phys = Buffer.alloc(9);
      phys.writeUInt32BE(ppm, 0);
      phys.writeUInt32BE(ppm, 4);
      phys[8] = 1;

      await writeStreamAsync(ws, signature);
      await writeStreamAsync(ws, makePngChunkBuffer("IHDR", ihdr));
      await writeStreamAsync(ws, makePngChunkBuffer("pHYs", phys));

      const deflate = zlib.createDeflate({ level: 6 });
      const deflateWriteQueue: Promise<void>[] = [];
      deflate.on("data", (compressedChunk: Buffer) => {
        if (compressedChunk.length > 0) {
          deflateWriteQueue.push(writeStreamAsync(ws, makePngChunkBuffer("IDAT", compressedChunk)));
        }
      });

      const deflateDone = new Promise<void>((resolve, reject) => {
        deflate.once("end", resolve);
        deflate.once("error", reject);
      });

      const filteredRow = Buffer.allocUnsafe(meta.width * bpp + 1);
      for (let b = 0; b < meta.totalBands; b++) {
        const bandPath = path.join(dir, `band_${b}.bin`);
        const rawBand = fs.readFileSync(bandPath);
        const rowsInBand = Math.min(meta.rowsPerBand, meta.height - b * meta.rowsPerBand);
        for (let r = 0; r < rowsInBand; r++) {
          filterPngRowSubBuffer(rawBand, r * meta.width * 4, meta.width, bpp, filteredRow);
          if (!deflate.write(Buffer.from(filteredRow))) {
            await new Promise<void>((resolve) => deflate.once("drain", resolve));
          }
        }
      }
      deflate.end();
      await deflateDone;
      await Promise.all(deflateWriteQueue);
      await writeStreamAsync(ws, makePngChunkBuffer("IEND", Buffer.alloc(0)));
    } else if (meta.format === "jpg") {
      // Client uploads already JPEG-encoded chunk stream (chunk_0, chunk_1, ... or band_i)
      for (let b = 0; b < meta.totalBands; b++) {
        const bandPath = path.join(dir, `band_${b}.bin`);
        const bytes = fs.readFileSync(bandPath);
        await writeStreamAsync(ws, bytes);
      }
    } else {
      // TIFF / BigTIFF streamed from raw RGBA bands without holding full image in RAM
      const bandSizes: bigint[] = [];
      let totalPixelBytes = 0n;
      for (let b = 0; b < meta.totalBands; b++) {
        const st = fs.statSync(path.join(dir, `band_${b}.bin`));
        bandSizes.push(BigInt(st.size));
        totalPixelBytes += BigInt(st.size);
      }
      const useBigTiff = meta.format === "bigtiff" || totalPixelBytes > 0xf0000000n;
      const numStrips = meta.totalBands;

      if (useBigTiff) {
        const headerSize = 16n;
        const stripOffsets: bigint[] = [];
        let cursor = headerSize;
        for (let i = 0; i < numStrips; i++) {
          stripOffsets.push(cursor);
          cursor += bandSizes[i];
        }
        const bpsOffset = cursor;
        cursor += 8n;
        const xResOffset = cursor;
        cursor += 8n;
        const yResOffset = cursor;
        cursor += 8n;
        const offsetsNeedExt = numStrips > 1;
        const extOffsetsPos = cursor;
        if (offsetsNeedExt) cursor += BigInt(numStrips) * 8n;
        const extCountsPos = cursor;
        if (offsetsNeedExt) cursor += BigInt(numStrips) * 8n;
        const ifdOffset = cursor;

        const header = Buffer.alloc(16);
        header[0] = 0x49;
        header[1] = 0x49;
        header.writeUInt16LE(43, 2);
        header.writeUInt16LE(8, 4);
        header.writeUInt16LE(0, 6);
        header.writeBigUInt64LE(ifdOffset, 8);
        await writeStreamAsync(ws, header);

        for (let b = 0; b < numStrips; b++) {
          const data = fs.readFileSync(path.join(dir, `band_${b}.bin`));
          await writeStreamAsync(ws, data);
        }

        const metaBuf = Buffer.alloc(24);
        metaBuf.writeUInt16LE(8, 0);
        metaBuf.writeUInt16LE(8, 2);
        metaBuf.writeUInt16LE(8, 4);
        metaBuf.writeUInt16LE(8, 6);
        metaBuf.writeUInt32LE(meta.dpi, 8);
        metaBuf.writeUInt32LE(1, 12);
        metaBuf.writeUInt32LE(meta.dpi, 16);
        metaBuf.writeUInt32LE(1, 20);
        await writeStreamAsync(ws, metaBuf);

        if (offsetsNeedExt) {
          const ext = Buffer.alloc(numStrips * 16);
          for (let i = 0; i < numStrips; i++) {
            ext.writeBigUInt64LE(stripOffsets[i], i * 8);
            ext.writeBigUInt64LE(bandSizes[i], numStrips * 8 + i * 8);
          }
          await writeStreamAsync(ws, ext);
        }

        const numTags = 13;
        const ifd = Buffer.alloc(8 + numTags * 20 + 8);
        let p = 0;
        ifd.writeBigUInt64LE(BigInt(numTags), p);
        p += 8;
        const writeTag = (tag: number, type: number, count: bigint, val: bigint) => {
          ifd.writeUInt16LE(tag, p);
          ifd.writeUInt16LE(type, p + 2);
          ifd.writeBigUInt64LE(count, p + 4);
          ifd.writeBigUInt64LE(val, p + 12);
          p += 20;
        };
        writeTag(256, 4, 1n, BigInt(meta.width));
        writeTag(257, 4, 1n, BigInt(meta.height));
        writeTag(258, 3, 4n, bpsOffset);
        writeTag(259, 3, 1n, 1n);
        writeTag(262, 3, 1n, 2n);
        writeTag(273, 16, BigInt(numStrips), offsetsNeedExt ? extOffsetsPos : stripOffsets[0]);
        writeTag(277, 3, 1n, 4n);
        writeTag(278, 4, 1n, BigInt(meta.rowsPerBand));
        writeTag(279, 16, BigInt(numStrips), offsetsNeedExt ? extCountsPos : bandSizes[0]);
        writeTag(282, 5, 1n, xResOffset);
        writeTag(283, 5, 1n, yResOffset);
        writeTag(296, 3, 1n, 2n);
        writeTag(338, 3, 1n, 2n);
        ifd.writeBigUInt64LE(0n, p);
        await writeStreamAsync(ws, ifd);
      } else {
        let cursor = 8;
        const stripOffsets: number[] = [];
        for (let i = 0; i < numStrips; i++) {
          stripOffsets.push(cursor);
          cursor += Number(bandSizes[i]);
        }
        const bpsOffset = cursor;
        cursor += 8;
        const xResOffset = cursor;
        cursor += 8;
        const yResOffset = cursor;
        cursor += 8;
        const offsetsNeedExt = numStrips > 1;
        const extOffsetsPos = cursor;
        if (offsetsNeedExt) cursor += numStrips * 4;
        const extCountsPos = cursor;
        if (offsetsNeedExt) cursor += numStrips * 4;
        const ifdOffset = cursor;

        const header = Buffer.alloc(8);
        header[0] = 0x49;
        header[1] = 0x49;
        header.writeUInt16LE(42, 2);
        header.writeUInt32LE(ifdOffset, 4);
        await writeStreamAsync(ws, header);

        for (let b = 0; b < numStrips; b++) {
          const data = fs.readFileSync(path.join(dir, `band_${b}.bin`));
          await writeStreamAsync(ws, data);
        }

        const metaBuf = Buffer.alloc(24);
        metaBuf.writeUInt16LE(8, 0);
        metaBuf.writeUInt16LE(8, 2);
        metaBuf.writeUInt16LE(8, 4);
        metaBuf.writeUInt16LE(8, 6);
        metaBuf.writeUInt32LE(meta.dpi, 8);
        metaBuf.writeUInt32LE(1, 12);
        metaBuf.writeUInt32LE(meta.dpi, 16);
        metaBuf.writeUInt32LE(1, 20);
        await writeStreamAsync(ws, metaBuf);

        if (offsetsNeedExt) {
          const ext = Buffer.alloc(numStrips * 8);
          for (let i = 0; i < numStrips; i++) {
            ext.writeUInt32LE(stripOffsets[i], i * 4);
            ext.writeUInt32LE(Number(bandSizes[i]), numStrips * 4 + i * 4);
          }
          await writeStreamAsync(ws, ext);
        }

        const numTags = 13;
        const ifd = Buffer.alloc(2 + numTags * 12 + 4);
        let p = 0;
        ifd.writeUInt16LE(numTags, p);
        p += 2;
        const writeTag = (tag: number, type: number, count: number, val: number) => {
          ifd.writeUInt16LE(tag, p);
          ifd.writeUInt16LE(type, p + 2);
          ifd.writeUInt32LE(count, p + 4);
          ifd.writeUInt32LE(val, p + 8);
          p += 12;
        };
        writeTag(256, 4, 1, meta.width);
        writeTag(257, 4, 1, meta.height);
        writeTag(258, 3, 4, bpsOffset);
        writeTag(259, 3, 1, 1);
        writeTag(262, 3, 1, 2);
        writeTag(273, 4, numStrips, offsetsNeedExt ? extOffsetsPos : stripOffsets[0]);
        writeTag(277, 3, 1, 4);
        writeTag(278, 4, 1, meta.rowsPerBand);
        writeTag(279, 4, numStrips, offsetsNeedExt ? extCountsPos : Number(bandSizes[0]));
        writeTag(282, 5, 1, xResOffset);
        writeTag(283, 5, 1, yResOffset);
        writeTag(296, 3, 1, 2);
        writeTag(338, 3, 1, 2);
        ifd.writeUInt32LE(0, p);
        await writeStreamAsync(ws, ifd);
      }
    }

    await new Promise<void>((resolve, reject) => {
      ws.end(() => resolve());
      ws.once("error", reject);
    });

    const stat = fs.statSync(outPath);
    const check = verifyServerOutputFile(outPath, meta.format, meta.width, meta.height);
    if (!check.ok) {
      meta.status = "failed";
      meta.verified = false;
      meta.verificationMessage = check.message;
      meta.error = check.message;
      meta.updatedAt = Date.now();
      writeManifest(meta);
      throw new Error(`Export verification failed: ${check.message}`);
    }

    meta.status = "completed";
    meta.outputFileName = outputFileName;
    meta.outputSize = stat.size;
    meta.verified = true;
    meta.verificationMessage = check.message;
    meta.updatedAt = Date.now();
    writeManifest(meta);

    // Delete raw intermediate band files once verified output is on disk to save storage
    for (let b = 0; b < meta.totalBands; b++) {
      try {
        fs.unlinkSync(path.join(dir, `band_${b}.bin`));
      } catch {
        // ignore
      }
    }
    return meta;
  } catch (err) {
    try {
      ws.destroy();
    } catch {
      // ignore
    }
    meta.status = "failed";
    meta.error = err instanceof Error ? err.message : "Finalize failed";
    meta.updatedAt = Date.now();
    writeManifest(meta);
    throw err;
  }
}

export function getExportDownloadPath(sessionId: string): { filePath: string; fileName: string; mimeType: string } | null {
  const meta = readManifest(sessionId);
  if (!meta || meta.status !== "completed" || !meta.outputFileName) return null;
  const dir = getSessionDir(sessionId);
  const filePath = path.join(dir, meta.outputFileName);
  if (!fs.existsSync(filePath)) return null;
  const mimeType =
    meta.format === "png"
      ? "image/png"
      : meta.format === "jpg"
        ? "image/jpeg"
        : "image/tiff";
  return { filePath, fileName: meta.outputFileName, mimeType };
}

export function cancelAndDeleteExportSession(sessionId: string): boolean {
  const dir = getSessionDir(sessionId);
  if (!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}
