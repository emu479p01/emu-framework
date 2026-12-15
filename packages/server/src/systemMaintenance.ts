import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { strFromU8, unzipSync, zipSync, Zip, ZipDeflate } from 'fflate';
import DatabaseCtor from 'better-sqlite3';
import { CORE_VERSION, type Kernel } from '@emu/core';
import { fontCachePath } from './fontManager.js';
import { lastArtifactReadMetrics, lastMetadataValidationMs } from './designer.js';
import { archiveStoragePath, attachmentStoragePath } from './storagePaths.js';

const BACKUP_FORMAT = 'emuframework-backup';
const BACKUP_SCHEMA_VERSION = 4;
const MAX_BACKUP_BYTES = 512 * 1024 * 1024;
/** Limits on what a backup may expand to. fflate holds every extracted entry in memory, so an oversized backup is refused before it can exhaust memory. */
export interface BackupZipLimits { maxEntries: number; maxUncompressedBytes: number }
export const BACKUP_ZIP_LIMITS: BackupZipLimits = { maxEntries: 100_000, maxUncompressedBytes: 2 * 1024 * 1024 * 1024 };
export function unzipBackupEntries(buffer: Buffer, limits: BackupZipLimits = BACKUP_ZIP_LIMITS): Record<string, Uint8Array> {
  const names = new Set<string>();
  let entries = 0; let declared = 0;
  // The filter sees each entry's declared sizes before it is inflated, so an oversized entry is refused before any allocation.
  const files = unzipSync(buffer, { filter(file) {
    if (names.has(file.name)) throw new Error('Duplicate backup entry');
    names.add(file.name);
    if (file.compression === 0 && file.size !== file.originalSize) throw new Error('Invalid stored backup size');
    entries += 1; declared += file.originalSize;
    if (entries > limits.maxEntries) throw new Error('Backup contains too many files');
    if (declared > limits.maxUncompressedBytes) throw new Error('Backup expands beyond the uncompressed size limit');
    return true;
  } });
  // A declared size can understate the real one, so count the extracted bytes too.
  let extracted = 0; for (const data of Object.values(files)) { extracted += data.length; if (extracted > limits.maxUncompressedBytes) throw new Error('Backup expands beyond the uncompressed size limit'); }
  return files;
}
const REPOSITORY = 'emu479p01/emu-framework';
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

export type BackupComponent = 'full' | 'data' | 'designer' | 'fonts' | 'files' | 'archive';
export type MaintenancePhase = 'preparing' | 'stopping' | 'snapshotting' | 'switching' | 'restoring' | 'verifying' | 'completed' | 'rolling_back' | 'rolled_back' | 'recovery_required';
export type RollbackStatus = 'not_required' | 'running' | 'succeeded' | 'failed';

interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  schemaVersion: number;
  frameworkVersion: string;
  createdAt: string;
  components?: Exclude<BackupComponent, 'full'>[];
  files: { name: string; sha256: string; bytes: number }[];
}

export interface RestoreJob {
  id: string;
  status: 'pending' | 'running' | 'restarting' | 'succeeded' | 'failed';
  components: Exclude<BackupComponent, 'full'>[];
  requestedBy: string;
  requestedAt: string;
  updatedAt: string;
  deployment: UpdateJob['deployment'];
  stagePath: string;
  phase?: MaintenancePhase;
  rollbackStatus?: RollbackStatus;
  recoveryRequired?: boolean;
  recoveryPath?: string;
  error?: string;
}

type RestorePreview = { actor: string; expiresAt: number; manifest: BackupManifest; files: Record<string, Uint8Array>; components: Exclude<BackupComponent, 'full'>[] };
const restorePreviews = new Map<string, RestorePreview>();

export interface UpdateJob {
  id: string;
  status: 'pending' | 'running' | 'restarting' | 'succeeded' | 'failed';
  currentVersion: string;
  targetVersion: string;
  requestedBy: string;
  requestedAt: string;
  updatedAt: string;
  backupPath: string;
  deployment: 'docker' | 'unsupported';
  phase?: MaintenancePhase;
  rollbackStatus?: RollbackStatus;
  recoveryRequired?: boolean;
  recoveryPath?: string;
  error?: string;
}

interface GitHubRelease {
  tag_name: string;
  name?: string;
  body?: string;
  html_url: string;
  published_at?: string;
  prerelease?: boolean;
  draft?: boolean;
}

