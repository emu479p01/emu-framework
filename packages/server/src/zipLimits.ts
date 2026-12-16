import { Unzip, UnzipInflate, UnzipPassThrough, unzipSync } from 'fflate';

export interface ZipLimits { maxEntries: number; maxEntryBytes: number; maxTotalBytes: number; accept?: (name: string) => boolean; entryLimit?: (name: string) => number }
function zipError(message: string, statusCode = 400): Error { return Object.assign(new Error(message), { statusCode }); }

/** Inflate entries incrementally and stop as soon as actual output crosses a limit. */
export function unzipWithLimits(buf: Uint8Array, limits: ZipLimits): Record<string, Uint8Array> {
  const names = new Set<string>(); const files: Record<string, Uint8Array> = Object.create(null);
  let entries = 0; let total = 0; let failure: Error | undefined;
  const stream = new Unzip((file) => {
    if (failure) return;
    if (names.has(file.name)) { failure = zipError('Duplicate ZIP entry'); return; }
    names.add(file.name); entries += 1;
    if (entries > limits.maxEntries) { failure = zipError('ZIP contains too many files', 413); return; }
    if (file.compression === 0 && file.size !== file.originalSize) { failure = zipError('Invalid stored ZIP size'); return; }
    const keep = limits.accept?.(file.name) ?? true;
    if (!keep) return;
    if (file.compression !== 0 && file.compression !== 8) { failure = zipError('Unsupported ZIP compression'); return; }
    const chunks: Uint8Array[] = []; let entryBytes = 0;
    file.ondata = (err, data, final) => {
      if (err) { failure = zipError('Invalid ZIP archive'); return; }
      entryBytes += data.length; total += data.length;
      if (entryBytes > (limits.entryLimit?.(file.name) ?? limits.maxEntryBytes) || total > limits.maxTotalBytes) { failure = zipError('ZIP expands beyond the uncompressed size limit', 413); return; }
      chunks.push(data);
      if (final) files[file.name] = concat(chunks, entryBytes);
    };
    try { file.start(); } catch { failure = zipError('Invalid ZIP archive'); }
  });
  stream.register(UnzipInflate); stream.register(UnzipPassThrough);
  try {
    // Small slices bound transient decompressor output and permit prompt limit checks.
    for (let offset = 0; offset < buf.length && !failure; offset += 64 * 1024) stream.push(buf.subarray(offset, Math.min(offset + 64 * 1024, buf.length)), offset + 64 * 1024 >= buf.length);
  } catch { failure ??= zipError('Invalid ZIP archive'); }
  if (failure) throw failure;
  if (buf.length && names.size === 0) throw zipError('Invalid ZIP archive');
  return files;
}
function concat(chunks: Uint8Array[], length: number): Uint8Array { const out = new Uint8Array(length); let offset = 0; for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; } return out; }

/** XLSX guard: count real streaming output, then compare names with the central directory. */
export function validateXlsxZip(buf: Uint8Array, maxTotalBytes: number): void {
  const names: string[] = []; const seen = new Set<string>(); let total = 0; let failure: Error | undefined;
  const stream = new Unzip((file) => {
    if (seen.has(file.name)) { failure = zipError('XLSX ZIP entries do not match'); return; }
    seen.add(file.name);
    names.push(file.name);
    if (names.length > 100_000) { failure = zipError('XLSX contains too many files', 413); return; }
    if (file.compression === 0 && file.size !== file.originalSize) { failure = zipError('Invalid XLSX archive'); return; }
    file.ondata = (err, data) => { if (err) failure = zipError('Invalid XLSX archive'); else if ((total += data.length) > maxTotalBytes) failure = zipError('XLSX expands beyond the uncompressed size limit', 413); };
    try { file.start(); } catch { failure = zipError('Invalid XLSX archive'); }
  });
  stream.register(UnzipInflate); stream.register(UnzipPassThrough);
  try { for (let i = 0; i < buf.length && !failure; i += 64 * 1024) stream.push(buf.subarray(i, Math.min(i + 64 * 1024, buf.length)), i + 64 * 1024 >= buf.length); } catch { failure ??= zipError('Invalid XLSX archive'); }
  if (failure) throw failure;
  try {
    const centralNames: string[] = [];
    unzipSync(buf, { filter(file) { centralNames.push(file.name); return false; } });
    if (centralNames.length !== names.length || centralNames.some((name, index) => name !== names[index])) throw zipError('XLSX ZIP entries do not match');
  } catch (error) { if ((error as { statusCode?: number })?.statusCode) throw error; throw zipError('Invalid XLSX archive'); }
}
