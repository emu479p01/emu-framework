import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Kernel } from '@emu/core';
import { buildServer } from '../src/server.js';
import { hashPassword } from '../src/auth.js';
import { applyErpSample } from './fixtures/erpSample.js';
import { completeTestSetup, TEST_ADMIN_PASSWORD, TEST_SETUP_CODE } from './setupHelper.js';

const kernelOf = (app: unknown): Kernel => (app as { kernel: Kernel }).kernel;

describe('PU 1.4.5 Customize origin (S1)', () => {
  it('still revokes a migration grant after an administrator saved the user, and lists remaining non-admin Customize', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'emu-s1-'));
    const dbPath = join(dir, 'data.sqlite'); const designerDbPath = join(dir, 'designer.sqlite');
    const first = buildServer({ dbPath, designerDbPath, setupCode: TEST_SETUP_CODE }); await first.ready();
    await completeTestSetup(first);
    const kernel = kernelOf(first); applyErpSample(kernel);
    const insertUser = (username: string): number => {
      const result = kernel.db.prepare(`INSERT INTO "FW_User" (createdAt,createdBy,modifiedAt,modifiedBy,username,displayName,passwordHash,password,enabled) VALUES (CURRENT_TIMESTAMP,'test',CURRENT_TIMESTAMP,'test',?,?,?,NULL,1)`)
        .run(username, username, hashPassword('Legacy-password-123'));
      return Number(result.lastInsertRowid);
    };
    const grant = (userId: number, modifiedBy: string) => kernel.db
      .prepare(`INSERT INTO "FW_AppAccess" (createdAt,createdBy,modifiedAt,modifiedBy,userId,appName,canOpen,canCustomize) VALUES (CURRENT_TIMESTAMP,?,CURRENT_TIMESTAMP,?,?,'erp',1,1)`)
      .run(modifiedBy, modifiedBy, userId);
    const migrated = insertUser('migrated'); grant(migrated, 'migration');
    const byAdmin = insertUser('by-admin'); grant(byAdmin, 'admin');
    // Both grants exist before the revocation has run: tag the migration one, as the boot step does for untouched rows.
    kernel.db.exec(`CREATE TABLE IF NOT EXISTS "FW_AppAccessOrigin" (userId INTEGER NOT NULL, appName TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY (userId, appName))`);
    kernel.db.prepare(`INSERT INTO "FW_AppAccessOrigin" VALUES (?,?,?)`).run(migrated, 'erp', 'migration');

    const login = await first.inject({ method: 'POST', url: '/api/login', payload: { username: 'admin', password: TEST_ADMIN_PASSWORD } });
    const admin = { cookie: String(login.headers['set-cookie']).split(';')[0]! };
    // An administrator saves the user (rewrites modifiedBy) but leaves Customize on.
    const saved = await first.inject({ method: 'PATCH', url: `/api/system/security/users/${migrated}`, headers: admin, payload: { displayName: 'Saved by admin', appAccess: [{ appName: 'erp', canOpen: true, canCustomize: true }] } });
    expect(saved.statusCode, saved.body).toBe(200);
    const row = kernel.db.prepare(`SELECT modifiedBy, canCustomize FROM "FW_AppAccess" WHERE userId=?`).get(migrated) as { modifiedBy: string; canCustomize: number };
    expect(row).toEqual({ modifiedBy: 'admin', canCustomize: 1 });

    const unrelated = await first.inject({ method: 'PATCH', url: `/api/system/security/users/${byAdmin}`, headers: admin, payload: { displayName: 'New name', appAccess: [{ appName: 'erp', canOpen: true, canCustomize: true }] } });
    expect(unrelated.statusCode).toBe(200);
    // The review list shows both before the migration runs, with their origin.
    const before = await first.inject({ method: 'GET', url: '/api/system/security/customize-review', headers: admin });
    expect(before.json().data.map((entry: { username: string; source: string }) => [entry.username, entry.source])).toEqual([['by-admin', 'unknown'], ['migrated', 'migration']]);
    kernel.db.prepare(`DELETE FROM "FW_Migration" WHERE migration LIKE 'v1.4.%-revoke-migrated-customize%'`).run();
    await first.close();

    const second = buildServer({ dbPath, designerDbPath }); await second.ready();
    const k2 = kernelOf(second);
    const customize = (id: number) => (k2.db.prepare(`SELECT canOpen, canCustomize FROM "FW_AppAccess" WHERE userId=?`).get(id) as { canOpen: number; canCustomize: number });
    expect(customize(migrated)).toEqual({ canOpen: 1, canCustomize: 0 });
    expect(customize(byAdmin)).toEqual({ canOpen: 1, canCustomize: 1 });
    const again = await second.inject({ method: 'POST', url: '/api/login', payload: { username: 'admin', password: TEST_ADMIN_PASSWORD } });
    const admin2 = { cookie: String(again.headers['set-cookie']).split(';')[0]! };
    const list = await second.inject({ method: 'GET', url: '/api/system/security/customize-review', headers: admin2 });
    expect(list.json().data.map((entry: { username: string }) => entry.username)).toEqual(['by-admin']);

    // A grant an administrator makes after the migration is an administrator grant and survives a re-run.
    const regrant = await second.inject({ method: 'PATCH', url: `/api/system/security/users/${migrated}`, headers: admin2, payload: { appAccess: [{ appName: 'erp', canOpen: true, canCustomize: true }] } });
    expect(regrant.statusCode, regrant.body).toBe(200);
    expect((k2.db.prepare(`SELECT source FROM "FW_AppAccessOrigin" WHERE userId=?`).get(migrated) as { source: string }).source).toBe('admin');
    expect((await second.inject({ method: 'GET', url: '/api/system/security/customize-review', headers: { cookie: 'nf_session=none' } })).statusCode).toBe(401);
    await second.close();
  });
});