function deploymentMode(): UpdateJob['deployment'] {
  if (process.env.EMU_DEPLOYMENT_MODE === 'docker') return 'docker';
  return 'unsupported';
}

function statePath(): string {
  return process.env.EMU_UPDATE_STATE_PATH ?? (deploymentMode() === 'docker' ? '/data/update-status.json' : join(root, 'backups', 'update-status.json'));
}

function restoreStatePath(): string {
  return process.env.EMU_RESTORE_STATE_PATH ?? (deploymentMode() === 'docker' ? '/data/restore-status.json' : join(root, 'backups', 'restore-status.json'));
}

function restoreStageDir(): string {
  return process.env.EMU_RESTORE_STAGE_DIR ?? join(backupDir(), 'restore-jobs');
}

function dataDbPath(): string { return process.env.EMU_DB_PATH ?? join(root, 'data.db'); }
function designerDbPath(): string { return process.env.EMU_DESIGNER_DB_PATH ?? join(root, 'designer.db'); }
function secretKeyPath(): string { return process.env.EMU_SECRET_KEY_PATH ?? join(dirname(designerDbPath()), '.emu-secret.key'); }
function fileStoragePath(): string { return attachmentStoragePath(); }

function backupDir(): string {
  return process.env.EMU_BACKUP_DIR ?? (deploymentMode() === 'docker' ? '/data/backups' : join(root, 'backups'));
}

function cleanVersion(value: string): string {
  return value.replace(/^[vV]/, '');
}

