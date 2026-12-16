import { recoverArchiveCatalog } from '../src/archive.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import type { AnyMeta, Kernel } from '@emu/core';
import { buildServer } from '../src/server.js';
import { applyErpSample } from './fixtures/erpSample.js';
import { completeTestSetup, TEST_ADMIN_PASSWORD, TEST_SETUP_CODE } from './setupHelper.js';

// Runs once while an archive payload is being written, i.e. between reading a document and deleting it.
const hook = vi.hoisted(() => ({ duringWrite: undefined as undefined | { salesId: string; run: () => void } }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
    if (hook.duringWrite && String(args[1]).includes(hook.duringWrite.salesId)) { const { run } = hook.duringWrite; hook.duringWrite = undefined; run(); }
    return actual.writeFile(...args);
  } };
});

async function countFiles(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) total += entry.isDirectory() ? await countFiles(join(dir, entry.name)) : 1;
  return total;
}

describe('archive and restore are atomic and repeatable', () => {
  let app: FastifyInstance; let kernel: Kernel; let auth: { cookie: string }; let root: string; let catalogPath: string;
  const runArchive = () => app.inject({ method: 'POST', url: '/api/system/archive/ERP_SalesOrderEntity/run', headers: auth });
  const documents = async (salesId: string) => (await app.inject({ method: 'GET', url: `/api/system/archive/documents?entity=ERP_SalesOrderEntity&q=${salesId}`, headers: auth })).json().items as Array<{ archiveId: string; restoredAt: string | null }>;
  const liveSalesIds = () => kernel.context().select('ERP_SalesTable').toArray().map((row) => String(row.get('salesId')));
  const liveLines = (salesId: string) => (kernel.db.prepare('SELECT COUNT(*) n FROM "ERP_SalesLine" l JOIN "ERP_SalesTable" s ON s.id=l.salesId WHERE s.salesId=?').get(salesId) as { n: number }).n;
  const catalogCount = (salesId: string) => { const catalog = new Database(catalogPath); try { return (catalog.prepare('SELECT COUNT(*) n FROM documents WHERE businessKey LIKE ?').get(`%${salesId}%`) as { n: number }).n; } finally { catalog.close(); } };
  function createSale(salesId: string): void {
    const ctx = kernel.context();
    const customer = ctx.newRecord('ERP_CustTable').setMany({ accountNum: `${salesId}-C`, name: 'Atomicity customer' }); customer.insert();
    const item = ctx.newRecord('ERP_InventItem').setMany({ itemId: `${salesId}-I`, itemName: 'Atomicity item' }); item.insert();
    const sale = ctx.newRecord('ERP_SalesTable').setMany({ salesId, custId: customer.id, orderDate: '2020-01-01' }); sale.insert();
    ctx.newRecord('ERP_SalesLine').setMany({ salesId: sale.id, itemId: item.id, qty: 1, salesPrice: 5 }).insert();
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'emu-archive-atomic-'));
    process.env.EMU_FILE_STORAGE_PATH = join(root, 'files'); process.env.EMU_ARCHIVE_STORAGE_PATH = join(root, 'archive'); process.env.EMU_DATA_JOB_PATH = join(root, 'data-jobs');
    catalogPath = join(root, 'archive', 'catalog.db');
    app = buildServer({ setupCode: TEST_SETUP_CODE }); await app.ready(); await completeTestSetup(app); kernel = (app as FastifyInstance & { kernel: Kernel }).kernel; applyErpSample(kernel);
    const stored = kernel.designerContext().select('FW_WebArtifact').toArray().map((row) => JSON.parse(String(row.f.json)) as AnyMeta);
    const entity: AnyMeta = { kind: 'dataEntity', name: 'ERP_SalesOrderEntity', app: 'erp', model: 'MiniERPApplication', layer: 'SYS', label: 'Sales order entity', rootTable: 'ERP_SalesTable', businessKey: ['salesId'], fields: ['salesId', 'custId', 'status', 'orderDate', 'totalAmount'], archiveEligible: true, businessDateField: 'orderDate', lines: [{ name: 'Lines', table: 'ERP_SalesLine', parentReference: 'salesId', fields: ['itemId', 'qty', 'salesPrice', 'lineAmount'], lineKeys: ['itemId'] }] };
    expect(kernel.applyWebArtifacts([...stored, entity])).toEqual([]);
    const login = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'admin', password: TEST_ADMIN_PASSWORD } }); auth = { cookie: (login.headers['set-cookie'] as string).split(';')[0] };
    const policy = await app.inject({ method: 'PUT', url: '/api/system/archive/policies/ERP_SalesOrderEntity', headers: auth, payload: { businessDateField: 'orderDate', ageDays: 1, batchSize: 10, includeAttachments: true, schedule: 'daily', timezone: 'Asia/Bangkok' } });
    expect(policy.statusCode).toBe(200);
  });
  afterAll(async () => {
    await app.close(); delete process.env.EMU_FILE_STORAGE_PATH; delete process.env.EMU_ARCHIVE_STORAGE_PATH; delete process.env.EMU_DATA_JOB_PATH; await rm(root, { recursive: true, force: true });
  });

  it('archives, restores and archives the same document again', async () => {
    createSale('RT-1');
    expect((await runArchive()).json()).toMatchObject({ archived: 1, failed: 0 });
    expect(liveSalesIds()).not.toContain('RT-1');
    const [first] = await documents('RT-1');
    const restored = await app.inject({ method: 'POST', url: `/api/system/archive/documents/${first.archiveId}/restore`, headers: auth });
    expect(restored.json()).toMatchObject({ restored: true, inserted: 1, linesInserted: 1 });
    expect(liveSalesIds()).toContain('RT-1');
    expect((await runArchive()).json()).toMatchObject({ archived: 1, failed: 0 });
    expect(liveSalesIds()).not.toContain('RT-1');
    const docs = await documents('RT-1');
    expect(docs).toHaveLength(2);
    expect(docs.filter((doc) => doc.restoredAt)).toHaveLength(1);
    const policy = kernel.db.prepare('SELECT lastRunAt FROM "FW_ArchivePolicy" WHERE entityName=?').get('ERP_SalesOrderEntity') as { lastRunAt: string };
    expect(policy.lastRunAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('a failing catalog write rolls the live deletes back and leaves no payload file', async () => {
    createSale('INJ-1');
    const payloadDir = join(root, 'archive', 'documents', 'ERP_SalesOrderEntity'); const filesBefore = await countFiles(payloadDir);
    const injector = new Database(catalogPath);
    try {
      injector.exec(`CREATE TRIGGER inject_catalog_insert BEFORE INSERT ON documents BEGIN SELECT RAISE(ABORT, 'injected catalog failure'); END;`);
      const failed = await runArchive();
      expect(failed.json()).toMatchObject({ archived: 0, failed: 1 });
      expect(failed.json().errors[0].error).toContain('injected catalog failure');
      expect(liveSalesIds()).toContain('INJ-1'); expect(liveLines('INJ-1')).toBe(1);
      expect(catalogCount('INJ-1')).toBe(0);
      expect(await countFiles(payloadDir)).toBe(filesBefore);
      injector.exec('DROP TRIGGER inject_catalog_insert');
    } finally { injector.close(); }
    expect((await runArchive()).json()).toMatchObject({ archived: 1, failed: 0 });
    expect(liveSalesIds()).not.toContain('INJ-1'); expect(catalogCount('INJ-1')).toBe(1);
  });

  it('a failing live delete keeps the document live and writes no catalog row', async () => {
    createSale('INJ-2');
    kernel.db.exec(`CREATE TRIGGER inject_line_delete BEFORE DELETE ON "ERP_SalesLine" BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END;`);
    try {
      expect((await runArchive()).json()).toMatchObject({ archived: 0, failed: 1 });
      expect(liveSalesIds()).toContain('INJ-2'); expect(liveLines('INJ-2')).toBe(1);
      expect(catalogCount('INJ-2')).toBe(0);
    } finally { kernel.db.exec('DROP TRIGGER inject_line_delete'); }
    expect((await runArchive()).json()).toMatchObject({ archived: 1, failed: 0 });
  });

  it('a failing restore step leaves the document archived and the catalog unchanged', async () => {
    createSale('RS-1');
    expect((await runArchive()).json()).toMatchObject({ archived: 1, failed: 0 });
    const [doc] = await documents('RS-1');
    const injector = new Database(catalogPath);
    try {
      injector.exec(`CREATE TRIGGER inject_restore_flag BEFORE UPDATE OF restoredAt ON documents WHEN NEW.restoredAt IS NOT NULL BEGIN SELECT RAISE(ABORT, 'injected restore failure'); END;`);
      const failed = await app.inject({ method: 'POST', url: `/api/system/archive/documents/${doc.archiveId}/restore`, headers: auth });
      expect(failed.statusCode).toBeGreaterThanOrEqual(500);
      expect(liveSalesIds()).not.toContain('RS-1'); expect(liveLines('RS-1')).toBe(0);
      expect(injector.prepare('SELECT restoredAt FROM documents WHERE archiveId=?').get(doc.archiveId)).toEqual({ restoredAt: null });
      injector.exec('DROP TRIGGER inject_restore_flag');
    } finally { injector.close(); }
    const restored = await app.inject({ method: 'POST', url: `/api/system/archive/documents/${doc.archiveId}/restore`, headers: auth });
    expect(restored.json()).toMatchObject({ restored: true, inserted: 1, linesInserted: 1 });
    expect(liveSalesIds()).toContain('RS-1');
  });

  it.each([
    ['a changed line', (salesId: string) => kernel.db.prepare('UPDATE "ERP_SalesLine" SET qty=qty+1 WHERE salesId=(SELECT id FROM "ERP_SalesTable" WHERE salesId=?)').run(salesId)],
    ['a changed header', (salesId: string) => kernel.db.prepare('UPDATE "ERP_SalesTable" SET totalAmount=999 WHERE salesId=?').run(salesId)],
    ['a new line', (salesId: string) => kernel.db.prepare('INSERT INTO "ERP_SalesLine" (salesId,itemId,qty) SELECT salesId,itemId,2 FROM "ERP_SalesLine" WHERE salesId=(SELECT id FROM "ERP_SalesTable" WHERE salesId=?)').run(salesId)],
  ])('skips a document with %s during the archive', async (name, change) => {
    const salesId = `CH-${name.split(' ').pop()}-${name.split(' ')[1]!.slice(0, 2)}`;
    createSale(salesId);
    const payloadDir = join(root, 'archive', 'documents', 'ERP_SalesOrderEntity');
    hook.duringWrite = { salesId, run: () => { change(salesId); } };
    expect((await runArchive()).json()).toMatchObject({ skipped: 1, failed: 0 });
    expect(liveSalesIds()).toContain(salesId); expect(liveLines(salesId)).toBeGreaterThan(0);
    expect(catalogCount(salesId)).toBe(0);
    for (const file of await readdir(payloadDir)) expect(await readFile(join(payloadDir, file), 'utf8')).not.toContain(salesId);
    expect((await runArchive()).json()).toMatchObject({ archived: 1, skipped: 0, failed: 0 });
  });

  it('refuses a second run of the same entity while one is in progress', async () => {
    createSale('PAR-1');
    const results = await Promise.all([runArchive(), runArchive()]);
    expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
    expect(results.find((result) => result.statusCode === 409)!.json()).toEqual({ error: 'Archive already running for this entity' });
    expect(catalogCount('PAR-1')).toBe(1);
  });

  it('repairs catalog writes left by interrupted live transactions exactly once', async () => {
    const catalog = new Database(catalogPath);
    try {
      catalog.exec("INSERT INTO documents VALUES ('pending-restore','test','key',NULL,'pending.json','test',1,'test','test',NULL)");
      const doc = { archiveId: 'pending-restore' };
      kernel.db.prepare("INSERT INTO FW_ArchiveUndo VALUES (?, 'restore', NULL)").run(doc.archiveId);
      catalog.prepare("UPDATE documents SET restoredAt='interrupted' WHERE archiveId=?").run(doc.archiveId);
      kernel.db.prepare("INSERT INTO FW_ArchiveUndo VALUES ('unfinished', 'archive', NULL)").run();
      catalog.exec("INSERT INTO documents VALUES ('unfinished','test','key',NULL,'unfinished.json','test',1,'test','test',NULL)");
      recoverArchiveCatalog(kernel);
      recoverArchiveCatalog(kernel);
      expect(catalog.prepare('SELECT restoredAt FROM documents WHERE archiveId=?').get(doc.archiveId)).toEqual({ restoredAt: null });
      expect(catalog.prepare("SELECT 1 FROM documents WHERE archiveId='unfinished'").get()).toBeUndefined();
      expect(kernel.db.prepare('SELECT 1 FROM FW_ArchiveUndo').get()).toBeUndefined();
    } finally { catalog.close(); }
  });
});
