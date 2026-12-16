import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Kernel } from '@emu/core';
import { buildServer, parseTrustProxy } from '../src/server.js';
import { completeTestSetup, TEST_ADMIN_PASSWORD, TEST_SETUP_CODE } from './setupHelper.js';

const kernelOf = (app: FastifyInstance): Kernel => (app as unknown as { kernel: Kernel }).kernel;

interface Boot { app: FastifyInstance; dbPath: string; designerDbPath: string }

async function boot(dbPath?: string): Promise<Boot> {
  const dir = dbPath ? '' : mkdtempSync(join(tmpdir(), 'emu-login-'));
  const path = dbPath ?? join(dir, 'data.sqlite');
  const designerDbPath = path.replace(/\.sqlite$/, '.designer.sqlite');
  const app = buildServer({ dbPath: path, designerDbPath, setupCode: TEST_SETUP_CODE });
  await app.ready();
  return { app, dbPath: path, designerDbPath };
}

const signIn = (app: FastifyInstance, username: string, password: string, remoteAddress = '198.51.100.1', headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: '/api/login', payload: { username, password }, remoteAddress, headers });

let open: FastifyInstance | undefined;
afterEach(async () => { await open?.close(); open = undefined; });

describe('parseTrustProxy (safe proxy defaults)', () => {
  it('trusts no proxy unless configured', () => {
    expect(parseTrustProxy(undefined)).toBe(false);
    expect(parseTrustProxy('')).toBe(false);
    expect(parseTrustProxy('false')).toBe(false);
  });

  it('refuses "true", which would trust any X-Forwarded-For value', () => {
    expect(() => parseTrustProxy('true')).toThrow(/not allowed/);
  });

  it('accepts a hop count or a list of trusted proxy addresses', () => {
    const hops = parseTrustProxy('1') as (address: string, hop: number) => boolean;
    expect(typeof hops).toBe('function');
    expect(hops('10.0.0.1', 0)).toBe(true);
    expect(hops('10.0.0.1', 1)).toBe(false);
    expect(parseTrustProxy('10.0.0.1, 10.0.0.2')).toEqual(['10.0.0.1', '10.0.0.2']);
  });
});

