import { expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { unzipWithLimits, validateXlsxZip } from '../src/zipLimits.js';

it('bounds the manifest, entry count and combined output independently', () => {
  const zip = zipSync({ 'manifest.json': new Uint8Array(32), 'Header.csv': new Uint8Array(64) });
  const limits = { maxEntries: 2, maxTotalBytes: 96, maxEntryBytes: 64 };
  expect(unzipWithLimits(zip, limits)['Header.csv']).toHaveLength(64);
  for (const change of [{ maxEntries: 1 }, { maxTotalBytes: 95 }, { maxEntryBytes: 63 },
    { entryLimit: (name: string) => name === 'manifest.json' ? 31 : 64 }]) {
    expect(() => unzipWithLimits(zip, { ...limits, ...change })).toThrow(expect.objectContaining({ statusCode: 413 }));
  }
  expect(() => validateXlsxZip(zip, 95)).toThrow(expect.objectContaining({ statusCode: 413 }));
  expect(() => validateXlsxZip(zip, 96)).not.toThrow();
});
