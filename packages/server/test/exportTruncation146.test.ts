import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import pdfMake from 'pdfmake';
import type { AnyMeta, Kernel } from '@emu/core';
import { buildServer } from '../src/server.js';
import { applyErpSample } from './fixtures/erpSample.js';
import { completeTestSetup, TEST_ADMIN_PASSWORD, TEST_SETUP_CODE } from './setupHelper.js';

describe('PU 1.4.6 export truncation (#43)', () => {
  let app: FastifyInstance;
  let kernel: Kernel;
  let headers: { cookie: string };

  beforeAll(async () => {
    app = buildServer({ setupCode: TEST_SETUP_CODE, viewCsvMaxRows: 3 });
    await app.ready();
    await completeTestSetup(app);
    kernel = (app as unknown as { kernel: Kernel }).kernel;
    applyErpSample(kernel);
    const fw = kernel.designerContext().select('FW_WebArtifact').toArray().map((row) => JSON.parse(String(row.f.json)) as AnyMeta);
    const view: AnyMeta = {
      kind: 'view', name: 'ERP_CustomerListView', app: 'erp', model: 'MiniERPApplication', layer: 'SYS', label: 'Customers',
      source: { table: 'ERP_CustTable', alias: 'c' },
      columns: [{ name: 'customer', expression: { type: 'field', ref: 'c.name' } }],
      orderBy: [{ column: 'customer', direction: 'asc' }],
    };
    const report: AnyMeta = {
      kind: 'report', name: 'ERP_CustListReport', app: 'erp', model: 'MiniERPApplication', label: 'Customer list',
      dataSource: 'ERP_CustTable',
      parameters: [{ field: 'accountNum', operator: 'eq', label: 'Account' }],
      bands: [{
        kind: 'detail', height: 16,
        elements: [
          { id: 'account', type: 'field', x: 0, y: 0, width: 100, height: 16, field: 'accountNum' },
          { id: 'name', type: 'field', x: 100, y: 0, width: 200, height: 16, field: 'name' },
        ],
      }],
    };
    expect(kernel.applyWebArtifacts([...fw, view, report])).toEqual([]);
    kernel.sync();
    // 1001 customers: one more than the PDF cap of 1000.
    const insert = kernel.db.prepare('INSERT INTO "ERP_CustTable" (accountNum,name) VALUES (?,?)');
    kernel.db.transaction(() => { for (let index = 1; index <= 1001; index += 1) insert.run(`T${index}`, `Customer ${String(index).padStart(4, '0')}`); })();
    const login = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'admin', password: TEST_ADMIN_PASSWORD } });
    headers = { cookie: String(login.headers['set-cookie']).split(';')[0]! };
  });

  afterEach(() => vi.restoreAllMocks());

  it('reports the View CSV cap through preflight without sending a file', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/views/ERP_CustomerListView/export?preflight=1', headers });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.json()).toEqual({ truncated: true, cap: 3 });
    expect(res.headers['x-emu-export-truncated']).toBeUndefined();
  });

  it('caps a View CSV export and sends the truncation header with the cap', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/views/ERP_CustomerListView/export?format=csv', headers });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['x-emu-export-truncated']).toBe('3');
    const lines = res.body.replace(/^﻿/, '').trim().split(/\r?\n/);
    expect(lines).toHaveLength(4); // header plus the 3 rows that fit the cap
  });

  it('reports the PDF cap through preflight', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/report/ERP_CustListReport/pdf?preflight=1', headers });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ truncated: true, cap: 1000 });
  });

  it('adds the 1,000-row notice and the truncation header to a capped report PDF', async () => {
    const spy = vi.spyOn(pdfMake, 'createPdf');
    const res = await app.inject({ method: 'GET', url: '/api/report/ERP_CustListReport/pdf', headers });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['x-emu-export-truncated']).toBe('1000');
    expect(res.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(spy.mock.calls[0]![0])).toContain('Showing the first 1,000 rows');
  }, 60_000);

  it('adds no notice and no header when the report is under the cap', async () => {
    const spy = vi.spyOn(pdfMake, 'createPdf');
    const res = await app.inject({ method: 'GET', url: '/api/report/ERP_CustListReport/pdf?param.accountNum.eq=T1', headers });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['x-emu-export-truncated']).toBeUndefined();
    expect(JSON.stringify(spy.mock.calls[0]![0])).not.toContain('Showing the first');
  });
});
