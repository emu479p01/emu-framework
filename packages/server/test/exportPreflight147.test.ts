import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AnyMeta, DataContext, Kernel } from '@emu/core';
import { buildServer } from '../src/server.js';
import { hashPassword } from '../src/auth.js';
import { applyErpSample } from './fixtures/erpSample.js';
import { completeTestSetup, TEST_ADMIN_PASSWORD, TEST_SETUP_CODE } from './setupHelper.js';

/**
 * PU 1.4.7: export preflight is a cheap existence probe. These tests pin the boundaries of each cap, that the probe
 * fetches no rows, that filters and scope still apply, and that the real download keeps its behaviour.
 */
describe('PU 1.4.7 export preflight probe', () => {
  let app: FastifyInstance;
  let kernel: Kernel;
  let admin: { cookie: string };
  let carol: { cookie: string };

  const login = async (username: string, password: string) => {
    const res = await app.inject({ method: 'POST', url: '/api/login', payload: { username, password } });
    return { cookie: (res.headers['set-cookie'] as string).split(';')[0]! };
  };

  /** Runs `fn` inside a savepoint that is always rolled back, so each test starts from an empty table. */
  const inSavepoint = (name: string, fn: () => void | Promise<void>) => async () => {
    kernel.db.exec(`SAVEPOINT ${name}`);
    try { await fn(); } finally { kernel.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`); }
  };

  const seedCustomers = (count: number, prefix = 'PF') => {
    kernel.db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO "ERP_CustTable" (accountNum, name) SELECT ?||'-'||i, 'Customer '||i FROM n`).run(count, prefix);
  };

  const seedSales = (count: number) => {
    kernel.db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO "ERP_SalesTable" (salesId) SELECT 'PFE-'||i FROM n`).run(count);
  };

  /** Counts how many times rows of `table` are hydrated into Record objects while `fn` runs. */
  const hydrationsOf = async (table: string, fn: () => Promise<unknown>) => {
    const proto = Object.getPrototypeOf(kernel.context()) as { _query: DataContext['_query'] };
    const original = proto._query;
    let hydrated = 0;
    proto._query = function (this: DataContext, meta, sql, params) {
      if (meta.name === table) hydrated += 1;
      return original.call(this, meta, sql, params);
    };
    try { await fn(); } finally { proto._query = original; }
    return hydrated;
  };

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
    const entity: AnyMeta = {
      kind: 'dataEntity', name: 'ERP_SalesOrderEntity', app: 'erp', model: 'MiniERPApplication', layer: 'SYS', label: 'Sales order entity',
      rootTable: 'ERP_SalesTable', businessKey: ['salesId'], fields: ['salesId', 'custId', 'status', 'orderDate', 'totalAmount'],
      archiveEligible: true, businessDateField: 'orderDate',
      lines: [{ name: 'Lines', table: 'ERP_SalesLine', parentReference: 'salesId', fields: ['itemId', 'qty', 'salesPrice', 'lineAmount'], lineKeys: ['itemId'] }],
    };
    expect(kernel.applyWebArtifacts([...fw, view, report, entity])).toEqual([]);
    kernel.sync();

    // A user with no roles: every export route must refuse it, probe and download alike.
    kernel.context().newRecord('FW_User').setMany({ username: 'carol', passwordHash: hashPassword('pw'), enabled: true }).insert();
    admin = await login('admin', TEST_ADMIN_PASSWORD);
    carol = await login('carol', 'pw');
  });

  afterAll(async () => { await app?.close(); });

  describe('data table export (cap 50,000)', () => {
    const base = '/api/data/ERP_CustTable/export';
    const pf = 'filter.accountNum.contains=PF-';

    it('reports truncation exactly at the cap boundary', inSavepoint('exp_table', async () => {
      seedCustomers(50_000);
      let res = await app.inject({ method: 'GET', url: `${base}?preflight=1&${pf}`, headers: admin });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ truncated: false, cap: 50_000 });
      expect(res.headers['x-emu-export-truncated']).toBeUndefined();
      kernel.db.prepare(`INSERT INTO "ERP_CustTable" (accountNum, name) VALUES ('PF-50001', 'Over the cap')`).run();
      res = await app.inject({ method: 'GET', url: `${base}?preflight=1&${pf}`, headers: admin });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ truncated: true, cap: 50_000 });
      expect(res.headers['x-emu-export-truncated']).toBeUndefined();
    }), 120_000);

    it('keeps the download capped with the truncation header', inSavepoint('exp_table_dl', async () => {
      seedCustomers(50_001);
      const res = await app.inject({ method: 'GET', url: `${base}?format=csv&${pf}`, headers: admin });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-emu-export-truncated']).toBe('50000');
      expect(res.body.replace(/^﻿/, '').trim().split(/\r?\n/)).toHaveLength(50_001);
    }), 120_000);

    it('fetches no rows of the table for the probe', inSavepoint('exp_table_hyd', async () => {
      seedCustomers(10);
      const hydrated = await hydrationsOf('ERP_CustTable', async () => {
        const res = await app.inject({ method: 'GET', url: `${base}?preflight=1`, headers: admin });
        expect(res.json()).toEqual({ truncated: false, cap: 50_000 });
      });
      expect(hydrated).toBe(0);
      // Control: the same counter does see rows when the real download runs.
      const control = await hydrationsOf('ERP_CustTable', () => app.inject({ method: 'GET', url: `${base}?format=csv`, headers: admin }));
      expect(control).toBeGreaterThan(0);
    }));

    it('applies the filter before probing', inSavepoint('exp_table_filter', async () => {
      seedCustomers(50_001);
      const narrow = await app.inject({ method: 'GET', url: `${base}?preflight=1&filter.accountNum.eq=PF-1`, headers: admin });
      expect(narrow.json()).toEqual({ truncated: false, cap: 50_000 });
      const wide = await app.inject({ method: 'GET', url: `${base}?preflight=1&${pf}`, headers: admin });
      expect(wide.json()).toEqual({ truncated: true, cap: 50_000 });
    }), 120_000);

    it('refuses an unsupported filter operator the same way as the download', inSavepoint('exp_table_bad', async () => {
      const probe = await app.inject({ method: 'GET', url: `${base}?preflight=1&filter.accountNum.bogus=x`, headers: admin });
      const download = await app.inject({ method: 'GET', url: `${base}?filter.accountNum.bogus=x`, headers: admin });
      expect(probe.statusCode).toBe(400);
      expect(probe.statusCode).toBe(download.statusCode);
    }));

    it('keeps the permission check on the probe', inSavepoint('exp_table_denied', async () => {
      const probe = await app.inject({ method: 'GET', url: `${base}?preflight=1`, headers: carol });
      const download = await app.inject({ method: 'GET', url: base, headers: carol });
      expect(probe.statusCode).toBeGreaterThanOrEqual(400);
      expect(probe.statusCode).toBe(download.statusCode);
    }));
  });

  describe('data entity export (cap 50,000)', () => {
    const base = '/api/data-entities/ERP_SalesOrderEntity/export';

    it('reports truncation exactly at the root-table cap boundary', inSavepoint('exp_entity', async () => {
      seedSales(50_000);
      let res = await app.inject({ method: 'GET', url: `${base}?preflight=1`, headers: admin });
      expect(res.json()).toEqual({ truncated: false, cap: 50_000 });
      kernel.db.prepare(`INSERT INTO "ERP_SalesTable" (salesId) VALUES ('PFE-OVER')`).run();
      res = await app.inject({ method: 'GET', url: `${base}?preflight=1`, headers: admin });
      expect(res.json()).toEqual({ truncated: true, cap: 50_000 });
    }), 120_000);

    it('keeps the download capped with the truncation header', inSavepoint('exp_entity_dl', async () => {
      seedSales(50_001);
      const res = await app.inject({ method: 'GET', url: `${base}?format=csv`, headers: admin });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-emu-export-truncated']).toBe('50000');
    }), 120_000);

    it('keeps the permission check on the probe', inSavepoint('exp_entity_denied', async () => {
      const probe = await app.inject({ method: 'GET', url: `${base}?preflight=1`, headers: carol });
      const download = await app.inject({ method: 'GET', url: `${base}?format=csv`, headers: carol });
      expect(probe.statusCode).toBeGreaterThanOrEqual(400);
      expect(probe.statusCode).toBe(download.statusCode);
    }));
  });

  describe('view CSV export (cap 3 in this app)', () => {
    const base = '/api/views/ERP_CustomerListView/export';

    it('reports truncation exactly at the cap boundary', inSavepoint('exp_view', async () => {
      seedCustomers(3);
      let res = await app.inject({ method: 'GET', url: `${base}?preflight=1`, headers: admin });
      expect(res.json()).toEqual({ truncated: false, cap: 3 });
      seedCustomers(1, 'MORE');
      res = await app.inject({ method: 'GET', url: `${base}?preflight=1`, headers: admin });
      expect(res.json()).toEqual({ truncated: true, cap: 3 });
    }));

    it('probes with one bounded SELECT and no full result fetch', inSavepoint('exp_view_sql', async () => {
      seedCustomers(5);
      const prepare = vi.spyOn(kernel.db, 'prepare');
      const res = await app.inject({ method: 'GET', url: `${base}?preflight=1`, headers: admin });
      expect(res.json()).toEqual({ truncated: true, cap: 3 });
      const sql = prepare.mock.calls.map(([text]) => text);
      prepare.mockRestore();
      const probe = sql.find((text) => text.startsWith('SELECT 1 FROM ('));
      expect(probe).toMatch(/LIMIT 1 OFFSET \?$/);
      expect(probe).not.toMatch(/ORDER BY/i);
      expect(sql.some((text) => /LIMIT \?$/.test(text))).toBe(false);
    }));

    it('keeps the download capped with the truncation header', inSavepoint('exp_view_dl', async () => {
      seedCustomers(4);
      const res = await app.inject({ method: 'GET', url: `${base}?format=csv`, headers: admin });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-emu-export-truncated']).toBe('3');
      expect(res.body.replace(/^﻿/, '').trim().split(/\r?\n/)).toHaveLength(4);
    }));

    it('keeps the permission check on the probe', inSavepoint('exp_view_denied', async () => {
      const probe = await app.inject({ method: 'GET', url: `${base}?preflight=1`, headers: carol });
      const download = await app.inject({ method: 'GET', url: `${base}?format=csv`, headers: carol });
      expect(probe.statusCode).toBeGreaterThanOrEqual(400);
      expect(probe.statusCode).toBe(download.statusCode);
    }));
  });

  describe('report PDF export (cap 1,000)', () => {
    const base = '/api/report/ERP_CustListReport/pdf';

    it('reports truncation exactly at the cap boundary', inSavepoint('exp_report', async () => {
      seedCustomers(1_000);
      let res = await app.inject({ method: 'GET', url: `${base}?preflight=1`, headers: admin });
      expect(res.json()).toEqual({ truncated: false, cap: 1000 });
      seedCustomers(1, 'MORE');
      res = await app.inject({ method: 'GET', url: `${base}?preflight=1`, headers: admin });
      expect(res.json()).toEqual({ truncated: true, cap: 1000 });
    }), 60_000);

    it('applies declared parameters before probing', inSavepoint('exp_report_param', async () => {
      seedCustomers(1_001);
      const narrow = await app.inject({ method: 'GET', url: `${base}?preflight=1&param.accountNum.eq=PF-1`, headers: admin });
      expect(narrow.json()).toEqual({ truncated: false, cap: 1000 });
      const wide = await app.inject({ method: 'GET', url: `${base}?preflight=1`, headers: admin });
      expect(wide.json()).toEqual({ truncated: true, cap: 1000 });
    }), 60_000);

    it('returns 404 for an unknown record id, with or without the probe', inSavepoint('exp_report_404', async () => {
      seedCustomers(1);
      const probe = await app.inject({ method: 'GET', url: `${base}?preflight=1&id=999999`, headers: admin });
      const download = await app.inject({ method: 'GET', url: `${base}?id=999999`, headers: admin });
      expect(probe.statusCode).toBe(404);
      expect(download.statusCode).toBe(404);
    }));

    it('reports a single record id as not truncated through the probe', inSavepoint('exp_report_id', async () => {
      seedCustomers(2);
      const id = kernel.db.prepare('SELECT id FROM "ERP_CustTable" ORDER BY id LIMIT 1').get() as { id: number };
      const res = await app.inject({ method: 'GET', url: `${base}?preflight=1&id=${id.id}`, headers: admin });
      expect(res.json()).toEqual({ truncated: false, cap: 1000 });
    }));

    it('keeps the permission check on the probe', inSavepoint('exp_report_denied', async () => {
      const probe = await app.inject({ method: 'GET', url: `${base}?preflight=1`, headers: carol });
      const download = await app.inject({ method: 'GET', url: base, headers: carol });
      expect(probe.statusCode).toBeGreaterThanOrEqual(400);
      expect(probe.statusCode).toBe(download.statusCode);
    }));
  });
});