function compareVersions(left: string, right: string): number {
  const a = cleanVersion(left).split('.').map(Number);
  const b = cleanVersion(right).split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function publicJob(job: UpdateJob): UpdateJob {
  const { recoveryPath: _recoveryPath, ...safe } = job;
  return { ...safe, error: job.error?.slice(0, 500) };
}

function publicRestoreJob(job: RestoreJob): Omit<RestoreJob, 'recoveryPath' | 'stagePath'> {
  const { recoveryPath: _recoveryPath, stagePath: _stagePath, ...safe } = job;
  return { ...safe, error: job.error?.slice(0, 500) };
}

async function readJob(): Promise<UpdateJob | null> {
  try { return JSON.parse(await readFile(statePath(), 'utf8')) as UpdateJob; }
  catch { return null; }
}

async function writeJob(job: UpdateJob): Promise<void> {
  const target = statePath(); const temporary = `${target}.${process.pid}.tmp`;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(temporary, JSON.stringify(job, null, 2), 'utf8');
  await rename(temporary, target);
}

async function readRestoreJob(): Promise<RestoreJob | null> {
  try { return JSON.parse(await readFile(restoreStatePath(), 'utf8')) as RestoreJob; } catch { return null; }
}

async function writeRestoreJob(job: RestoreJob): Promise<void> {
  const target = restoreStatePath(); const temporary = `${target}.${process.pid}.tmp`;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(temporary, JSON.stringify(job, null, 2), 'utf8');
  await rename(temporary, target);
}

async function latestRelease(): Promise<GitHubRelease> {
  const response = await fetch(`https://api.github.com/repos/${REPOSITORY}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': `EmuFramework/${CORE_VERSION}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw Object.assign(new Error(`Release service returned HTTP ${response.status}`), { statusCode: 502 });
  const release = await response.json() as GitHubRelease;
  if (!release.tag_name || release.draft || release.prerelease) throw Object.assign(new Error('No stable release is available'), { statusCode: 502 });
  return release;
}

async function createBackupArchive(kernel: Kernel, output?: string, component: BackupComponent = 'full'): Promise<{ archive: Buffer; manifest: BackupManifest }> {
  const dir = await mkdtemp(join(tmpdir(), 'emu-backup-'));
  try {
    const components: Exclude<BackupComponent, 'full'>[] = component === 'full' ? ['data', 'designer', 'fonts', 'files', 'archive'] : [component];
    const payload: Record<string, Uint8Array> = {};
    if (components.includes('data')) {
      const path = join(dir, 'data.db'); await kernel.db.backup(path); payload['data.db'] = new Uint8Array(await readFile(path));
    }
    if (components.includes('designer')) {
      const path = join(dir, 'designer.db'); await kernel.designerDb.backup(path); payload['designer.db'] = new Uint8Array(await readFile(path));
    }
    const collectFonts = async (directory: string, prefix = 'fonts'): Promise<void> => {
      if (!existsSync(directory)) return;
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const full = join(directory, entry.name); const name = `${prefix}/${entry.name}`;
        if (entry.isDirectory()) await collectFonts(full, name);
        else if (entry.isFile()) payload[name] = new Uint8Array(await readFile(full));
      }
    };
    if (components.includes('fonts')) await collectFonts(fontCachePath());
    if (components.includes('files')) await collectFonts(fileStoragePath(), 'files');
    if (components.includes('archive')) await collectFonts(archiveStoragePath(), 'archive');
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT, schemaVersion: BACKUP_SCHEMA_VERSION, frameworkVersion: CORE_VERSION,
      createdAt: new Date().toISOString(), components,
      files: Object.entries(payload).map(([name, bytes]) => ({ name, sha256: sha256(bytes), bytes: bytes.length })),
    };
    const archive = Buffer.from(zipSync({
      'manifest.json': new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
      ...payload,
    }, { level: 6 }));
    if (output) { await mkdir(dirname(output), { recursive: true }); await writeFile(output, archive); }
    return { archive, manifest };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/** Streaming download path for large file/archive volumes. SQLite snapshots and
 * hashes are prepared first, then every payload is fed to ZIP in bounded chunks
 * instead of being accumulated in one process-wide payload object. */
async function createBackupDownload(kernel: Kernel, component: BackupComponent): Promise<{ stream: PassThrough; manifest: BackupManifest }> {
  const temp = await mkdtemp(join(tmpdir(), 'emu-backup-stream-')); const components: Exclude<BackupComponent, 'full'>[] = component === 'full' ? ['data','designer','fonts','files','archive'] : [component];
  const entries: Array<{ name: string; path: string; bytes: number; sha256: string }> = [];
  const addFile = async (name: string, path: string) => {
    const hash=createHash('sha256');let bytes=0;for await(const chunk of createReadStream(path)){const data=Buffer.from(chunk);hash.update(data);bytes+=data.length;}entries.push({name,path,bytes,sha256:hash.digest('hex')});
  };
  const collect = async (directory:string,prefix:string):Promise<void>=>{if(!existsSync(directory))return;for(const entry of await readdir(directory,{withFileTypes:true})){const full=join(directory,entry.name);const name=`${prefix}/${entry.name}`;if(entry.isDirectory())await collect(full,name);else if(entry.isFile())await addFile(name,full);}};
  if(components.includes('data')){const path=join(temp,'data.db');await kernel.db.backup(path);await addFile('data.db',path);}
  if(components.includes('designer')){const path=join(temp,'designer.db');await kernel.designerDb.backup(path);await addFile('designer.db',path);}
  if(components.includes('fonts'))await collect(fontCachePath(),'fonts');
  if(components.includes('files'))await collect(fileStoragePath(),'files');
  if(components.includes('archive')){const catalog=catalogPathForBackup();if(existsSync(catalog)){const db=new DatabaseCtor(catalog);try{db.pragma('wal_checkpoint(TRUNCATE)');}finally{db.close();}}await collect(archiveStoragePath(),'archive');}
  const manifest:BackupManifest={format:BACKUP_FORMAT,schemaVersion:BACKUP_SCHEMA_VERSION,frameworkVersion:CORE_VERSION,createdAt:new Date().toISOString(),components,files:entries.map(({name,bytes,sha256})=>({name,bytes,sha256}))};
  const output=new PassThrough();const zip=new Zip((error,data,final)=>{if(error){output.destroy(error);return;}if(data.length)output.write(Buffer.from(data));if(final)output.end();});
  const pushBytes=(name:string,data:Uint8Array)=>{const file=new ZipDeflate(name,{level:6});zip.add(file);file.push(data,true);};pushBytes('manifest.json',new TextEncoder().encode(JSON.stringify(manifest,null,2)));
  void(async()=>{try{for(const entry of entries){const file=new ZipDeflate(entry.name,{level:6});zip.add(file);for await(const chunk of createReadStream(entry.path,{highWaterMark:64*1024}))file.push(new Uint8Array(Buffer.from(chunk)),false);file.push(new Uint8Array(),true);}zip.end();}catch(error){zip.terminate();output.destroy(error instanceof Error?error:new Error(String(error)));}})();
  output.once('close',()=>{void rm(temp,{recursive:true,force:true});}); return{stream:output,manifest};
}

function catalogPathForBackup(): string { return join(archiveStoragePath(), 'catalog.db'); }

async function validateArchive(buffer: Buffer): Promise<{ manifest: BackupManifest; files: Record<string, Uint8Array>; components: Exclude<BackupComponent, 'full'>[] }> {
  if (buffer.length > MAX_BACKUP_BYTES) throw new Error('Backup exceeds the 512 MB safety limit');
  const files = unzipBackupEntries(buffer);
  for (const name of Object.keys(files)) if ((name !== 'manifest.json' && name !== 'data.db' && name !== 'designer.db' && !/^(?:fonts|files|archive)\/(?:[A-Za-z0-9._ -]+\/)*[A-Za-z0-9._ -]+$/.test(name)) || name.includes('..') || name.includes('\\')) throw new Error('Backup contains an unsafe file path');
  if (!files['manifest.json']) throw new Error('Backup is missing manifest.json');
  let manifest: BackupManifest;
  try { manifest = JSON.parse(strFromU8(files['manifest.json'])) as BackupManifest; }
  catch { throw new Error('Backup manifest is invalid JSON'); }
  if (manifest.format !== BACKUP_FORMAT || ![1, 2, 3, BACKUP_SCHEMA_VERSION].includes(manifest.schemaVersion)) throw new Error('Unsupported backup format');
  if (compareVersions(manifest.frameworkVersion, CORE_VERSION) > 0) throw new Error(`Backup requires newer framework ${manifest.frameworkVersion}`);
  const components: Exclude<BackupComponent, 'full'>[] = manifest.schemaVersion < 3
    ? ['data', 'designer', 'fonts']
    : [...new Set(manifest.components ?? [])].filter((item): item is Exclude<BackupComponent, 'full'> => ['data', 'designer', 'fonts', 'files', 'archive'].includes(item));
  if (!components.length) throw new Error('Backup does not declare any components');
  if (components.includes('data') && !files['data.db']) throw new Error('Backup is missing data.db');
  if (components.includes('designer') && !files['designer.db']) throw new Error('Backup is missing designer.db');
  for (const entry of manifest.files) {
    const data = files[entry.name];
    if (!data || data.length !== entry.bytes || sha256(data) !== entry.sha256) throw new Error(`Checksum failed for ${entry.name}`);
  }
  const payloadNames = Object.keys(files).filter((name) => name !== 'manifest.json');
  const declaredNames = new Set(manifest.files.map((entry) => entry.name));
  if (payloadNames.length !== declaredNames.size || payloadNames.some((name) => !declaredNames.has(name))) throw new Error('Backup files do not match its manifest');
  if (!components.includes('data') && files['data.db']) throw new Error('Backup contains undeclared Data component');
  if (!components.includes('designer') && files['designer.db']) throw new Error('Backup contains undeclared Designer component');
  if (!components.includes('fonts') && payloadNames.some((name) => name.startsWith('fonts/'))) throw new Error('Backup contains undeclared Fonts component');
  if (!components.includes('files') && payloadNames.some((name) => name.startsWith('files/'))) throw new Error('Backup contains undeclared Files component');
  if (!components.includes('archive') && payloadNames.some((name) => name.startsWith('archive/'))) throw new Error('Backup contains undeclared Archive component');
  const dir = await mkdtemp(join(tmpdir(), 'emu-validate-'));
  try {
    for (const name of ['data.db', 'designer.db']) {
      if (!files[name]) continue;
      const path = join(dir, name); await writeFile(path, files[name]);
      const db = new DatabaseCtor(path, { readonly: true });
      try {
        const result = db.pragma('integrity_check') as { integrity_check: string }[];
        if (!result.length || result.some((row) => row.integrity_check !== 'ok')) throw new Error(`SQLite integrity check failed for ${name}`);
      } finally { db.close(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
  return { manifest: { ...manifest, components }, files, components };
}

async function launchRestore(job: RestoreJob): Promise<void> {
  if (job.deployment === 'docker') {
    const url = process.env.EMU_UPDATER_URL; const token = process.env.EMU_UPDATER_TOKEN;
    if (!url || !token) throw new Error('Docker restore coordinator is not configured');
    const response = await fetch(`${url.replace(/\/$/, '')}/restore`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: job.id, stagePath: job.stagePath, components: job.components }), signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Docker updater rejected restore (HTTP ${response.status})`);
    return;
  }
  throw new Error('Web restore is not supported on this deployment');
}

async function launchUpdate(job: UpdateJob): Promise<void> {
  if (job.deployment === 'docker') {
    const url = process.env.EMU_UPDATER_URL;
    const token = process.env.EMU_UPDATER_TOKEN;
    if (!url || !token) throw new Error('Docker updater is not configured');
    const response = await fetch(`${url.replace(/\/$/, '')}/update`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: job.id, version: job.targetVersion, backupPath: job.backupPath }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Docker updater rejected the job (HTTP ${response.status})`);
    return;
  }
  throw new Error('Web updates are not supported on this deployment');
}

export function registerSystemMaintenanceRoutes(app: FastifyInstance, kernel: Kernel, requireFrameworkAdmin: (req: FastifyRequest) => string): void {
  app.get('/api/system/database/diagnostics', (req) => {
    requireFrameworkAdmin(req);
    const inspect = (db: Kernel['db']) => {
      const file = (db.pragma('database_list') as { name: string; file: string }[]).find((entry) => entry.name === 'main')?.file ?? '';
      const scalar = (name: string) => Number((db.pragma(name, { simple: true }) as number) ?? 0);
      return {
        file,
        quickCheck: db.pragma('quick_check'),
        journalMode: db.pragma('journal_mode', { simple: true }),
          busyTimeoutMs: scalar('busy_timeout'),
          walAutoCheckpointPages: scalar('wal_autocheckpoint'),
        pageCount: scalar('page_count'),
        pageSize: scalar('page_size'),
        freelistCount: scalar('freelist_count'),
        walBytes: file && existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0,
      };
    };
    return { data: inspect(kernel.db), designer: inspect(kernel.designerDb), metadata: { apply: kernel.lastApplyMetrics, artifactRead: lastArtifactReadMetrics, validationMs: lastMetadataValidationMs }, checkedAt: new Date().toISOString() };
  });
  app.get('/api/system/info', async (req) => {
    requireFrameworkAdmin(req);
    const job = await readJob();
    return { version: CORE_VERSION, backupSchemaVersion: BACKUP_SCHEMA_VERSION, updateChannel: 'stable', deployment: deploymentMode(), updateEnabled: deploymentMode() !== 'unsupported', job: job ? publicJob(job) : null };
  });

  app.get('/api/system/update/latest', async (req) => {
    requireFrameworkAdmin(req);
    const release = await latestRelease();
    if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(release.tag_name)) throw Object.assign(new Error('Latest release tag must use X.Y.Z'), { statusCode: 502 });
    const version = release.tag_name;
    return { currentVersion: CORE_VERSION, latestVersion: version, updateAvailable: compareVersions(version, CORE_VERSION) > 0, name: release.name ?? release.tag_name, notes: (release.body ?? '').slice(0, 10_000), url: release.html_url, publishedAt: release.published_at ?? null, checkedAt: new Date().toISOString() };
  });

  app.get('/api/system/update/status', async (req) => {
    requireFrameworkAdmin(req);
    const job = await readJob(); return { job: job ? publicJob(job) : null };
  });

  app.post('/api/system/update', async (req, reply) => {
    const requestedBy = requireFrameworkAdmin(req);
    if (deploymentMode() !== 'docker') return reply.status(409).send({ error: 'Framework updates require the Docker updater service' });
    if (!existsSync(secretKeyPath())) return reply.status(409).send({ error: 'Persistent .emu-secret.key or EMU_SECRET_KEY_PATH is required before update' });
    const existing = await readJob();
    if (existing && ['pending', 'running', 'restarting'].includes(existing.status)) return reply.status(409).send({ error: 'A framework update is already running', job: publicJob(existing) });
    const release = await latestRelease();
    const targetVersion = release.tag_name;
    if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(targetVersion)) return reply.status(502).send({ error: 'Latest release tag must use X.Y.Z' });
    if (compareVersions(targetVersion, CORE_VERSION) <= 0) return reply.status(409).send({ error: 'The framework is already up to date' });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = join(backupDir(), `before-update-${CORE_VERSION}-${stamp}.emubackup`);
    const { archive } = await createBackupArchive(kernel, backupPath);
    await validateArchive(archive);
    const now = new Date().toISOString();
    const job: UpdateJob = { id: randomUUID(), status: 'pending', phase: 'preparing', rollbackStatus: 'not_required', recoveryRequired: false, currentVersion: CORE_VERSION, targetVersion, requestedBy, requestedAt: now, updatedAt: now, backupPath, deployment: deploymentMode() };
    await writeJob(job);
    try { await launchUpdate(job); }
    catch (error) {
      job.status = 'failed'; job.updatedAt = new Date().toISOString(); job.error = error instanceof Error ? error.message : 'Could not start updater';
      await writeJob(job);
      throw Object.assign(error instanceof Error ? error : new Error(job.error), { statusCode: 503 });
    }
    return reply.status(202).send({ job: publicJob(job) });
  });

  app.get<{ Querystring: { component?: BackupComponent } }>('/api/system/backup/export', async (req, reply) => {
    requireFrameworkAdmin(req);
    const component = req.query.component ?? 'full';
    if (!['full', 'data', 'designer', 'fonts', 'files', 'archive'].includes(component)) return reply.status(400).send({ error: 'Invalid backup component' });
    const { stream } = await createBackupDownload(kernel, component);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    reply.header('Content-Type', 'application/zip');
    reply.header('Content-Disposition', `attachment; filename="emuframework-${component}-${CORE_VERSION}-${stamp}.emubackup"`);
    return reply.send(stream);
  });

  app.post('/api/system/backup/validate', async (req, reply) => {
    requireFrameworkAdmin(req);
    const file = await req.file({ limits: { fileSize: MAX_BACKUP_BYTES } });
    if (!file) return reply.status(400).send({ error: 'No backup uploaded' });
    try { return { ok: true, manifest: (await validateArchive(await file.toBuffer())).manifest }; }
    catch (error) { return reply.status(422).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.post('/api/system/backup/restore/preview', async (req, reply) => {
    const actor = requireFrameworkAdmin(req);
    const file = await req.file({ limits: { fileSize: MAX_BACKUP_BYTES } });
    if (!file) return reply.status(400).send({ error: 'No backup uploaded' });
    try {
      const parsed = await validateArchive(await file.toBuffer());
      const previewId = randomUUID(); const expiresAt = Date.now() + 10 * 60_000;
      restorePreviews.set(previewId, { actor, expiresAt, ...parsed });
      return {
        previewId, expiresAt: new Date(expiresAt).toISOString(), manifest: parsed.manifest, components: parsed.components,
        warnings: parsed.components.includes('data') ? ['Restoring Data also restores users, security, and sessions. You may need to sign in with credentials from the backup.'] : [],
      };
    } catch (error) { return reply.status(422).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.post<{ Body: { previewId?: string; confirmation?: string } }>('/api/system/backup/restore', async (req, reply) => {
    const actor = requireFrameworkAdmin(req);
    if (req.body?.confirmation !== 'RESTORE') return reply.status(400).send({ error: "Type 'RESTORE' to confirm" });
    const preview = req.body?.previewId ? restorePreviews.get(req.body.previewId) : undefined;
    if (!preview || preview.expiresAt < Date.now()) return reply.status(410).send({ error: 'Restore preview expired; upload the backup again' });
    if (preview.actor !== actor) return reply.status(403).send({ error: 'Restore preview belongs to another user' });
    const existing = await readRestoreJob();
    if (existing && ['pending', 'running', 'restarting'].includes(existing.status)) return reply.status(409).send({ error: 'A restore is already running', job: publicRestoreJob(existing) });
    const id = randomUUID(); const stagePath = join(restoreStageDir(), id); await mkdir(stagePath, { recursive: true });
    for (const [name, bytes] of Object.entries(preview.files)) {
      if (name === 'manifest.json') continue;
      const target = join(stagePath, ...name.split('/')); await mkdir(dirname(target), { recursive: true }); await writeFile(target, bytes);
    }
    const now = new Date().toISOString();
    const job: RestoreJob = { id, status: 'pending', phase: 'preparing', rollbackStatus: 'not_required', recoveryRequired: false, components: preview.components, requestedBy: actor, requestedAt: now, updatedAt: now, deployment: deploymentMode(), stagePath };
    await writeRestoreJob(job); restorePreviews.delete(req.body.previewId!);
    try { await launchRestore(job); }
    catch (error) {
      job.status = 'failed'; job.updatedAt = new Date().toISOString(); job.error = error instanceof Error ? error.message : String(error); await writeRestoreJob(job);
      return reply.status(503).send({ error: job.error, job: publicRestoreJob(job) });
    }
    return reply.status(202).send({ job: publicRestoreJob(job) });
  });

  app.get('/api/system/backup/restore/status', async (req) => {
    requireFrameworkAdmin(req); const job = await readRestoreJob(); return { job: job ? publicRestoreJob(job) : null };
  });
}
