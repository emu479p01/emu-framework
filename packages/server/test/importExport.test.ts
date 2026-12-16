import ExcelJS from 'exceljs';
import { describe, it, expect, beforeAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Kernel } from '@emu/core';
import { buildServer } from '../src/server.js';
import { applyErpSample } from './fixtures/erpSample.js';
import { completeTestSetup, TEST_SETUP_CODE } from './setupHelper.js';
import { safeCsvCell, safeEntityCsvCell, unescapeCsvCell } from '../src/importExport.js';

/** Builds a minimal multipart/form-data body for fastify's inject() (no external deps). */
function buildMultipart(fields: { name: string; value: string }[], file?: { name: string; filename: string; content: Buffer; contentType: string }) {
  const boundary = `----EmuTestBoundary${Date.now()}`;
  const parts: Buffer[] = [];
  for (const f of fields) {
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"\r\n\r\n${f.value}\r\n`),
    );
  }
  if (file) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
      ),
      file.content,
      Buffer.from('\r\n'),
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { boundary, body: Buffer.concat(parts) };
}

describe('import/export', () => {
  it('round-trips apostrophe escaped CSV cells with legacy package compatibility', () => {
    for (const value of ['=1+2', '-5', "'quoted", "  'quoted"]) expect(unescapeCsvCell(safeEntityCsvCell(value), 'apostrophe-v1')).toBe(value);
    expect(safeCsvCell("'Tis")).toBe("'Tis");
    expect(unescapeCsvCell("'=1+2")).toBe('=1+2');
    expect(unescapeCsvCell("''quoted", 'apostrophe-v1')).toBe("'quoted");
  });
  let app: FastifyInstance;
  let cookie: string;

  beforeAll(async () => {
    app = buildServer({ setupCode: TEST_SETUP_CODE });
    await app.ready();
    await completeTestSetup(app);
    applyErpSample((app as unknown as { kernel: Kernel }).kernel);
    const res = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'admin', password: 'Admin-password-123' },
    });
    cookie = res.headers['set-cookie'] as string;
    // seed two customers to export
    await app.inject({
      method: 'POST',
      url: '/api/data/ERP_CustTable',
      headers: auth(),
      payload: { accountNum: 'C001', name: 'Acme Co', email: 'a@acme.test', phone: '111' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/data/ERP_CustTable',
      headers: auth(),
      payload: { accountNum: 'C002', name: 'Beta Co', email: 'b@beta.test', phone: '222' },
    });
  });

  function auth() {
    return { cookie: cookie.split(';')[0] };
  }

  it('exports CSV with headers and rows', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/data/ERP_CustTable/export?format=csv', headers: auth() });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const text = res.body.replace(/^﻿/, '');
    expect(text).toContain('Account');
    expect(text).toContain('C001');
    expect(text).toContain('Acme Co');
  });

  it('searches the same fields in the list and CSV export, excluding date-only matches', async () => {
    const db = (app as unknown as { kernel: Kernel }).kernel.db;
    db.exec('SAVEPOINT search_export');
    try {
      db.exec(`INSERT INTO ERP_SalesTable(salesId,orderDate) VALUES ('DATE-ONLY','2038-02-01'),('SO-2038','2025-01-01')`);
      const url = '/api/data/ERP_SalesTable';
      const list = await app.inject({url:url+'?search=2038',headers:auth()});
      expect(list.json().data.map((row: { salesId:string }) => row.salesId)).toEqual(['SO-2038']);
      const csv = await app.inject({url:url+'/export?format=csv&search=2038',headers:auth()});
      expect(csv.body).toContain('SO-2038');
      expect(csv.body).not.toContain('DATE-ONLY');
    } finally { db.exec('ROLLBACK TO search_export; RELEASE search_export'); }
  });

  it('reports an export preflight without returning a file', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/data/ERP_CustTable/export?preflight=1', headers: auth() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ truncated: false, cap: 50_000 });
    expect(res.headers['content-type']).toContain('application/json');
  });

  it('exports XLSX as a valid workbook', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/data/ERP_CustTable/export?format=xlsx', headers: auth() });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(res.rawPayload.length).toBeGreaterThan(0);
  });

  it('rejects export for unauthenticated requests', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/data/ERP_CustTable/export?format=csv' });
    expect(res.statusCode).toBe(401);
  });

  it('previews a CSV import with suggested field mapping', async () => {
    const csv = 'Account,Name,Email,Phone\nC010,Gamma Co,g@gamma.test,333\n';
    const { boundary, body } = buildMultipart([], {
      name: 'file',
      filename: 'custs.csv',
      content: Buffer.from(csv),
      contentType: 'text/csv',
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/data/ERP_CustTable/import/preview',
      headers: { ...auth(), 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.rowCount).toBe(1);
    expect(json.columns).toEqual(['Account', 'Name', 'Email', 'Phone']);
    const mapping = Object.fromEntries(json.suggestedMapping.map((m: { column: string; field: string | null }) => [m.column, m.field]));
    expect(mapping.Account).toBe('accountNum');
    expect(mapping.Name).toBe('name');
  });

  it('commits a CSV import in insert mode', async () => {
    const csv = 'accountNum,name,email,phone\nC020,Delta Co,d@delta.test,444\n';
    const mapping = JSON.stringify({ accountNum: 'accountNum', name: 'name', email: 'email', phone: 'phone' });
    const { boundary, body } = buildMultipart(
      [
        { name: 'mapping', value: mapping },
        { name: 'mode', value: 'insert' },
      ],
      { name: 'file', filename: 'custs.csv', content: Buffer.from(csv), contentType: 'text/csv' },
    );
    const res = await app.inject({
      method: 'POST',
      url: '/api/data/ERP_CustTable/import/commit',
      headers: { ...auth(), 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.inserted).toBe(1);
    expect(json.failed).toEqual([]);

    const list = await app.inject({ method: 'GET', url: '/api/data/ERP_CustTable?filter.accountNum=C020', headers: auth() });
    expect(list.json().data[0].name).toBe('Delta Co');
  });

  it('commits an upsert import that updates an existing row by key field', async () => {
    const csv = 'accountNum,name,email,phone\nC001,Acme Co Updated,new@acme.test,999\nC030,Epsilon Co,e@eps.test,555\n';
    const mapping = JSON.stringify({ accountNum: 'accountNum', name: 'name', email: 'email', phone: 'phone' });
    const { boundary, body } = buildMultipart(
      [
        { name: 'mapping', value: mapping },
        { name: 'mode', value: 'upsert' },
        { name: 'keyField', value: 'accountNum' },
      ],
      { name: 'file', filename: 'custs.csv', content: Buffer.from(csv), contentType: 'text/csv' },
    );
    const res = await app.inject({
      method: 'POST',
      url: '/api/data/ERP_CustTable/import/commit',
      headers: { ...auth(), 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.updated).toBe(1);
    expect(json.inserted).toBe(1);

    const updated = await app.inject({ method: 'GET', url: '/api/data/ERP_CustTable?filter.accountNum=C001', headers: auth() });
    expect(updated.json().data[0].name).toBe('Acme Co Updated');
  });

  it('reports failed rows without aborting the whole import (missing mandatory field)', async () => {
    const csv = 'accountNum,name\n,Missing Account Name\nC040,Zeta Co\n';
    const mapping = JSON.stringify({ accountNum: 'accountNum', name: 'name' });
    const { boundary, body } = buildMultipart(
      [
        { name: 'mapping', value: mapping },
        { name: 'mode', value: 'insert' },
      ],
      { name: 'file', filename: 'custs.csv', content: Buffer.from(csv), contentType: 'text/csv' },
    );
    const res = await app.inject({
      method: 'POST',
      url: '/api/data/ERP_CustTable/import/commit',
      headers: { ...auth(), 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.inserted).toBe(1);
    expect(json.skipped).toBe(1);
    expect(json.failed).toHaveLength(1);
    expect(json.failed[0].row).toBe(2);
  });
  it('preserves gaps and date-only values in XLSX and reports legacy timestamps without rewriting them', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Orders');
    ws.addRow(['salesId', null, 'custId', 'orderDate']);
    const customer = await app.inject({ method: 'GET', url: '/api/data/ERP_CustTable?filter.accountNum=C001', headers: auth() });
    ws.addRow(['SO-GAP', 'ignored', customer.json().data[0].id, new Date('2026-01-02T00:00:00Z')]);
    const mapping = JSON.stringify({ salesId: 'salesId', custId: 'custId', orderDate: 'orderDate' });
    const { boundary, body } = buildMultipart([{ name: 'mapping', value: mapping }, { name: 'mode', value: 'insert' }],
      { name: 'file', filename: 'orders.xlsx', content: Buffer.from(await wb.xlsx.writeBuffer()), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const res = await app.inject({ method: 'POST', url: '/api/data/ERP_SalesTable/import/commit', headers: { ...auth(), 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: body });
    expect(res.json().inserted, res.body).toBe(1);
    const db = (app as unknown as { kernel: Kernel }).kernel.db;
    const read = db.prepare("SELECT orderDate FROM ERP_SalesTable WHERE salesId='SO-GAP'");
    expect(read.get()).toEqual({ orderDate: '2026-01-02' });
    const stamp = '2026-01-02T00:00:00.000Z';
    db.prepare("UPDATE ERP_SalesTable SET orderDate=? WHERE salesId='SO-GAP'").run(stamp);
    const report = await app.inject({ method: 'GET', url: '/api/system/data-validation-report', headers: auth() });
    expect(report.json().violations, report.body).toContainEqual(expect.objectContaining({ table: 'ERP_SalesTable', field: 'orderDate' }));
    expect(read.get()).toEqual({ orderDate: stamp });
  });

  it('exports formula-like text as literal CSV data', async () => {
    await app.inject({ method: 'POST', url: '/api/data/ERP_CustTable', headers: auth(), payload: { accountNum: 'CSV1', name: '=1+2' } });
    const csv = await app.inject({ method: 'GET', url: '/api/data/ERP_CustTable/export', headers: auth() });
    expect(csv.body).toContain("'=1+2");
  });
});
