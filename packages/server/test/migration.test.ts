import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Kernel } from '@emu/core';
import { buildServer } from '../src/server.js';
import { hashPassword } from '../src/auth.js';
import { applyErpSample } from './fixtures/erpSample.js';
import { completeTestSetup, TEST_ADMIN_PASSWORD, TEST_SETUP_CODE } from './setupHelper.js';

const kernelOf = (app: unknown): Kernel => (app as { kernel: Kernel }).kernel;

describe('manifest models boot migration', () => {
  it('migrates v0.1.3 extensions in place and preserves an audit copy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'emu-v014-migration-'));
    const dbPath = join(dir, 'data.sqlite'); const designerDbPath = join(dir, 'designer.sqlite');
    const first = buildServer({ dbPath, designerDbPath }); await first.ready();
    const db = kernelOf(first).designerDb;
    const insert = db.prepare(`INSERT INTO "FW_WebArtifact" (kind,name,json,createdAt,createdBy,modifiedAt,modifiedBy) VALUES (?,?,?,CURRENT_TIMESTAMP,'test',CURRENT_TIMESTAMP,'test')`);
    insert.run('app', 'legacy', JSON.stringify({ kind: 'app', name: 'legacy', models: [{ name: 'Base', layer: 'SYS' }, { name: 'Cus', layer: 'CUS' }] }));
    insert.run('table', 'LEGACY_Item', JSON.stringify({ kind: 'table', name: 'LEGACY_Item', app: 'legacy', model: 'Base', fields: [{ name: 'status', type: 'enum', enumName: 'LEGACY_Status', mandatory: true }, { name: 'computed', type: 'real', mandatory: true, readOnly: true }] }));
    insert.run('enum', 'LEGACY_Status', JSON.stringify({ kind: 'enum', name: 'LEGACY_Status', app: 'legacy', model: 'Base', values: [{ name: 'Open', value: 0 }] }));
    insert.run('tableExtension', 'LEGACY_Item_Extension', JSON.stringify({ kind: 'tableExtension', name: 'LEGACY_Item_Extension', app: 'legacy', model: 'Cus', table: 'LEGACY_Item', fields: [{ name: 'note', type: 'string' }] }));
    db.prepare(`DELETE FROM "FW_DesignerMigration" WHERE migration='v0.1.4.0-layered-customization'`).run();
    await first.close();

    const second = buildServer({ dbPath, designerDbPath }); await second.ready();
    const kernel = kernelOf(second);
    expect(kernel.registry.getTable('LEGACY_Item').fields.find((field) => field.name === 'status')?.mandatory).toBeUndefined();
    expect(kernel.registry.getTable('LEGACY_Item').fields.find((field) => field.name === 'computed')?.mandatory).toBeUndefined();
    expect(kernel.designerDb.prepare(`SELECT 1 FROM "FW_WebArtifact" WHERE name='LEGACY_Cus_LEGACY_Item_Extension'`).get()).toBeTruthy();
    const auditCount = (kernel.designerDb.prepare(`SELECT COUNT(*) AS count FROM "FW_MetadataMigrationAudit" WHERE migration='v0.1.4.0-layered-customization'`).get() as { count: number }).count;
    expect(auditCount).toBeGreaterThan(0);
    await second.close();

    const third = buildServer({ dbPath, designerDbPath }); await third.ready();
    const thirdKernel = kernelOf(third);
    const systemMenu = JSON.parse((thirdKernel.designerDb.prepare(`SELECT json FROM "FW_WebArtifact" WHERE name='FW_SettingsMenu'`).get() as { json: string }).json);
    expect(systemMenu.items.every((item: { id?: string }) => Boolean(item.id))).toBe(true);
    expect((thirdKernel.designerDb.prepare(`SELECT COUNT(*) AS count FROM "FW_MetadataMigrationAudit" WHERE migration='v0.1.4.0-layered-customization'`).get() as { count: number }).count).toBe(auditCount);
    await third.close();
  });

  it('patches stored app manifests without models from their artifacts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'emu-migration-'));
    const dbPath = join(dir, 'data.sqlite');
    const designerDbPath = join(dir, 'designer.sqlite');

    // Boot once to create the schema, then store an OLD-format app: manifest
    // without `models` plus an artifact referencing the previously auto-injected
    // 'ClientCustom' model.
    const first = buildServer({ dbPath, designerDbPath });
    await first.ready();
    const insert = kernelOf(first).designerDb.prepare(`
      INSERT INTO "FW_WebArtifact" (kind, name, json, createdAt, createdBy, modifiedAt, modifiedBy)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP, 'test', CURRENT_TIMESTAMP, 'test')
    `);
    insert.run('app', 'legacy', JSON.stringify({ kind: 'app', name: 'legacy', label: 'Legacy' }));
    insert.run('table', 'LEGACY_Item', JSON.stringify({
      kind: 'table',
      name: 'LEGACY_Item',
      app: 'legacy',
      model: 'ClientCustom',
      layer: 'CUS',
      fields: [{ name: 'title', type: 'string', mandatory: true }],
    }));
    kernelOf(first).db.prepare(`DELETE FROM "FW_Migration" WHERE migration='v0.1.1.0-explicit-models'`).run();
    await first.close();

    // Second boot must migrate the manifest and load the artifact without errors.
    const second = buildServer({ dbPath, designerDbPath });
    await second.ready();
    const kernel = kernelOf(second);
    const legacy = kernel.registry.loadedApps().find((a) => a.name === 'legacy');
    expect(legacy?.models).toEqual([{ name: 'ClientCustom', label: 'ClientCustom', layer: 'CUS' }]);
    expect(kernel.registry.hasTable('LEGACY_Item')).toBe(true);
    const stored = kernel.designerDb.prepare('SELECT json FROM "FW_WebArtifact" WHERE name = ?').get('legacy') as { json: string };
    expect(JSON.parse(stored.json).models).toHaveLength(1);
    await second.close();
  });

  it('v0.1.1.0 no longer grants Customize, Open, or grants for future Apps to FW_FrameworkUser', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'emu-security-migration-'));
    const dbPath = join(dir, 'data.sqlite');
    const designerDbPath = join(dir, 'designer.sqlite');
    const first = buildServer({ dbPath, designerDbPath }); await first.ready();
    const kernel = kernelOf(first); applyErpSample(kernel);
    const ctx = kernel.context();
    const user = ctx.newRecord('FW_User').setMany({ username: 'legacy-designer', passwordHash: hashPassword('Legacy-password-123'), enabled: true }); user.insert();
    ctx.newRecord('FW_UserRole').setMany({ userId: user.id, role: 'FW_FrameworkUser' }).insert();
    ctx.newRecord('FW_AppAccess').setMany({ userId: user.id, appName: 'erp', canOpen: false, canCustomize: false }).insert();
    kernel.db.prepare(`DELETE FROM "FW_Migration" WHERE migration='v0.1.1.0-framework-user-customize'`).run();
    await first.close();

    const second = buildServer({ dbPath, designerDbPath }); await second.ready();
    const secondKernel = kernelOf(second);
    const migrated = secondKernel.db.prepare(`SELECT canOpen,canCustomize FROM "FW_AppAccess" WHERE userId=? AND appName='erp'`).get(user.id) as { canOpen: number; canCustomize: number };
    expect(Boolean(migrated.canOpen)).toBe(false);
    expect(Boolean(migrated.canCustomize)).toBe(false);
    expect((secondKernel.db.prepare(`SELECT COUNT(*) AS count FROM "FW_AppAccess" WHERE userId=? AND appName='erp'`).get(user.id) as { count: number }).count).toBe(1);
    const stored = secondKernel.designerContext().select('FW_WebArtifact').toArray().map((row) => JSON.parse(String(row.f.json)));
    const future = { kind: 'app', name: 'future', label: 'Future', models: [] };
    expect(secondKernel.applyWebArtifacts([...stored, future])).toEqual([]);
    secondKernel.designerContext().newRecord('FW_WebArtifact').setMany({ kind: 'app', name: 'future', json: JSON.stringify(future) }).insert();
    await second.close();

    const third = buildServer({ dbPath, designerDbPath }); await third.ready();
    const futureGrant = kernelOf(third).db.prepare(`SELECT 1 FROM "FW_AppAccess" WHERE userId=? AND appName='future'`).get(user.id);
    expect(futureGrant).toBeUndefined();
    await third.close();
  });
});

