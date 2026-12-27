import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifySaveError,
  describeSaveResult,
  executeAtomicReplace,
  shouldWarnBeforeClosing,
  validateDocumentBytesHeader,
} from '../src/engine/safeSave';
import { inferFormatFromFileName } from '../src/engine/fileHandles';

test('validateDocumentBytesHeader verifies signatures for PSD, PNG, JPEG, WebP, TIFF, BMP, PDF, and JSON', () => {
  const validPsd = new Uint8Array(32);
  validPsd.set([0x38, 0x42, 0x50, 0x53, 0, 1], 0);
  assert.equal(validateDocumentBytesHeader(validPsd, 'psd').ok, true);
  assert.equal(validateDocumentBytesHeader(new Uint8Array(32), 'psd').ok, false);

  const validPng = new Uint8Array(24);
  validPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  assert.equal(validateDocumentBytesHeader(validPng, 'png').ok, true);
  assert.equal(validateDocumentBytesHeader(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'jpg').ok, true);
  assert.equal(
    validateDocumentBytesHeader(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]), 'webp').ok,
    true
  );
  assert.equal(validateDocumentBytesHeader(new Uint8Array([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0]), 'tiff').ok, true);
  const validBmp = new Uint8Array(18);
  validBmp.set([0x42, 0x4d, 0x10, 0x00], 0);
  assert.equal(validateDocumentBytesHeader(validBmp, 'bmp').ok, true);
  assert.equal(validateDocumentBytesHeader(new TextEncoder().encode('%PDF-1.7\n%%EOF'), 'pdf').ok, true);
  assert.equal(validateDocumentBytesHeader(new TextEncoder().encode('{"id":"doc_1"}'), 'psd_d').ok, true);
  assert.equal(validateDocumentBytesHeader(new Uint8Array([]), 'png').ok, false);
});

test('executeAtomicReplace stages temp write, validates bytes, and preserves original file on write failure', async () => {
  const disk = new Map<string, Uint8Array>([['D:/Banner.psd', new TextEncoder().encode('8BPS-OLD')]]);
  const fsMock = {
    async writeTemp(tempPath: string, bytes: Uint8Array) {
      disk.set(tempPath, bytes);
    },
    async syncTemp() {
      // no-op
    },
    async getFileSize(filePath: string) {
      return disk.get(filePath)?.byteLength ?? 0;
    },
    async renameAtomic(tempPath: string, targetPath: string) {
      const staged = disk.get(tempPath);
      if (!staged) throw new Error('Missing temp file');
      disk.set(targetPath, staged);
      disk.delete(tempPath);
    },
    async removeTemp(tempPath: string) {
      disk.delete(tempPath);
    },
  };

  const validPsd = new Uint8Array(32);
  validPsd.set([0x38, 0x42, 0x50, 0x53, 0, 1, 0, 0], 0);
  const okRes = await executeAtomicReplace('D:/Banner.psd', validPsd, 'psd', fsMock);
  assert.equal(okRes.ok, true);
  assert.deepEqual(disk.get('D:/Banner.psd'), validPsd);

  // Simulated corrupt payload must NOT overwrite original
  const badRes = await executeAtomicReplace('D:/Banner.psd', new Uint8Array([1, 2, 3, 4]), 'psd', fsMock);
  assert.equal(badRes.ok, false);
  assert.deepEqual(disk.get('D:/Banner.psd'), validPsd);
});

test('describeSaveResult, classifySaveError, shouldWarnBeforeClosing, and inferFormatFromFileName cover save workflows', () => {
  const flatMsg = describeSaveResult('poster.jpg', 'jpg');
  assert.equal(flatMsg.isFlattened, true);
  assert.ok(flatMsg.summary.includes('poster.jpg'));

  const copyMsg = describeSaveResult('poster-copy.png', 'png', [], { asCopy: true });
  assert.ok(copyMsg.summary.includes('Saved copy'));

  const lockedErr = classifySaveError(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }), 'Banner.psd');
  assert.equal(lockedErr.code, 'file-locked');
  assert.ok(lockedErr.message.includes('Banner.psd'));

  const missingErr = classifySaveError(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), 'Banner.psd');
  assert.equal(missingErr.code, 'not-found');

  assert.equal(shouldWarnBeforeClosing({ dirty: true }), true);
  assert.equal(shouldWarnBeforeClosing({ dirty: false }), false);

  assert.equal(inferFormatFromFileName('photo.jpeg'), 'jpg');
  assert.equal(inferFormatFromFileName('doc.PSB'), 'psb');
  assert.equal(inferFormatFromFileName('layout.pdf'), 'pdf');
});
