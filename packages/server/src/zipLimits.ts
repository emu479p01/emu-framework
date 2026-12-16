import { strFromU8 } from 'fflate';
import { inflateRawSync } from 'node:zlib';

export interface ZipLimits { maxEntries: number; maxEntryBytes: number; maxTotalBytes: number; accept?: (name: string) => boolean; entryLimit?: (name: string) => number }
function zipError(message: string, statusCode = 400): Error { return Object.assign(new Error(message), { statusCode }); }

interface ZipEntry { name: string; method: number; size: number; start: number; dataStart: number; dataEnd: number }

/**
 * Read entry boundaries from the central directory. Scanning for local headers is unsafe: a streaming
 * ZIP uses data descriptors, and nested ZIP signatures can appear verbatim inside its deflate data.
 */
function readDirectory(zip: Buffer, maxEntries: number): ZipEntry[] {
  const invalid = () => zipError('Invalid ZIP archive');
  // The last signature is the record XLSX readers use too, and it must close the file.
  const end = zip.lastIndexOf('PK\x05\x06', undefined, 'latin1');
  if (end < 0 || end + 22 > zip.length || end + 22 + zip.readUInt16LE(end + 20) !== zip.length || zip.readUInt32LE(end + 4) !== 0) throw invalid();
  const u64 = (at: number) => { const value = Number(zip.readBigUInt64LE(at)); if (!Number.isSafeInteger(value)) throw invalid(); return value; };
  let count = zip.readUInt16LE(end + 10); let size = zip.readUInt32LE(end + 12); let offset = zip.readUInt32LE(end + 16);
  let directoryEnd = end;
  if (zip.readUInt16LE(end + 8) !== count) throw invalid();
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    if (end < 20 || zip.readUInt32LE(end - 20) !== 0x07064b50) throw invalid();
    directoryEnd = u64(end - 12);
    if (directoryEnd + 56 > end - 20 || zip.readUInt32LE(directoryEnd) !== 0x06064b50) throw invalid();
    count = u64(directoryEnd + 32); size = u64(directoryEnd + 40); offset = u64(directoryEnd + 48);
  }
  if (count > maxEntries) throw zipError('ZIP contains too many files', 413);
  if (offset + size !== directoryEnd) throw invalid();

  const entries: ZipEntry[] = []; const names = new Set<string>(); let at = offset;
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > directoryEnd || zip.readUInt32LE(at) !== 0x02014b50) throw invalid();
    const flags = zip.readUInt16LE(at + 8); const method = zip.readUInt16LE(at + 10);
    let compressed = zip.readUInt32LE(at + 20); let original = zip.readUInt32LE(at + 24); let start = zip.readUInt32LE(at + 42);
    const nameEnd = at + 46 + zip.readUInt16LE(at + 28); const extraEnd = nameEnd + zip.readUInt16LE(at + 30);
    const next = extraEnd + zip.readUInt16LE(at + 32);
    if (next > directoryEnd || flags & 1) throw invalid();
    let zip64 = false;
    for (let field = nameEnd; field + 4 <= extraEnd; field += 4 + zip.readUInt16LE(field + 2)) {
      const fieldEnd = field + 4 + zip.readUInt16LE(field + 2);
      if (fieldEnd > extraEnd) throw invalid();
      if (zip.readUInt16LE(field) !== 1) continue;
      if (zip64) throw invalid();
      zip64 = true;
      let value = field + 4;
      const take = () => { if (value + 8 > fieldEnd) throw invalid(); value += 8; return u64(value - 8); };
      if (original === 0xffffffff) original = take();
      if (compressed === 0xffffffff) compressed = take();
      if (start === 0xffffffff) start = take();
    }
    const rawName = zip.subarray(at + 46, nameEnd);
    const name = strFromU8(rawName, !(flags & 0x800));
    if (names.has(name)) throw zipError('Duplicate ZIP entry');
    names.add(name);
    if (start + 30 > offset || zip.readUInt32LE(start) !== 0x04034b50 || zip.readUInt16LE(start + 8) !== method) throw invalid();
    const localNameEnd = start + 30 + zip.readUInt16LE(start + 26);
    const dataStart = localNameEnd + zip.readUInt16LE(start + 28); const dataEnd = dataStart + compressed;
    if (dataEnd > offset || !zip.subarray(start + 30, localNameEnd).equals(rawName)) throw invalid();
    if (method === 0 && compressed !== original) throw zipError('Invalid stored ZIP size');
    entries.push({ name, method, size: original, start, dataStart, dataEnd });
    at = next;
  }
  if (at !== directoryEnd) throw invalid();
  // Entries that share bytes would let a small archive expand many times over.
  let used = 0;
  for (const entry of [...entries].sort((a, b) => a.start - b.start)) { if (entry.start < used) throw invalid(); used = entry.dataEnd; }
  return entries;
}

/** Inflate one entry, never producing more than `limit` bytes, and check it against the directory. */
function readEntry(zip: Buffer, entry: ZipEntry, limit: number, tooLarge: string): Buffer {
  if (entry.method !== 0 && entry.method !== 8) throw zipError('Unsupported ZIP compression');
  if (entry.size > limit) throw zipError(tooLarge, 413);
  const input = zip.subarray(entry.dataStart, entry.dataEnd);
  let output = input;
  if (entry.method === 8) {
    let result: { buffer: Buffer; engine: { bytesWritten: number } };
    // zlib requires a positive output bound; the length checks below cover an empty entry.
    try { result = inflateRawSync(input, { maxOutputLength: Math.max(limit, 1), info: true }) as unknown as typeof result; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw zipError(tooLarge, 413);
      throw zipError('Invalid ZIP archive');
    }
    if (result.engine.bytesWritten !== input.length) throw zipError('Invalid ZIP archive');
    output = result.buffer;
  }
  if (output.length > limit) throw zipError(tooLarge, 413);
  if (output.length !== entry.size) throw zipError('Invalid ZIP archive');
  return output;
}

const asBuffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Inflate entries one at a time and stop as soon as actual output crosses a limit. */
export function unzipWithLimits(buf: Uint8Array, limits: ZipLimits): Record<string, Uint8Array> {
  const zip = asBuffer(buf); const files: Record<string, Uint8Array> = Object.create(null); let total = 0;
  for (const entry of readDirectory(zip, limits.maxEntries)) {
    if (!(limits.accept?.(entry.name) ?? true)) continue;
    const limit = Math.min(limits.entryLimit?.(entry.name) ?? limits.maxEntryBytes, limits.maxTotalBytes - total);
    const data = readEntry(zip, entry, limit, 'ZIP expands beyond the uncompressed size limit');
    total += data.length;
    files[entry.name] = new Uint8Array(data);
  }
  return files;
}

/** XLSX guard: inflate every entry the central directory lists and count its real output. */
export function validateXlsxZip(buf: Uint8Array, maxTotalBytes: number): void {
  const zip = asBuffer(buf); let total = 0;
  for (const entry of readDirectory(zip, 100_000)) total += readEntry(zip, entry, maxTotalBytes - total, 'XLSX expands beyond the uncompressed size limit').length;
}
