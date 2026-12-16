import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Kernel } from '@emu/core';
import { buildServer } from '../src/server.js';
import { applyErpSample } from './fixtures/erpSample.js';
import { completeTestSetup, TEST_ADMIN_PASSWORD, TEST_SETUP_CODE } from './setupHelper.js';

const FIVE_MINUTES = 5 * 60 * 1000;

describe('PU 1.4.6 data validation report (#59)', () => {
  let app: FastifyInstance;
  let headers: { cookie: string };

  beforeAll(async () => {
    app = buildServer({ setupCode: TEST_SETUP_CODE });
    await app.ready();
    await completeTestSetup(app);
    const kernel = (app as unknown as { kernel: Kernel }).kernel;
    applyErpSample(kernel);
    // 20,000 customers. Every tenth account number is 25 characters, over the maxLength of 20: 2,000 violations.
    const insert = kernel.db.prepare('INSERT INTO "ERP_CustTable" (accountNum,name) VALUES (?,?)');
    kernel.db.transaction(() => {
      for (let index = 1; index <= 20_000; index += 1) {
        insert.run(index % 10 === 0 ? `LONG${index}`.padEnd(25, 'x') : `A${index}`, `Name ${index}`);
      }
    })();
    const login = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'admin', password: TEST_ADMIN_PASSWORD } });
    headers = { cookie: String(login.headers['set-cookie']).split(';')[0]! };
  });

  afterEach(() => vi.restoreAllMocks());

  const report = (query = '') => app.inject({ method: 'GET', url: `/api/system/data-validation-report${query}`, headers });

  it('lets /api/me finish before a scan of 20,000 rows', async () => {
    const order: string[] = [];
    const scan = report('?refresh=1').then((res) => { order.push('report'); return res; });
    const me = app.inject({ method: 'GET', url: '/api/me', headers }).then((res) => { order.push('me'); return res; });
    const [scanned, meRes] = await Promise.all([scan, me]);
    expect(meRes.statusCode).toBe(200);
    expect(scanned.statusCode, scanned.body).toBe(200);
    expect(order).toEqual(['me', 'report']);
  }, 60_000);

  it('reports the full count and serves later pages from the same scan', async () => {
    const first = await report('?refresh=1');
    expect(first.statusCode, first.body).toBe(200);
    const page1 = first.json();
    expect(page1.count).toBe(2000);
    expect(page1.violations).toHaveLength(500);
    expect(page1.nextOffset).toBe(500);
    expect(page1.truncated).toBe(false);
    expect(typeof page1.scannedAt).toBe('string');
    expect(page1.violations[0]).toEqual(expect.objectContaining({ table: 'ERP_CustTable', field: 'accountNum' }));

    const page2 = (await report('?offset=500')).json();
    expect(page2.scannedAt).toBe(page1.scannedAt);
    expect(page2.count).toBe(2000);
    expect(page2.violations).toHaveLength(500);
    expect(page2.nextOffset).toBe(1000);

    const last = (await report('?offset=1500')).json();
    expect(last.scannedAt).toBe(page1.scannedAt);
    expect(last.violations).toHaveLength(500);
    expect(last.nextOffset).toBeNull();
  }, 60_000);

  it('does not rescan later pages even after the cache expires, but rescans the first page', async () => {
    const base = Date.now();
    const cached = (await report('?refresh=1')).json();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(base + FIVE_MINUTES + 60_000);
    const laterPage = (await report('?offset=500')).json();
    expect(laterPage.scannedAt).toBe(cached.scannedAt);
    const expired = (await report()).json();
    expect(expired.scannedAt).not.toBe(cached.scannedAt);
    spy.mockRestore();
  }, 60_000);

  it('uses the cached scan for a repeat request inside the five-minute window', async () => {
    const cached = (await report('?refresh=1')).json();
    const again = (await report()).json();
    expect(again.scannedAt).toBe(cached.scannedAt);
  }, 60_000);

  it('forces a new scan with refresh=1', async () => {
    const before = (await report('?refresh=1')).json();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(before.scannedAt) + 1000);
    const after = (await report('?refresh=1')).json();
    spy.mockRestore();
    expect(after.scannedAt).not.toBe(before.scannedAt);
    expect(after.count).toBe(2000);
  }, 60_000);

  it('still refuses non-admin callers', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/system/data-validation-report' });
    expect(res.statusCode).toBe(401);
  });
});