describe('v1.4.4 revokes Customize granted by the v0.1.1.0 migration', () => {
  it('revokes only untouched non-admin migration grants, audits them, keeps Open, and allows regrant', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'emu-v144-migration-'));
    const dbPath = join(dir, 'data.sqlite'); const designerDbPath = join(dir, 'designer.sqlite');
    const first = buildServer({ dbPath, designerDbPath, setupCode: TEST_SETUP_CODE }); await first.ready();
    await completeTestSetup(first);
    const firstKernel = kernelOf(first); applyErpSample(firstKernel);
    const insertUser = (username: string, roles: string[]): number => {
      const result = firstKernel.db.prepare(`INSERT INTO "FW_User" (createdAt,createdBy,modifiedAt,modifiedBy,username,displayName,passwordHash,password,enabled) VALUES (CURRENT_TIMESTAMP,'test',CURRENT_TIMESTAMP,'test',?,?,?,NULL,1)`)
        .run(username, username, hashPassword('Legacy-password-123'));
      const id = Number(result.lastInsertRowid);
      for (const role of roles) firstKernel.db.prepare(`INSERT INTO "FW_UserRole" (createdAt,createdBy,modifiedAt,modifiedBy,userId,username,role) VALUES (CURRENT_TIMESTAMP,'test',CURRENT_TIMESTAMP,'test',?,?,?)`).run(id, username, role);
      return id;
    };
    const grant = (userId: number, canOpen: number, canCustomize: number, modifiedBy: string) => firstKernel.db
      .prepare(`INSERT INTO "FW_AppAccess" (createdAt,createdBy,modifiedAt,modifiedBy,userId,appName,canOpen,canCustomize) VALUES (CURRENT_TIMESTAMP,?,CURRENT_TIMESTAMP,?,?,'erp',?,?)`)
      .run(modifiedBy, modifiedBy, userId, canOpen, canCustomize);
    const legacyFw = insertUser('legacy-fw', ['FW_FrameworkUser']); grant(legacyFw, 1, 1, 'migration');
    const legacyPlain = insertUser('legacy-plain', []); grant(legacyPlain, 0, 1, 'migration');
    const editedFw = insertUser('edited-fw', ['FW_FrameworkUser']); grant(editedFw, 0, 1, 'admin');
    const legacyAdmin = insertUser('legacy-admin', ['FW_SystemAdminRole']); grant(legacyAdmin, 0, 1, 'migration');
    firstKernel.db.prepare(`DELETE FROM "FW_Migration" WHERE migration='v1.4.4-revoke-migrated-customize'`).run();
    await first.close();

    const second = buildServer({ dbPath, designerDbPath }); await second.ready();
    const kernel = kernelOf(second);
    const customizeOf = (userId: number) => (kernel.db.prepare(`SELECT canOpen,canCustomize FROM "FW_AppAccess" WHERE userId=? AND appName='erp'`).get(userId) as { canOpen: number; canCustomize: number });
    expect(customizeOf(legacyFw)).toEqual({ canOpen: 1, canCustomize: 0 });
    expect(customizeOf(legacyPlain)).toEqual({ canOpen: 0, canCustomize: 0 });
    expect(customizeOf(editedFw)).toEqual({ canOpen: 0, canCustomize: 1 });
    expect(customizeOf(legacyAdmin)).toEqual({ canOpen: 0, canCustomize: 1 });
    const audit = kernel.db.prepare(`SELECT username, appName FROM "FW_AccessRevocationAudit" WHERE migration='v1.4.4-revoke-migrated-customize' ORDER BY username`).all();
    expect(audit).toEqual([{ username: 'legacy-fw', appName: 'erp' }, { username: 'legacy-plain', appName: 'erp' }]);

    const login = await second.inject({ method: 'POST', url: '/api/login', payload: { username: 'admin', password: TEST_ADMIN_PASSWORD } });
    expect(login.statusCode).toBe(200);
    const admin = { cookie: String(login.headers['set-cookie']).split(';')[0]! };
    const list = await second.inject({ method: 'GET', url: '/api/system/security/access-revocations', headers: admin });
    expect(list.statusCode).toBe(200);
    expect(list.json().data.map((row: { username: string }) => row.username)).toEqual(['legacy-fw', 'legacy-plain']);
    const denied = await second.inject({ method: 'GET', url: '/api/system/security/access-revocations', headers: { cookie: 'nf_session=none' } });
    expect(denied.statusCode).toBe(401);

    const regrant = await second.inject({ method: 'PATCH', url: `/api/system/security/users/${legacyFw}`, headers: admin, payload: { appAccess: [{ appName: 'erp', canOpen: true, canCustomize: true }] } });
    expect(regrant.statusCode, regrant.body).toBe(200);
    expect(customizeOf(legacyFw)).toEqual({ canOpen: 1, canCustomize: 1 });
    await second.close();

    // Re-running the step (marker removed) must not revoke the admin-regranted grant or duplicate audit rows.
    const third = buildServer({ dbPath, designerDbPath }); await third.ready();
    kernelOf(third).db.prepare(`DELETE FROM "FW_Migration" WHERE migration='v1.4.4-revoke-migrated-customize'`).run();
    await third.close();
    const fourth = buildServer({ dbPath, designerDbPath }); await fourth.ready();
    const fourthKernel = kernelOf(fourth);
    expect((fourthKernel.db.prepare(`SELECT canCustomize FROM "FW_AppAccess" WHERE userId=? AND appName='erp'`).get(legacyFw) as { canCustomize: number }).canCustomize).toBe(1);
    expect((fourthKernel.db.prepare(`SELECT COUNT(*) AS count FROM "FW_AccessRevocationAudit"`).get() as { count: number }).count).toBe(2);
    await fourth.close();
  });
});
