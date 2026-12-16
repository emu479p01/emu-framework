import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Kernel } from '@emu/core';
import { buildServer } from '../src/server.js';
import { equalizeLoginTiming, hashPassword, login, verifyPassword } from '../src/auth.js';
import { completeTestSetup, TEST_ADMIN_PASSWORD, TEST_SETUP_CODE } from './setupHelper.js';

const kernelOf = (app: FastifyInstance): Kernel => (app as unknown as { kernel: Kernel }).kernel;
let open: FastifyInstance | undefined;
afterEach(async () => { await open?.close(); open = undefined; delete process.env.EMU_TRUST_PROXY; });

async function boot(): Promise<{ app: FastifyInstance; admin: { cookie: string } }> {
  const dir = mkdtempSync(join(tmpdir(), 'emu-lock145-'));
  const app = buildServer({ dbPath: join(dir, 'data.sqlite'), designerDbPath: join(dir, 'designer.sqlite'), setupCode: TEST_SETUP_CODE });
  await app.ready(); open = app;
  const admin = await completeTestSetup(app);
  return { app, admin };
}
const signIn = (app: FastifyInstance, username: string, password: string, remoteAddress: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: '/api/login', payload: { username, password }, remoteAddress, headers });

describe('PU 1.4.5 sign-in (S2, #52, L2)', () => {
  it('lets an attacker from another IP fail without locking the real user out', async () => {
    const { app } = await boot();
    for (let index = 0; index < 8; index += 1) expect((await signIn(app, 'admin', 'Wrong-password-123', '203.0.113.50')).statusCode).toBe(401);
    expect((await signIn(app, 'admin', TEST_ADMIN_PASSWORD, '203.0.113.50')).statusCode).toBe(401); // the attacker's own address is locked
    expect((await signIn(app, 'admin', TEST_ADMIN_PASSWORD, '198.51.100.9')).statusCode).toBe(200); // the owner is not
  });

  it('lets an administrator unlock an account', async () => {
    const { app, admin } = await boot();
    for (let index = 0; index < 5; index += 1) await signIn(app, 'admin', 'Wrong-password-123', '203.0.113.60');
    expect((await signIn(app, 'admin', TEST_ADMIN_PASSWORD, '203.0.113.60')).statusCode).toBe(401);
    const id = (kernelOf(app).db.prepare('SELECT id FROM "FW_User" WHERE username=?').get('admin') as { id: number }).id;
    expect((await app.inject({ method: 'POST', url: `/api/system/security/users/${id}/unlock`, headers: { cookie: 'nf_session=none' } })).statusCode).toBe(401);
    const unlocked = await app.inject({ method: 'POST', url: `/api/system/security/users/${id}/unlock`, headers: admin });
    expect(unlocked.statusCode, unlocked.body).toBe(200);
    expect((await signIn(app, 'admin', TEST_ADMIN_PASSWORD, '203.0.113.60')).statusCode).toBe(200);
  });

  it('keeps another address usable after failures across many addresses, below the account limit', { timeout: 30000 }, async () => {
    const { app } = await boot();
    for (let index = 0; index < 49; index += 1) await signIn(app, 'admin', 'Wrong-password-123', `192.0.2.${index + 1}`);
    expect((await signIn(app, 'admin', TEST_ADMIN_PASSWORD, '198.51.100.99')).statusCode).toBe(200);
  });

  it('does not make users behind one proxy share a limit when EMU_TRUST_PROXY is unset', async () => {
    const { app } = await boot();
    for (let index = 0; index < 30; index += 1) {
      expect((await signIn(app, `person-${index}`, 'Wrong-password-123', '10.1.1.1')).statusCode).toBe(401);
    }
    expect((await signIn(app, 'admin', TEST_ADMIN_PASSWORD, '10.1.1.1')).statusCode).toBe(200);
  });

  it('spends password-hash time for an unknown user (dummy hash)', () => {
    const hash = hashPassword('some-password-123');
    expect(verifyPassword('some-password-123', hash)).toBe(true);
    // The dummy path must run a real scrypt verification and never throw or accept anything.
    const started = process.hrtime.bigint();
    equalizeLoginTiming('whatever-password');
    const dummyMs = Number(process.hrtime.bigint() - started) / 1e6;
    const realStarted = process.hrtime.bigint();
    verifyPassword('whatever-password', hash);
    const realMs = Number(process.hrtime.bigint() - realStarted) / 1e6;
    expect(dummyMs).toBeGreaterThan(realMs / 10);
  });

  it('login() does the dummy verification for an unknown or disabled user', async () => {
    const { app } = await boot();
    const ctx = kernelOf(app).context();
    const time = (fn: () => unknown) => { const t = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t) / 1e6; };
    time(() => login(ctx, 'no-such-user', 'x-password-123')); // warm the lazily created dummy hash
    const unknown = time(() => login(ctx, 'no-such-user', 'x-password-123'));
    const known = time(() => login(ctx, 'admin', 'Wrong-password-123'));
    expect(login(ctx, 'no-such-user', 'x-password-123')).toBeNull();
    expect(unknown).toBeGreaterThan(known / 5);
    expect(unknown).toBeGreaterThan(1);
  });
});