describe('sign-in rate limit and lock', () => {
  it('limits each client IP and username to 10 sign-in requests a minute and ignores forged X-Forwarded-For by default', async () => {
    const { app } = await boot(); open = app;
    await completeTestSetup(app);
    for (let index = 0; index < 10; index += 1) {
      const response = await signIn(app, 'user-a', 'Wrong-password-123', '198.51.100.7', { 'x-forwarded-for': `203.0.113.${index + 1}` });
      expect(response.statusCode).toBe(401);
    }
    // A new forged forwarded address must not reset the limit for the real socket address.
    const limited = await signIn(app, 'user-a', 'Wrong-password-123', '198.51.100.7', { 'x-forwarded-for': '203.0.113.250' });
    expect(limited.statusCode).toBe(429);
    // Another real client is not affected.
    expect((await signIn(app, 'user-a', 'Wrong-password-123', '198.51.100.8')).statusCode).toBe(401);
  });

  it('keys the rate limit on the forwarded client when a hop count is configured', async () => {
    process.env.EMU_TRUST_PROXY = '1';
    try {
      const { app } = await boot(); open = app;
      await completeTestSetup(app);
      for (let index = 0; index < 10; index += 1) {
        const response = await signIn(app, `proxy-user-${index}`, 'Wrong-password-123', '10.0.0.1', { 'x-forwarded-for': '203.0.113.9' });
        expect(response.statusCode).toBe(401);
      }
      expect((await signIn(app, 'proxy-user-x', 'Wrong-password-123', '10.0.0.1', { 'x-forwarded-for': '203.0.113.9' })).statusCode).toBe(429);
      // A different forwarded client behind the same proxy has its own limit.
      expect((await signIn(app, 'proxy-user-y', 'Wrong-password-123', '10.0.0.1', { 'x-forwarded-for': '203.0.113.10' })).statusCode).toBe(401);
    } finally {
      delete process.env.EMU_TRUST_PROXY;
    }
  });

  it('locks a username for the client that failed 5 times, refuses the correct password, and keeps the response identical', async () => {
    const { app } = await boot(); open = app;
    await completeTestSetup(app);
    for (let index = 0; index < 5; index += 1) {
      expect((await signIn(app, 'admin', 'Wrong-password-123', '198.51.100.20')).statusCode).toBe(401);
    }
    const locked = await signIn(app, 'admin', TEST_ADMIN_PASSWORD, '198.51.100.20');
    expect(locked.statusCode).toBe(401);
    expect(locked.headers['set-cookie']).toBeUndefined();
    expect(locked.json()).toEqual({ error: 'Invalid credentials' });

    // Locked and unknown names look the same to the caller.
    const unknownName = await signIn(app, 'nobody-here', 'Wrong-password-123', '198.51.100.41');
    expect(unknownName.statusCode).toBe(401);
    expect(unknownName.body).toBe(locked.body);
  });

  it('keeps the lock in the database across a restart and releases it when it expires', async () => {
    const first = await boot(); open = first.app;
    await completeTestSetup(first.app);
    for (let index = 0; index < 5; index += 1) await signIn(first.app, 'admin', 'Wrong-password-123', '198.51.100.60');
    await first.app.close(); open = undefined;

    const second = await boot(first.dbPath); open = second.app;
    expect((await signIn(second.app, 'admin', TEST_ADMIN_PASSWORD, '198.51.100.60')).statusCode).toBe(401);
    expect(kernelOf(second.app).db.prepare('SELECT lockedUntil FROM "FW_LoginLock" WHERE lockedUntil IS NOT NULL').get()).toBeTruthy();

    // Simulate the 15 minutes passing.
    kernelOf(second.app).db.prepare('UPDATE "FW_LoginLock" SET lockedUntil=? WHERE lockedUntil IS NOT NULL').run(new Date(Date.now() - 1000).toISOString());
    const released = await signIn(second.app, 'admin', TEST_ADMIN_PASSWORD, '198.51.100.60');
    expect(released.statusCode).toBe(200);
    expect(released.headers['set-cookie']).toBeDefined();
    expect(kernelOf(second.app).db.prepare('SELECT 1 FROM "FW_LoginLock" WHERE substr(username,1,5)<>\'acct|\'').get()).toBeUndefined();
  });

  it('keeps sign-in counters separate for case-distinct names', async () => {
    const { app } = await boot(); open = app;
    await completeTestSetup(app);
    for (let index = 0; index < 5; index++) await signIn(app, 'Admin', 'Wrong-password-123', '198.51.100.72');
    expect((await signIn(app, 'admin', TEST_ADMIN_PASSWORD, '198.51.100.73')).statusCode).toBe(200);
  });

  it('resets the failure count on a successful sign-in and after a quiet 15-minute window', async () => {
    const { app } = await boot(); open = app;
    await completeTestSetup(app);
    // Each phase uses its own address so the per-minute request limit does not interfere.
    for (let index = 0; index < 4; index += 1) await signIn(app, 'admin', 'Wrong-password-123', '198.51.100.80');
    expect((await signIn(app, 'admin', TEST_ADMIN_PASSWORD, '198.51.100.80')).statusCode).toBe(200);
    for (let index = 0; index < 4; index += 1) await signIn(app, 'admin', 'Wrong-password-123', '198.51.100.81');
    expect((await signIn(app, 'admin', TEST_ADMIN_PASSWORD, '198.51.100.81')).statusCode).toBe(200);

    // Four failures, then a long quiet period: the stale count does not combine with the next failure.
    for (let index = 0; index < 4; index += 1) await signIn(app, 'admin', 'Wrong-password-123', '198.51.100.82');
    kernelOf(app).db.prepare('UPDATE "FW_LoginLock" SET lastFailureAt=?').run(new Date(Date.now() - 16 * 60 * 1000).toISOString());
    expect((await signIn(app, 'admin', 'Wrong-password-123', '198.51.100.82')).statusCode).toBe(401);
    expect((await signIn(app, 'admin', TEST_ADMIN_PASSWORD, '198.51.100.82')).statusCode).toBe(200);
  });
});
