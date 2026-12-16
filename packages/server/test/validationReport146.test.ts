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

  it('rejects a later page once the cached scan has expired, and rescans on the first page', async () => {
    const base = Date.now();
    const cached = (await report('?refresh=1')).json();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(base + FIVE_MINUTES + 60_000);
    try {
      // The cache is bounded: a later page must not keep serving a list older than the window.
      const laterPage = await report('?offset=500');
      expect(laterPage.statusCode).toBe(409);
      expect(laterPage.body).toContain('expired');
      const expired = (await report()).json();
      expect(expired.scannedAt).not.toBe(cached.scannedAt);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it('allows a client to detect a refresh by another administrator between pages', async () => {
    const first = (await report('?refresh=1')).json();
    const page = '?offset=500&scanId=' + first.scanId;
    expect((await report(page)).statusCode).toBe(200);
    await report('?refresh=1');
    expect((await report(page)).statusCode).toBe(409);
  });

  it('ignores refresh=1 on later pages, so their offsets keep addressing the same list', async () => {
    const first = (await report('?refresh=1')).json();
    const later = (await report('?offset=500&refresh=1')).json();
    expect(later.scannedAt).toBe(first.scannedAt);
    expect(later.violations).toHaveLength(500);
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

  it('runs a refresh that arrives during a running scan again once that scan ends', async () => {
    let tick = Date.now();
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => (tick += 1000));
    try {
      const [first, second, third] = await Promise.all([report('?refresh=1'), report('?refresh=1'), report('?refresh=1')]);
      expect(first.statusCode, first.body).toBe(200);
      expect(second.statusCode, second.body).toBe(200);
      // The second request must not share the first request's scan, which may have read rows before it was asked.
      expect(second.json().scannedAt).not.toBe(first.json().scannedAt);
      expect(third.json().scannedAt).toBe(second.json().scannedAt);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it('flags an enum value that is not valid in the registry the scan uses', async () => {
    const kernel = (app as unknown as { kernel: Kernel }).kernel;
    const before = (await report('?refresh=1')).json().count as number;
    // partyType 9 is not in ERP_DirPartyType (0 and 1 only); name is filled so only the enum is wrong.
    const inserted = kernel.db.prepare('INSERT INTO "ERP_DirPartyTable" (name,partyType) VALUES (?,?)').run('Bad enum party', 9);
    try {
      const scanned = (await report('?refresh=1')).json();
      expect(scanned.count).toBe(before + 1);
      const violations: Array<{ table: string; field: string; issue: string }> = [];
      for (let offset = 0; offset < scanned.count; offset += 500) {
        violations.push(...(await report(`?offset=${offset}`)).json().violations);
      }
      expect(violations).toContainEqual(expect.objectContaining({ table: 'ERP_DirPartyTable', field: 'partyType', issue: 'is not a valid enum value' }));
    } finally {
      kernel.db.prepare('DELETE FROM "ERP_DirPartyTable" WHERE id=?').run(Number(inserted.lastInsertRowid));
      await report('?refresh=1');
    }
  }, 60_000);

  it('still refuses non-admin callers', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/system/data-validation-report' });
    expect(res.statusCode).toBe(401);
  });
});
