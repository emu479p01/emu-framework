import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { strToU8, unzipSync, Zip, ZipDeflate, zipSync } from 'fflate';
import { unzipWithLimits, validateXlsxZip } from '../src/zipLimits.js';

/** Same writer as the streaming backup download: local sizes are zero and data descriptors follow. */
function streamingZip(files: Record<string, Uint8Array>): Uint8Array {
  const chunks: Uint8Array[] = [];
  const zip = new Zip((error, data) => { if (error) throw error; chunks.push(data); });
  for (const [name, bytes] of Object.entries(files)) {
    const file = new ZipDeflate(name, { level: 6 }); zip.add(file); file.push(bytes, false); file.push(new Uint8Array(), true);
  }
  zip.end();
  return Buffer.concat(chunks);
}
const LIMITS = { maxEntries: 10, maxTotalBytes: 1024 * 1024, maxEntryBytes: 1024 * 1024 };
const status = (statusCode: number) => expect.objectContaining({ statusCode });

/** Offset of the first central directory record. */
const central = (zip: Buffer) => zip.readUInt32LE(zip.length - 22 + 16);

it('bounds the manifest, entry count and combined output independently', () => {
  const zip = zipSync({ 'manifest.json': new Uint8Array(32), 'Header.csv': new Uint8Array(64) });
  const limits = { maxEntries: 2, maxTotalBytes: 96, maxEntryBytes: 64 };
  expect(unzipWithLimits(zip, limits)['Header.csv']).toHaveLength(64);
  for (const change of [{ maxEntries: 1 }, { maxTotalBytes: 95 }, { maxEntryBytes: 63 },
    { entryLimit: (name: string) => name === 'manifest.json' ? 31 : 64 }]) {
    expect(() => unzipWithLimits(zip, { ...limits, ...change })).toThrow(status(413));
  }
  expect(() => validateXlsxZip(zip, 95)).toThrow(status(413));
  expect(() => validateXlsxZip(zip, 96)).not.toThrow();
});

it('reads a streaming ZIP whose raw deflate blocks hold nested ZIP signatures', () => {
  // Random bytes force stored blocks, so the nested headers appear verbatim in the outer archive.
  const nested = zipSync({ 'word/media/a.png': randomBytes(40_000), 'word/document.xml': randomBytes(40_000), 'word/media/b.png': randomBytes(40_000) }, { level: 0 });
  const files = { 'files/a.zip': nested, 'files/a.docx': nested, 'files/empty.bin': new Uint8Array() };
  const zip = streamingZip(files);
  const out = unzipWithLimits(zip, LIMITS);
  expect(Object.keys(out)).toEqual(Object.keys(files));
  for (const [name, bytes] of Object.entries(files)) expect(Buffer.from(out[name]).equals(Buffer.from(bytes))).toBe(true);
  expect(() => validateXlsxZip(zip, LIMITS.maxTotalBytes)).not.toThrow();
});

it('counts real inflated bytes even when the declared size is forged', () => {
  const zip = Buffer.from(zipSync({ 'a.bin': new Uint8Array(5000) }));
  zip.writeUInt32LE(10, central(zip) + 24);
  expect(() => unzipWithLimits(zip, { ...LIMITS, maxEntryBytes: 100 })).toThrow(status(413));
  expect(() => validateXlsxZip(zip, 100)).toThrow(status(413));
  expect(() => unzipWithLimits(zip, LIMITS)).toThrow(status(400));
});

it('refuses truncated, inconsistent and overlapping entries', () => {
  const build = () => Buffer.from(zipSync({ 'a.bin': randomBytes(100), 'b.bin': randomBytes(100) }));
  const edits: Array<(zip: Buffer, cd: number) => void> = [
    (zip, cd) => { zip.writeUInt32LE(zip.readUInt32LE(cd + 20) - 1, cd + 20); }, // compressed stream cut short
    (zip, cd) => { zip.writeUInt32LE(zip.readUInt32LE(cd + 20) + 1, cd + 20); }, // unconsumed bytes
    (zip, cd) => { zip.writeUInt32LE(101, cd + 24); }, // shorter than declared
    (zip, cd) => { zip.writeUInt32LE(zip.length, cd + 20); }, // past the central directory
    (zip, cd) => { zip.write('x', cd + 46); }, // local and central names differ
    (zip, cd) => { zip.writeUInt32LE(0, cd + 46 + 5 + 42); zip.write('a', cd + 46 + 5 + 46); }, // shared local data
    (zip) => { zip.writeUInt16LE(1, zip.length - 22 + 10); }, // entry count lies
  ];
  for (const edit of edits) {
    const zip = build(); edit(zip, central(zip));
    expect(() => unzipWithLimits(zip, LIMITS)).toThrow(status(400));
  }
  expect(() => unzipWithLimits(build().subarray(0, 150), LIMITS)).toThrow(status(400));
  expect(() => unzipWithLimits(strToU8('not a zip'), LIMITS)).toThrow(status(400));
});

it('still accepts what unzipSync accepts from the other fflate writer', () => {
  const zip = zipSync({ 'ชื่อ.txt': strToU8('สวัสดี'), 'stored.bin': [new Uint8Array(3), { level: 0 }] }, { comment: 'note' });
  expect(unzipWithLimits(zip, LIMITS)).toEqual(unzipSync(zip));
});
