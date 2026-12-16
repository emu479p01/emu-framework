import { zipSync, strToU8 } from 'fflate';
import { existsSync } from "node:fs";
import { utimes, writeFile } from 'node:fs/promises';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { FastifyInstance } from 'fastify';
import type { AnyMeta, Kernel } from '@emu/core';
import { buildServer } from '../src/server.js';
import { applyErpSample } from './fixtures/erpSample.js';
import { completeTestSetup, TEST_ADMIN_PASSWORD, TEST_SETUP_CODE } from './setupHelper.js';

function upload(filename:string,mime:string,bytes:Buffer){const boundary=`----EmuEntity${Date.now()}`;return{headers:{'content-type':`multipart/form-data; boundary=${boundary}`},payload:Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`),bytes,Buffer.from(`\r\n--${boundary}--\r\n`)])};}

describe('document Data Entities and archive',()=>{
  let app:FastifyInstance;let kernel:Kernel;let auth:{cookie:string};let root:string;
  beforeAll(async()=>{
    root=await mkdtemp(join(tmpdir(),'emu-entity-'));process.env.EMU_FILE_STORAGE_PATH=join(root,'files');process.env.EMU_ARCHIVE_STORAGE_PATH=join(root,'archive');process.env.EMU_DATA_JOB_PATH=join(root,'data-jobs');
    app=buildServer({setupCode:TEST_SETUP_CODE});await app.ready();await completeTestSetup(app);kernel=(app as FastifyInstance&{kernel:Kernel}).kernel;applyErpSample(kernel);
    const stored=kernel.designerContext().select('FW_WebArtifact').toArray().map((row)=>JSON.parse(String(row.f.json)) as AnyMeta);const entity:AnyMeta={kind:'dataEntity',name:'ERP_SalesOrderEntity',app:'erp',model:'MiniERPApplication',layer:'SYS',label:'Sales order entity',rootTable:'ERP_SalesTable',businessKey:['salesId'],fields:['salesId','custId','status','orderDate','totalAmount'],archiveEligible:true,businessDateField:'orderDate',lines:[{name:'Lines',table:'ERP_SalesLine',parentReference:'salesId',fields:['itemId','qty','salesPrice','lineAmount'],lineKeys:['itemId']}]};
    const errors=kernel.applyWebArtifacts([...stored,entity]);expect(errors).toEqual([]);
    const login=await app.inject({method:'POST',url:'/api/login',payload:{username:'admin',password:TEST_ADMIN_PASSWORD}});auth={cookie:(login.headers['set-cookie'] as string).split(';')[0]};
    const ctx=kernel.context();const customer=ctx.newRecord('ERP_CustTable').setMany({accountNum:'ENT-C',name:'Entity customer'});customer.insert();const item=ctx.newRecord('ERP_InventItem').setMany({itemId:'ENT-I',itemName:'Entity item'});item.insert();const sale=ctx.newRecord('ERP_SalesTable').setMany({salesId:'ENT-SO',custId:customer.id,orderDate:'2020-01-01'});sale.insert();ctx.newRecord('ERP_SalesLine').setMany({salesId:sale.id,itemId:item.id,qty:2,salesPrice:5}).insert();
  });
  afterAll(async()=>{await app.close();delete process.env.EMU_FILE_STORAGE_PATH;delete process.env.EMU_ARCHIVE_STORAGE_PATH;delete process.env.EMU_DATA_JOB_PATH;await rm(root,{recursive:true,force:true});});

  it('exports Header/Line XLSX, stages it, and commits atomically per document',async()=>{
    const exported=await app.inject({method:'GET',url:'/api/data-entities/ERP_SalesOrderEntity/export?format=xlsx',headers:auth});expect(exported.statusCode).toBe(200);expect(exported.rawPayload.subarray(0,2).toString()).toBe('PK');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(exported.rawPayload as unknown as ArrayBuffer);
    const sheet = workbook.getWorksheet('Header')!;
    const dateColumn = (sheet.getRow(1).values as unknown[]).indexOf('orderDate');
    sheet.getRow(2).getCell(dateColumn).value = new Date('2020-01-01T00:00:00Z');
    const multipart=upload('sales.xlsx','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',Buffer.from(await workbook.xlsx.writeBuffer()));const preview=await app.inject({method:'POST',url:'/api/data-entities/ERP_SalesOrderEntity/import/preview',headers:{...auth,...multipart.headers},payload:multipart.payload});expect(preview.statusCode).toBe(200);expect(preview.json()).toMatchObject({documents:1,sources:[{name:'Header',rows:1},{name:'Lines',rows:1}]});
    expect(preview.json().sample[0].orderDate).toBe('2020-01-01');
    const ctx=kernel.context();for(const line of ctx.select('ERP_SalesLine').toArray())line.delete();for(const sale of ctx.select('ERP_SalesTable').toArray())sale.delete();
    const committed=await app.inject({method:'POST',url:'/api/data-entities/ERP_SalesOrderEntity/import/commit',headers:auth,payload:{previewId:preview.json().previewId}});expect(committed.statusCode).toBe(200);expect(committed.json()).toMatchObject({inserted:1,linesInserted:1,failed:0});
    expect(ctx.select('ERP_SalesTable').firstOnly()?.get('orderDate')).toBe('2020-01-01');
  });

  it('archives only an explicitly eligible entity and restores without overwrite',async()=>{
    const saved=await app.inject({method:'PUT',url:'/api/system/archive/policies/ERP_SalesOrderEntity',headers:auth,payload:{businessDateField:'orderDate',ageDays:1,batchSize:10,includeAttachments:true,schedule:'daily',timezone:'Asia/Bangkok'}});expect(saved.statusCode).toBe(200);
    const preview=await app.inject({method:'GET',url:'/api/system/archive/ERP_SalesOrderEntity/preview',headers:auth});expect(preview.json().eligible).toBe(1);
    const run=await app.inject({method:'POST',url:'/api/system/archive/ERP_SalesOrderEntity/run',headers:auth});expect(run.json()).toMatchObject({archived:1,failed:0});expect(kernel.context().select('ERP_SalesTable').toArray()).toHaveLength(0);
    const docs=await app.inject({method:'GET',url:'/api/system/archive/documents?entity=ERP_SalesOrderEntity',headers:auth});const archiveId=docs.json().items[0].archiveId;
    const restored=await app.inject({method:'POST',url:`/api/system/archive/documents/${archiveId}/restore`,headers:auth});expect(restored.json()).toMatchObject({restored:true,inserted:1,linesInserted:1});
    const collision=await app.inject({method:'POST',url:`/api/system/archive/documents/${archiveId}/restore`,headers:auth});expect(collision.statusCode).toBe(409);expect(collision.json().skipped).toBe(true);
  });
  const base = '/api/data-entities/ERP_SalesOrderEntity';
  async function previewFile(name: string, bytes: Buffer) {
    const file = upload(name, 'application/octet-stream', bytes);
    return app.inject({ method: 'POST', url: base + '/import/preview', headers: { ...auth, ...file.headers }, payload: file.payload });
  }
  function commitJob(previewId: string) {
    return app.inject({method:'POST', url: base + '/import/commit', headers:auth, payload:{previewId}});
  }
  it('round trips escaped business keys once and removes completed and failed previews', async () => {
    const db = kernel.db;
    const setKey = db.prepare('UPDATE ERP_SalesTable SET salesId=?');
    setKey.run('=original');
    try {
      const exported = await app.inject({url:base + '/export?format=csv',headers:auth});
      for (const broken of [false, true]) {
        const preview = await previewFile('orders.zip', exported.rawPayload);
        expect(preview.json().sample[0].salesId).toBe('=original');
        const id = preview.json().previewId;
        const job = () => db.prepare('SELECT status,inputPath FROM FW_DataJob WHERE jobId=?').get(id) as {inputPath:string; status:string};
        const path = job().inputPath;
        if (broken) await writeFile(path, 'invalid JSON');
        const result = await commitJob(id);
        if (broken) expect(result.statusCode).toBe(500);
        else expect(result.json()).toMatchObject({inserted:0,updated:1,failed:0,linesUpdated:1});
        expect(job()).toEqual({status:broken ? 'failed':'completed',inputPath:null});
        expect(existsSync(path)).toBe(false);
        expect((await commitJob(id)).statusCode).toBe(410);
      }
    } finally { setKey.run('ENT-SO'); }
  });

  it('converts a spreadsheet date before staging text and rejects dates in numeric cells', async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Header');
    sheet.addRow(['salesId','totalAmount']);
    const date = new Date('2025-10-12T00:00:00Z');
    sheet.addRow([date, 1]);
    const preview = () => book.xlsx.writeBuffer().then(bytes => previewFile('orders.xlsx', Buffer.from(bytes)));
    expect((await preview()).json().sample[0].salesId).toBe('2025-10-12');
    sheet.getCell('B2').value = date;
    expect((await preview()).statusCode).toBe(422);
  });

  it('reports the export cap and truncation before generating the package', async () => {
    const db = kernel.db;
    db.exec('SAVEPOINT cap_test');
    try {
      db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000)
        INSERT INTO ERP_SalesTable(salesId) SELECT 'TEMP-'||i FROM n`);
      const res = await app.inject({url:base + '/export?preflight=1',headers:auth});
      expect(res.json()).toEqual({ truncated:true, cap:50000 });
    } finally { db.exec('ROLLBACK TO cap_test; RELEASE cap_test'); }
  }, 30000);

  it('uses the root business key type on both sheets even when the line foreign key is numeric', async () => {
    const exported = await app.inject({url:base + '/export?format=xlsx', headers:auth});
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(exported.rawPayload as unknown as ArrayBuffer);
    for (const name of ['Header','Lines']) {
      const sheet = book.getWorksheet(name)!;
      const column = (sheet.getRow(1).values as unknown[]).indexOf('salesId');
      sheet.getRow(2).getCell(column).value = new Date('2026-01-01T00:00:00Z');
    }
    const preview = await previewFile('orders.xlsx', Buffer.from(await book.xlsx.writeBuffer()));
    expect(preview.statusCode).toBe(200);
    expect(preview.json().sample[0].salesId).toBe('2026-01-01');
    const result = await commitJob(preview.json().previewId);
    expect(result.json()).toMatchObject({inserted:1, linesInserted:1, failed:0});
  });

  it('returns client errors for malformed or oversized previews', async () => {
    const book = new ExcelJS.Workbook();
    book.addWorksheet('Lines');
    const missing = await previewFile('orders.xlsx', Buffer.from(await book.xlsx.writeBuffer()));
    expect(missing.statusCode).toBe(422);
    expect(missing.json().error).toContain('Header');
    expect((await previewFile('orders.xls',Buffer.from('abc'))).statusCode).toBe(415);
    expect((await previewFile('orders.xlsx',Buffer.from('abc'))).statusCode).toBe(400);
    const manifest = (data:Uint8Array) => previewFile('orders.zip',Buffer.from(zipSync({'manifest.json':data})));
    expect((await manifest(strToU8('{}'))).statusCode).toBe(400);
    expect((await manifest(new Uint8Array(1024*1024+1))).statusCode).toBe(413);
  });

  it('recovers interrupted jobs, expires old previews and removes only old error files at startup', async () => {
    const restarted = buildServer({setupCode: TEST_SETUP_CODE});
    const db = (restarted as FastifyInstance & {kernel: Kernel}).kernel.db;
    const jobs = join(root, 'data-jobs');
    const old = new Date(Date.now() - 8 * 86400000);
    try {
      for (const [id,status] of [['job1','running'],['job2','staged'],['job3','completed']] as const) {
        const input = join(jobs,id+'.json');
        const result = join(jobs,id+'-errors.csv');
        await writeFile(input, '{}');
        await writeFile(result, 'error');
        if (id === 'job3') await utimes(result, old, old);
        db.prepare(`INSERT INTO FW_DataJob(jobId,type,status,createdAt,inputPath,resultPath,requestedBy)
          VALUES(?,'entity-import',?,?,?,?, 'admin')`).run(id,status,old.toISOString(),input,result);
      }
      await restarted.ready();
      expect(db.prepare('SELECT status,inputPath FROM FW_DataJob ORDER BY jobId').all()).toEqual(
        ['failed','expired','completed'].map(status => ({status,inputPath:null})));
      for (const id of ['job1','job2','job3']) {
        expect(existsSync(join(jobs,id+'.json'))).toBe(false);
        expect(existsSync(join(jobs,id+'-errors.csv'))).toBe(id !== 'job3');
      }
    } finally { await restarted.close(); }
  });
});
