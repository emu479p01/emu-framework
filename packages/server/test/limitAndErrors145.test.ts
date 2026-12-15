import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Kernel } from '@emu/core';
import { buildServer } from '../src/server.js';
import { applyErpSample } from './fixtures/erpSample.js';
import { completeTestSetup, TEST_SETUP_CODE } from './setupHelper.js';

describe('PU 1.4.5 list limits (L1) and error responses (M4)', () => {
  let app: FastifyInstance; let auth: { cookie: string };
  beforeAll(async () => {
    app = buildServer({ setupCode: TEST_SETUP_CODE });
    app.get('/__boom', async () => { throw new Error('SQLITE_ERROR: no such table "secret" at /srv/emu/data.sqlite'); });
    await app.ready(); auth = await completeTestSetup(app);
    const kernel = (app as unknown as { kernel: Kernel }).kernel; applyErpSample(kernel);
    const ctx = kernel.context();
    for (let index = 0; index < 5; index += 1) ctx.newRecord('ERP_CustTable').setMany({ accountNum: `L${index}`, name: `Customer ${index}` }).insert();
  });
  afterAll(async () => { await app.close(); });
  const list = async (query: string) => (await app.inject({ method: 'GET', url: `/api/data/ERP_CustTable?${query}`, headers: auth })).json() as { data: unknown[]; total: number };

  it('clamps negative, fractional and non-numeric limit and offset', async () => {
    expect((await list('limit=-1')).data).toHaveLength(0);
    expect((await list('limit=2.9')).data).toHaveLength(2);
    expect((await list('limit=abc')).data.length).toBeGreaterThan(0);
    expect((await list('limit=100000')).data).toHaveLength(5);
    const negativeOffset = await list('limit=10&offset=-5');
    expect(negativeOffset.data).toHaveLength(5);
    expect((await list('limit=10&offset=3')).data).toHaveLength(2);
  });

  it('returns a generic message for a 500 and keeps explicit 4xx messages', async () => {
    const response = await app.inject({ method: 'GET', url: '/__boom' });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'Internal server error' });
    expect(response.body).not.toMatch(/SQLITE|secret|sqlite/);
    expect((await app.inject({ method: 'GET', url: '/api/data/NoSuchTable', headers: auth })).statusCode).toBe(404);
  });
});
