import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/server.js';
import { TEST_SETUP_CODE } from './setupHelper.js';

describe('error handler', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = buildServer({ setupCode: TEST_SETUP_CODE });
    for (const [path, statusCode] of [['999', 999], ['nan', Number.NaN], ['200', 200], ['404', 404]] as const) {
      app.get(`/__error-test/${path}`, async () => {
        throw Object.assign(new Error(`status ${path}`), { statusCode });
      });
    }
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('keeps valid HTTP error statuses from thrown errors', async () => {
    const res = await app.inject({ method: 'GET', url: '/__error-test/404' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'status 404' });
  });

  it.each(['999', 'nan', '200'])('falls back to 500 with a generic message for a non-error status (%s)', async (path) => {
    const res = await app.inject({ method: 'GET', url: `/__error-test/${path}` });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'Internal server error' });
  });
});
