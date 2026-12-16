import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Kernel } from '@emu/core';
import { buildServer } from '../src/server.js';
import { clientAddressKey } from '../src/clientAddress.js';
import { completeTestSetup, TEST_ADMIN_PASSWORD, TEST_SETUP_CODE } from './setupHelper.js';

const WRONG = 'Wrong-password-123';
const kernelOf = (app: FastifyInstance): Kernel => (app as unknown as { kernel: Kernel }).kernel;
let open: FastifyInstance | undefined;
afterEach(async () => { await open?.close(); open = undefined; delete process.env.EMU_TRUST_PROXY; vi.restoreAllMocks(); });

async function boot(): Promise<{ app: FastifyInstance; admin: { cookie: string } }> {
  const dir = mkdtempSync(join(tmpdir(), 'emu-throttle146-'));
  const app = buildServer({ dbPath: join(dir, 'data.sqlite'), designerDbPath: join(dir, 'designer.sqlite'), setupCode: TEST_SETUP_CODE });
  await app.ready(); open = app;
  return { app, admin: await completeTestSetup(app) };
}
const signIn = (app: FastifyInstance, password: string, remoteAddress: string, headers: Record<string, string> = {}, username = 'admin') =>
  app.inject({ method: 'POST', url: '/api/login', payload: { username, password }, remoteAddress, headers });
const browser = { origin: 'http://localhost' };
const fail50 = async (app: FastifyInstance) => { for (let index = 1; index <= 50; index += 1) await signIn(app, WRONG, `192.0.2.${index}`); };
const release = (app: FastifyInstance) => kernelOf(app).db.prepare('UPDATE "FW_LoginLock" SET lockedUntil=? WHERE lockedUntil IS NOT NULL').run(new Date(Date.now() - 1000).toISOString());
const deviceCookie = (response: Awaited<ReturnType<typeof signIn>>) => {
  const cookie = response.cookies.find((entry) => entry.name.startsWith('nf_device_'))!;
  return { cookie: `${cookie.name}=${cookie.value}` };
};
const lockRow = (app: FastifyInstance, key: string) => kernelOf(app).db.prepare('SELECT failures, lockedUntil FROM "FW_LoginLock" WHERE username=?').get(key) as { failures: number; lockedUntil: string | null } | undefined;

