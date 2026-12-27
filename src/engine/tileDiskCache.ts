/**
 * Bounded IndexedDB disk-backed tile cache for Photoshop D Large-Format Virtual Canvas.
 *
 * When rendered pyramid tiles are evicted from the in-memory RAM LRU cache, raw RGBA bytes
 * (or compressed payloads) spill asynchronously to IndexedDB up to a bounded disk budget
 * that respects real browser storage quotas (`navigator.storage.estimate()`).
 * Never claims unlimited disk space; gracefully disables itself in private/headless runtimes.
 */

export interface DiskTileRecord {
  key: string;
  docId: string;
  version: number;
  width: number;
  height: number;
  bytes: number;
  lastUsed: number;
  data: Uint8Array;
}

export interface DiskTileCacheStats {
  supported: boolean;
  active: boolean;
  diskTiles: number;
  diskBytes: number;
  maxDiskBytes: number;
  quotaBytes: number | null;
  usageBytes: number | null;
  hitCount: number;
  missCount: number;
  spillCount: number;
}

const DB_NAME = 'photoshop_d_tile_cache';
const STORE_NAME = 'pyramid_tiles';
const DB_VERSION = 1;
const DEFAULT_MAX_DISK_BYTES = 256 * 1024 * 1024; // Conservative 256 MB cap (auto-adjusted to real quota)

class DiskBackedTileCache {
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private index = new Map<string, { docId: string; version: number; width: number; height: number; bytes: number; lastUsed: number }>();
  private totalBytes = 0;
  private maxDiskBytes = DEFAULT_MAX_DISK_BYTES;
  private quotaBytes: number | null = null;
  private usageBytes: number | null = null;
  private tick = 1;
  private hitCount = 0;
  private missCount = 0;
  private spillCount = 0;
  private quotaChecked = false;

  isSupported(): boolean {
    return typeof indexedDB !== 'undefined';
  }

  setMaxDiskMb(mb: number): void {
    const safeMb = Math.max(32, Math.min(1024, Math.round(mb)));
    this.maxDiskBytes = safeMb * 1024 * 1024;
  }

  private async refreshStorageEstimate(): Promise<void> {
    if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return;
    try {
      const est = await navigator.storage.estimate();
      if (typeof est.quota === 'number' && est.quota > 0) {
        this.quotaBytes = est.quota;
        // Respect real available quota: never ask for more than 25% of free quota or configured cap
        const freeBytes = Math.max(0, est.quota - (est.usage ?? 0));
        const safeCeiling = Math.max(16 * 1024 * 1024, Math.floor(freeBytes * 0.25));
        this.maxDiskBytes = Math.min(this.maxDiskBytes, safeCeiling);
      }
      if (typeof est.usage === 'number') {
        this.usageBytes = est.usage;
      }
    } catch {
      // Ignore storage estimate denial in restricted origins
    }
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (!this.isSupported()) return Promise.resolve(null);
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
            store.createIndex('docId', 'docId', { unique: false });
          }
        };
        req.onsuccess = () => {
          resolve(req.result);
        };
        req.onerror = () => {
          resolve(null);
        };
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  /**
   * Captures a Canvas2D tile synchronously (before caller resets width/height to 0)
   * and writes its RGBA bytes asynchronously into IndexedDB.
   */
  spillCanvasTile(key: string, docId: string, version: number, canvas: HTMLCanvasElement): void {
    if (!this.isSupported() || !canvas || canvas.width <= 0 || canvas.height <= 0) return;
    if (!this.quotaChecked) {
      this.quotaChecked = true;
      void this.refreshStorageEstimate();
    }
    const width = canvas.width;
    const height = canvas.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    let rgbaCopy: Uint8Array;
    try {
      const img = ctx.getImageData(0, 0, width, height);
      rgbaCopy = new Uint8Array(img.data.buffer.slice(0));
    } catch {
      return;
    }

    const bytes = rgbaCopy.byteLength;
    if (bytes <= 0 || bytes > this.maxDiskBytes * 0.5) return;

    const now = this.tick++;
    const prev = this.index.get(key);
    if (prev) this.totalBytes -= prev.bytes;
    this.index.set(key, { docId, version, width, height, bytes, lastUsed: now });
    this.totalBytes += bytes;
    this.spillCount++;

    const toEvictKeys: string[] = [];
    if (this.totalBytes > this.maxDiskBytes) {
      const sorted = Array.from(this.index.entries()).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      for (const [k, meta] of sorted) {
        if (this.totalBytes <= this.maxDiskBytes * 0.85) break;
        this.totalBytes -= meta.bytes;
        this.index.delete(k);
        toEvictKeys.push(k);
      }
    }

    void this.writeAndPrune(
      { key, docId, version, width, height, bytes, lastUsed: now, data: rgbaCopy },
      toEvictKeys
    );
  }

  private async writeAndPrune(record: DiskTileRecord, evictKeys: string[]): Promise<void> {
    const db = await this.openDb();
    if (!db) return;
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const k of evictKeys) store.delete(k);
      store.put(record);
    } catch {
      // Ignore quota exceeded / private browsing write errors cleanly
    }
  }

  async getCanvasTile(key: string, expectedVersion: number): Promise<HTMLCanvasElement | null> {
    if (!this.isSupported() || typeof document === 'undefined') {
      this.missCount++;
      return null;
    }
    const indexed = this.index.get(key);
    if (!indexed || indexed.version !== expectedVersion) {
      this.missCount++;
      return null;
    }
    const db = await this.openDb();
    if (!db) {
      this.missCount++;
      return null;
    }
    try {
      const record = await new Promise<DiskTileRecord | undefined>((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(key);
        req.onsuccess = () => resolve(req.result as DiskTileRecord | undefined);
        req.onerror = () => resolve(undefined);
      });
      if (!record || record.version !== expectedVersion || !record.data) {
        this.missCount++;
        return null;
      }
      indexed.lastUsed = this.tick++;
      this.hitCount++;
      const canvas = document.createElement('canvas');
      canvas.width = record.width;
      canvas.height = record.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      const clamped = new Uint8ClampedArray(record.data.byteLength);
      clamped.set(record.data);
      ctx.putImageData(new ImageData(clamped, record.width, record.height), 0, 0);
      return canvas;
    } catch {
      this.missCount++;
      return null;
    }
  }

  invalidateDocument(docId: string): void {
    const keysToDelete: string[] = [];
    for (const [k, meta] of this.index) {
      if (meta.docId === docId) {
        this.totalBytes -= meta.bytes;
        this.index.delete(k);
        keysToDelete.push(k);
      }
    }
    if (keysToDelete.length === 0 || !this.isSupported()) return;
    void this.openDb().then((db) => {
      if (!db) return;
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        for (const k of keysToDelete) store.delete(k);
      } catch {
        // Ignore non-fatal IDB delete errors
      }
    });
  }

  clear(): void {
    this.index.clear();
    this.totalBytes = 0;
    if (!this.isSupported()) return;
    void this.openDb().then((db) => {
      if (!db) return;
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).clear();
      } catch {
        // Ignore
      }
    });
  }

  getStats(): DiskTileCacheStats {
    const supported = this.isSupported();
    return {
      supported,
      active: supported && this.maxDiskBytes > 0,
      diskTiles: this.index.size,
      diskBytes: Math.max(0, this.totalBytes),
      maxDiskBytes: this.maxDiskBytes,
      quotaBytes: this.quotaBytes,
      usageBytes: this.usageBytes,
      hitCount: this.hitCount,
      missCount: this.missCount,
      spillCount: this.spillCount,
    };
  }
}

export const tileDiskCache = new DiskBackedTileCache();
