import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { BACKUP_ZIP_LIMITS, unzipBackupEntries } from '../src/systemMaintenance.js';

const zip = (files: Record<string, Uint8Array>) => Buffer.from(zipSync(files));

describe('backup zip limits', () => {
  it('extracts a backup that is within the limits', () => {
    const files = unzipBackupEntries(zip({ 'manifest.json': strToU8('{}'), 'data.db': new Uint8Array(10) }), { maxEntries: 2, maxUncompressedBytes: 100 });
    expect(Object.keys(files).sort()).toEqual(['data.db', 'manifest.json']);
  });

  it('refuses a zip with more entries than allowed', () => {
    expect(() => unzipBackupEntries(zip({ 'a.txt': strToU8('a'), 'b.txt': strToU8('b') }), { maxEntries: 1, maxUncompressedBytes: 100 })).toThrow('Backup contains too many files');
  });

  it('refuses a zip whose entry expands beyond the uncompressed size limit', () => {
    expect(() => unzipBackupEntries(zip({ 'data.db': new Uint8Array(100) }), { maxEntries: 10, maxUncompressedBytes: 50 })).toThrow('uncompressed size limit');
  });

  it('adds the declared sizes of all entries against the limit', () => {
    expect(() => unzipBackupEntries(zip({ 'a.bin': new Uint8Array(60), 'b.bin': new Uint8Array(60) }), { maxEntries: 10, maxUncompressedBytes: 100 })).toThrow('uncompressed size limit');
  });

  it('ships a default limit that is finite and above a normal backup', () => {
    expect(BACKUP_ZIP_LIMITS.maxEntries).toBeGreaterThan(1000);
    expect(BACKUP_ZIP_LIMITS.maxUncompressedBytes).toBeGreaterThan(512 * 1024 * 1024);
    expect(Number.isFinite(BACKUP_ZIP_LIMITS.maxUncompressedBytes)).toBe(true);
  });
});