describe('PU 1.4.6 sign-in throttles (S3, S4)', { timeout: 30_000 }, () => {
  it('normalises client addresses', () => {
    expect(clientAddressKey('2001:db8:1::1')).toBe(clientAddressKey('2001:0DB8:0001:0000:0000:0000:0000:0006'));
    expect(clientAddressKey('2001:db8:1::1')).not.toBe(clientAddressKey('2001:db8:2::1'));
    expect(clientAddressKey('::ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(clientAddressKey('::ffff:c633:6407')).toBe('198.51.100.7');
    expect(clientAddressKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(clientAddressKey('::1')).toBe('0:0:0:0::/64');
    expect(clientAddressKey('64:ff9b::192.0.2.1')).toBe('64:ff9b:0:0::/64');
    expect(clientAddressKey('198.51.100.7')).toBe('198.51.100.7');
    expect(clientAddressKey('unknown')).toBe('unknown');
  });

  it('counts one IPv6 /64 as one client', async () => {
    process.env.EMU_TRUST_PROXY = '10.9.9.9';
    const { app } = await boot();
    for (let index = 1; index <= 5; index += 1) await signIn(app, WRONG, `2001:db8:1::${index}`);
    expect((await signIn(app, TEST_ADMIN_PASSWORD, '2001:db8:1::6')).statusCode).toBe(401);
    expect((await signIn(app, TEST_ADMIN_PASSWORD, '2001:db8:2::1')).statusCode).toBe(200);
  });

  it('throttles an account after 50 failures from many addresses, without extending on refused attempts', async () => {
    const { app } = await boot();
    await fail50(app);
    const before = lockRow(app, 'acct|admin')!;
    const refused = await signIn(app, TEST_ADMIN_PASSWORD, '198.51.100.99');
    expect(refused.statusCode).toBe(401);
    expect(refused.json()).toEqual({ error: 'Invalid credentials' });
    expect(lockRow(app, 'acct|admin')).toEqual(before);
    expect(Date.parse(before.lockedUntil!) - Date.now()).toBeLessThanOrEqual(2000);
    release(app);
    expect((await signIn(app, TEST_ADMIN_PASSWORD, '198.51.100.99')).statusCode).toBe(200);
    // The owner signing in does not reset the attacker's count.
    expect(lockRow(app, 'acct|admin')!.failures).toBe(50);
  });

  it('counts unknown usernames the same way', async () => {
    const { app } = await boot();
    for (let index = 1; index <= 50; index += 1) await signIn(app, WRONG, `192.0.2.${index}`, {}, 'nobody-here');
    expect(lockRow(app, 'acct|nobody-here')!.lockedUntil).toBeTruthy();
  });

  it('lets a browser that signed in before through the throttle, but not others on its address', async () => {
    const { app } = await boot();
    const device = deviceCookie(await signIn(app, TEST_ADMIN_PASSWORD, '198.51.100.5', browser));
    await fail50(app);
    expect((await signIn(app, TEST_ADMIN_PASSWORD, '198.51.100.5')).statusCode).toBe(401);
    expect((await signIn(app, TEST_ADMIN_PASSWORD, '198.51.100.5', { cookie: 'nf_device_x=forged' })).statusCode).toBe(401);
    expect((await signIn(app, TEST_ADMIN_PASSWORD, '203.0.113.5', device)).statusCode).toBe(200);
  });

  it('withdraws the exemption from a browser that keeps failing', async () => {
    const { app } = await boot();
    const device = deviceCookie(await signIn(app, TEST_ADMIN_PASSWORD, '198.51.100.5', browser));
    await fail50(app);
    for (let index = 1; index <= 5; index += 1) await signIn(app, WRONG, `203.0.113.${index}`, device);
    release(app);
    await signIn(app, WRONG, '203.0.113.20');
    expect((await signIn(app, TEST_ADMIN_PASSWORD, '203.0.113.21', device)).statusCode).toBe(401);
  });

  it('is cleared by an administrator unlock', async () => {
    const { app, admin } = await boot();
    await fail50(app);
    const id = (kernelOf(app).db.prepare('SELECT id FROM "FW_User" WHERE username=?').get('admin') as { id: number }).id;
    expect((await app.inject({ method: 'POST', url: `/api/system/security/users/${id}/unlock`, headers: admin })).statusCode).toBe(200);
    expect((await signIn(app, TEST_ADMIN_PASSWORD, '198.51.100.99')).statusCode).toBe(200);
  });

  it('lets only a remembered browser sign in through a busy shared proxy', async () => {
    const { app } = await boot();
    const ip = '10.1.1.1';
    const device = deviceCookie(await signIn(app, TEST_ADMIN_PASSWORD, ip, browser));
    for (let i = 0; i < 5; i++) await signIn(app, WRONG, ip);
    expect((await signIn(app, TEST_ADMIN_PASSWORD, ip)).statusCode).toBe(401);
    for (let i = 0; i < 4; i++) await signIn(app, WRONG, ip);
    expect((await signIn(app, TEST_ADMIN_PASSWORD, ip)).statusCode).toBe(429);
    expect((await signIn(app, TEST_ADMIN_PASSWORD, ip, device)).statusCode).toBe(200);
  });

  it('gives a shared untrusted proxy address a short throttle instead of a 15-minute lock, and warns once', async () => {
    const { app } = await boot();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const forwarded = { 'x-forwarded-for': '203.0.113.1' };
    for (let index = 0; index < 5; index += 1) await signIn(app, WRONG, '10.1.1.1', forwarded);
    const wait = Date.parse(lockRow(app, 'ip:10.1.1.1|admin')!.lockedUntil!) - Date.now();
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(5000);
    release(app);
    await signIn(app, WRONG, '10.1.1.1', forwarded);
    expect(Date.parse(lockRow(app, 'ip:10.1.1.1|admin')!.lockedUntil!) - Date.now()).toBeGreaterThan(5000);
    release(app);
    expect((await signIn(app, TEST_ADMIN_PASSWORD, '10.1.1.1', forwarded)).statusCode).toBe(200);
    expect(warn.mock.calls.filter(([message]) => String(message).includes('EMU_TRUST_PROXY is not set'))).toHaveLength(1);
  });
});
