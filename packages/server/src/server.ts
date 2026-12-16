import { recordDrafts } from './recordDrafts.js';
import { existsSync } from 'node:fs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import {
  Kernel,
  SYSTEM_FIELDS,
  fieldsWithSystem,
  LocaleResolver,
  MetadataError,
  ValidationError,
  DataEventCancelled,
  SecurityError,
  allowAll,
  buildRolePolicy,
  canonicalExtensionName,
  ENCRYPTED_FIELD_MASK,
  normalizeLegacyArtifact,
  normalizeLocale,
  type DataContext,
  type FieldValue,
  type MenuItemMeta,
  isMenuItemVisible,
  type SecurityPolicy,
  type TableMeta,
} from '@emu/core';
import { registerSystemApp, registerSystemHooks } from './systemApp.js';
import { localizeMetadata } from './localization.js';
import { registerNavigationPreferenceRoutes } from './navigationPreferences.js';
import { registerAppModelRoutes } from './appModels.js';
import { deleteRecordAttachments, registerAttachmentRoutes, validateFunctionImages } from './attachments.js';
import { registerDataEntityRoutes } from './dataEntities.js';
import { registerArchiveRoutes } from './archive.js';
import { clientAddressKey } from './clientAddress.js';
import {
  activeLoginLock, isTrustedDevice, clearLoginFailures, ensureLoginLockTable, equalizeLoginTiming, hashPassword, login, loginLockKey,
  logout, LOGIN_MAX_FAILURES, LOGIN_TRUST_MS, recordLoginFailure, rememberLoginDevice, resolveSession, verifyPassword, type AuthUser,
} from './auth.js';
import { bootWebArtifacts, registerDesignerRoutes } from './designer.js';
import { seedDesignerDb } from './seeder.js';
import { buildFilteredQuery, registerImportExportRoutes } from './importExport.js';
import { registerReportRoutes } from './reports.js';
import { registerFontRoutes } from './fontManager.js';
import { registerSystemMaintenanceRoutes } from './systemMaintenance.js';
import { registerAppDataManagementRoutes } from './appDataManagement.js';
import { createIntegrationManager, registerIntegrationRoutes } from './integrationServices.js';
import { ensureAppAccessOriginTable, registerUserSecurityRoutes } from './userSecurity.js';
import { registerViewRoutes } from './views.js';
import { registerAiRoutes } from './aiApi.js';

export interface ServerOptions {
  dbPath?: string;
  /** Path to the designer SQLite file (default: <dbPath>.designer.sqlite). */
  designerDbPath?: string;
  /** Directories of metadata apps to load, in dependency order. */
  appDirs?: string[];
  /** Register business logic (hooks/event handlers) on the kernel at boot. */
  registerLogic?: (kernel: Kernel) => void;
  /** Display title for branding (login page, sidebar, etc). Default "EmuFramework". */
  appTitle?: string;
  /** Deterministic first-setup code for automated tests. Production generates one. */
  setupCode?: string;
  /** Maximum rows returned by a View CSV export. Default 100,000. */
  viewCsvMaxRows?: number;
}

const COOKIE_NAME = 'nf_session';
const SECURE_COOKIES = process.env.NODE_ENV === 'production' || process.env.EMU_SECURE_COOKIES === 'true';
/** Auth/system tables are never exposed through the generic data API. */
const PROTECTED_TABLES = new Set([
  'FW_User', 'FW_UserRole', 'FW_AppAccess', 'FW_Session', 'FW_WebArtifact', 'FW_NavigationItem', 'FW_Blob', 'FW_Attachment',
  'FW_Migration', 'FW_ViewToken', 'FW_ViewTokenScope', 'FW_DataJob', 'FW_ArchivePolicy',
  'FW_LoginLock', 'FW_LoginTrust', 'FW_AccessRevocationAudit', 'FW_AppAccessOrigin', 'FW_ArchiveUndo',
]);
const SETUP_TTL_MS = 15 * 60 * 1000;
const SETUP_MAX_FAILURES = 10;
/** Sign-in requests per client IP per minute (in-memory, per process). */
const LOGIN_IP_MAX_PER_MINUTE = 10;
/** Sign-in requests per IP per minute when no trusted proxy is configured and the IP may be a shared proxy. */
const LOGIN_IP_CEILING_PER_MINUTE = 300;


/**
 * Parses EMU_TRUST_PROXY. Default (unset or "false") trusts no proxy, so X-Forwarded-For cannot
 * spoof the client IP used for sign-in rate limits. Set a hop count (e.g. "1") or a comma-separated
 * list of trusted proxy addresses/CIDRs. "true" is refused because it trusts any forwarded address.
 */
export function parseTrustProxy(raw: string | undefined): boolean | string[] | ((address: string, hop: number) => boolean) {
  const value = (raw ?? '').trim();
  if (value === '' || value.toLowerCase() === 'false') return false;
  if (value.toLowerCase() === 'true') throw new Error('EMU_TRUST_PROXY=true is not allowed; use a hop count or a list of trusted proxy addresses');
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    // Hop 0 is the direct peer; trust the first `hops` hops of X-Forwarded-For.
    return (_address: string, hop: number) => hop < hops;
  }
  return value.split(',').map((entry) => entry.trim()).filter(Boolean);
}

/** Parses a query value as a non-negative whole number: missing or non-numeric uses the default, then it is clamped to 0..max. */
function wholeNumber(raw: unknown, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const value = raw === undefined || raw === null || raw === '' ? fallback : Math.floor(Number(raw));
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(value, 0), max);
}

interface ListQuery {
  limit?: string;
  offset?: string;
  sort?: string;
  [key: `filter.${string}`]: string | undefined;
}

function publicRecord(table: TableMeta, value: { [field: string]: FieldValue }): { [field: string]: FieldValue } {
  const output = { ...value };
  for (const field of table.fields) {
    if (field.encrypted) output[field.name] = value[field.name] === null || value[field.name] === undefined || value[field.name] === '' ? null : ENCRYPTED_FIELD_MASK;
  }
  return output;
}

function tableExists(db: { prepare: (sql: string) => any }, name: string): boolean {
  return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name));
}

function migrateLegacyCoreTables(kernel: Kernel): void {
  if (tableExists(kernel.db, 'SystemUser') && tableExists(kernel.db, 'FW_User')) {
    kernel.db.exec(`
      INSERT OR IGNORE INTO "FW_User" (id, createdAt, createdBy, modifiedAt, modifiedBy, username, displayName, passwordHash, password, enabled)
      SELECT id, createdAt, createdBy, modifiedAt, modifiedBy, username, displayName, passwordHash, password, enabled
      FROM "SystemUser"
    `);
    // one-time migration: drop the legacy table so deleted users don't resurrect on the next boot
    kernel.db.exec(`DROP TABLE "SystemUser"`);
  }
  if (tableExists(kernel.db, 'SystemSession') && tableExists(kernel.db, 'FW_Session')) {
    kernel.db.exec(`
      INSERT OR IGNORE INTO "FW_Session" (id, createdAt, createdBy, modifiedAt, modifiedBy, token, username, expiresAt)
      SELECT id, createdAt, createdBy, modifiedAt, modifiedBy, token, username, expiresAt
      FROM "SystemSession"
    `);
    kernel.db.exec(`DROP TABLE "SystemSession"`);
  }
}

const LEGACY_ROLE_NAMES = new Map<number, string>([
  [0, 'FW_FrameworkUser'],
  [1, 'ERP_Admin'],
  [2, 'FW_SystemAdminRole'],
  [3, 'ERP_SalesManager'],
  [4, 'ERP_SalesClerk'],
]);

function migrateLegacyRoleTables(kernel: Kernel): void {
  if (!tableExists(kernel.db, 'SystemUserRole') || !tableExists(kernel.db, 'FW_UserRole')) return;
  const rows = kernel.db.prepare('SELECT userId, username, role FROM "SystemUserRole"').all() as { userId: number; username?: string; role: number }[];
  const insert = kernel.db.prepare('INSERT OR IGNORE INTO "FW_UserRole" (userId, username, role) VALUES (?, ?, ?)');
  for (const row of rows) {
    insert.run(row.userId, row.username ?? null, LEGACY_ROLE_NAMES.get(row.role) ?? String(row.role));
  }
  // one-time migration — never re-import deleted assignments
  kernel.db.exec(`DROP TABLE "SystemUserRole"`);
}

/** One-time migration: FW_UserRole.role used to store the FW_Role enum's numeric code — rewrite to the role's string name. */
function migrateRoleValuesToNames(kernel: Kernel): void {
  if (!tableExists(kernel.db, 'FW_UserRole')) return;
  const rows = kernel.db.prepare('SELECT id, role FROM "FW_UserRole"').all() as { id: number; role: unknown }[];
  const update = kernel.db.prepare('UPDATE "FW_UserRole" SET role = ? WHERE id = ?');
  for (const row of rows) {
    if (typeof row.role !== 'number') continue;
    update.run(LEGACY_ROLE_NAMES.get(row.role) ?? String(row.role), row.id);
  }
}

function migrateLegacyDesignerArtifacts(kernel: Kernel): void {
  if (!tableExists(kernel.designerDb, 'SystemWebArtifact') || !tableExists(kernel.designerDb, 'FW_WebArtifact')) return;
  const existing = new Set((kernel.designerDb.prepare('SELECT name FROM "FW_WebArtifact"').all() as { name: string }[]).map((r) => r.name));
  const rows = kernel.designerDb.prepare('SELECT kind, name, json FROM "SystemWebArtifact"').all() as { kind: string; name: string; json: string }[];
  const insert = kernel.designerDb.prepare('INSERT OR IGNORE INTO "FW_WebArtifact" (kind, name, json) VALUES (?, ?, ?)');
  for (const row of rows) {
    const converted = convertLegacyArtifact(row);
    if (existing.has(converted.name)) continue;
    // the old SystemRole/FW_Role enum is obsolete — role names now come from the FW_Role list (kind: 'role') artifacts only
    if (converted.kind === 'enum' && converted.name === 'FW_Role') continue;
    insert.run(converted.kind, converted.name, converted.json);
  }
  // one-time migration — deleted artifacts must not resurrect on the next boot
  kernel.designerDb.exec(`DROP TABLE "SystemWebArtifact"`);
}

function convertLegacyArtifact(row: { kind: string; name: string; json: string }): { kind: string; name: string; json: string } {
  const replacements: [RegExp, string][] = [
    [/\bSystemUserRole\b/g, 'FW_UserRole'],
    [/\bSystemUserForm\b/g, 'FW_UserForm'],
    [/\bSystemUser\b/g, 'FW_User'],
    [/\bSystemSession\b/g, 'FW_Session'],
    [/\bSystemWebArtifact\b/g, 'FW_WebArtifact'],
    [/\bSystemRole\b/g, 'FW_Role'],
    [/\bFrameworkUserPrivilege\b/g, 'FW_FrameworkUserPrivilege'],
    [/\bFrameworkUserDuty\b/g, 'FW_FrameworkUserDuty'],
    [/\bFrameworkUser\b/g, 'FW_FrameworkUser'],
    [/\bSystemAdminDuty\b/g, 'FW_SystemAdminDuty'],
    [/\bSystemAdminRole\b/g, 'FW_SystemAdminRole'],
    [/\bSystemAdmin\b/g, 'FW_SystemAdmin'],
    [/\bSalesOrderProcessing\b/g, 'ERP_SalesOrderProcessing'],
    [/\bSalesOrderProcess\b/g, 'ERP_SalesOrderProcess'],
    [/\bMasterDataMaintenance\b/g, 'ERP_MasterDataMaintenance'],
    [/\bMasterDataMaintain\b/g, 'ERP_MasterDataMaintain'],
    [/\bSalesManager\b/g, 'ERP_SalesManager'],
    [/\bSalesClerk\b/g, 'ERP_SalesClerk'],
    [/\bAdmin\b/g, 'ERP_Admin'],
    [/\bMainMenu\b/g, 'ERP_MainMenu'],
    [/\bSalesStatus\b/g, 'ERP_SalesStatus'],
    [/\bDirPartyType\b/g, 'ERP_DirPartyType'],
    [/\bDirPartyTableForm\b/g, 'ERP_DirPartyTableForm'],
    [/\bSalesTableForm\b/g, 'ERP_SalesTableForm'],
    [/\bInventItemForm\b/g, 'ERP_InventItemForm'],
    [/\bCustTableForm\b/g, 'ERP_CustTableForm'],
    [/\bVendTableForm\b/g, 'ERP_VendTableForm'],
    [/\berp\.credit\.Logic\b/g, 'ERP_Logic_Extension'],
    [/\berp\.Logic\b/g, 'ERP_Logic'],
  ];
  let name = row.name;
  let json = row.json;
  for (const [from, to] of replacements) {
    name = name.replace(from, to);
    json = json.replace(from, to);
  }
  return { kind: row.kind === 'script' && name.endsWith('_Extension') ? 'scriptExtension' : row.kind, name, json };
}

/**
 * Older releases auto-injected a default 'ClientCustom' model into every app
 * manifest, so designer-created apps were stored without a `models` array.
 * Now that user apps start with no models, patch stored manifests by
 * harvesting the model names their own artifacts reference — otherwise those
 * artifacts fail "unknown model" at boot and get skipped.
 */
function migrationApplied(kernel: Kernel, migration: string): boolean {
  return Boolean(kernel.db.prepare('SELECT 1 FROM "FW_Migration" WHERE migration=?').get(migration));
}

function markMigration(kernel: Kernel, migration: string): void {
  kernel.db.prepare(`INSERT OR IGNORE INTO "FW_Migration" (createdAt,createdBy,modifiedAt,modifiedBy,migration,appliedAt) VALUES (CURRENT_TIMESTAMP,'migration',CURRENT_TIMESTAMP,'migration',?,CURRENT_TIMESTAMP)`).run(migration);
}

function migrateManifestModels(kernel: Kernel): void {
  const migration = 'v0.1.1.0-explicit-models';
  if (migrationApplied(kernel, migration)) return;
  if (!tableExists(kernel.designerDb, 'FW_WebArtifact')) return;
  const rows = kernel.designerDb.prepare('SELECT name, json FROM "FW_WebArtifact"').all() as { name: string; json: string }[];
  const artifacts: ({ kind: string; name: string; app?: string; model?: string; layer?: string; models?: Array<{ name: string; label?: string; layer: string }> } & { rowName: string })[] = [];
  for (const row of rows) {
    try { artifacts.push({ ...JSON.parse(row.json), rowName: row.name }); } catch { /* skipped at boot anyway */ }
  }
  const update = kernel.designerDb.prepare('UPDATE "FW_WebArtifact" SET json = ?, modifiedAt = CURRENT_TIMESTAMP, modifiedBy = ? WHERE name = ?');
  kernel.designerDb.transaction(() => {
    for (const manifest of artifacts) {
      if (manifest.kind !== 'app') continue;
      const children = artifacts.filter((artifact) => artifact.kind !== 'app' && artifact.app === manifest.name);
      const models = new Map<string, string>((manifest.models ?? []).map((model) => [model.name, model.layer]));
      for (const artifact of children) if (artifact.model && !models.has(artifact.model)) models.set(artifact.model, artifact.layer ?? 'CUS');
      const legacyDefaults: Record<string, { name: string; layer: string }> = {
        erp: { name: 'MiniERPApplication', layer: 'SYS' },
        'erp.credit': { name: 'MiniERPCredit', layer: 'DEV' },
        web: { name: 'ClientCustom', layer: 'CUS' },
      };
      if (models.size === 0 && legacyDefaults[manifest.name]) {
        const legacy = legacyDefaults[manifest.name]!;
        models.set(legacy.name, legacy.layer);
      }
      if (models.size === 0) continue;
      if (!manifest.models?.length) {
        const { rowName: _rowName, ...wire } = manifest;
        update.run(JSON.stringify({ ...wire, models: [...models.entries()].map(([name, layer]) => ({ name, label: name, layer })) }), 'migration', manifest.rowName);
      }
      if (models.size === 1) {
        const [modelName, modelLayer] = [...models.entries()][0]!;
        for (const child of children.filter((artifact) => !artifact.model)) {
          const { rowName: _rowName, ...wire } = child;
          update.run(JSON.stringify({ ...wire, model: modelName, layer: modelLayer }), 'migration', child.rowName);
        }
      }
    }
    const appLess = artifacts.filter((artifact) => artifact.kind !== 'app' && !artifact.app);
    if (appLess.length) {
      const modelName = 'ClientCustom';
      for (const artifact of appLess) {
        const { rowName: _rowName, ...wire } = artifact;
        update.run(JSON.stringify({ ...wire, app: 'web', model: artifact.model ?? modelName, layer: artifact.layer ?? 'CUS' }), 'migration', artifact.rowName);
      }
      if (!artifacts.some((artifact) => artifact.kind === 'app' && artifact.name === 'web')) {
        const manifest = { kind: 'app', name: 'web', label: 'Legacy Web', models: [{ name: modelName, label: 'Client Custom', layer: 'CUS' }] };
        kernel.designerDb.prepare(`INSERT INTO "FW_WebArtifact" (createdAt,createdBy,modifiedAt,modifiedBy,kind,name,json) VALUES (CURRENT_TIMESTAMP,'migration',CURRENT_TIMESTAMP,'migration','app','web',?)`).run(JSON.stringify(manifest));
      }
    }
  })();
  markMigration(kernel, migration);
}

/** v0.1.4.0: persist compatibility normalization and canonical extension names without touching business data. */
function migrateV014DesignerMetadata(kernel: Kernel): void {
  const migration = 'v0.1.4.0-layered-customization';
  if (!tableExists(kernel.designerDb, 'FW_WebArtifact')) return;
  kernel.designerDb.exec(`
    CREATE TABLE IF NOT EXISTS "FW_DesignerMigration" (
      migration TEXT PRIMARY KEY, appliedAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS "FW_MetadataMigrationAudit" (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      migration TEXT NOT NULL, originalName TEXT NOT NULL, migratedName TEXT NOT NULL,
      originalJson TEXT NOT NULL, migratedJson TEXT NOT NULL, status TEXT NOT NULL,
      createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  if (kernel.designerDb.prepare('SELECT 1 FROM "FW_DesignerMigration" WHERE migration=?').get(migration)) return;
  const rows = kernel.designerDb.prepare('SELECT kind,name,json FROM "FW_WebArtifact" ORDER BY name').all() as { kind: string; name: string; json: string }[];
  const names = new Set(rows.map((row) => row.name));
  const targetFields: Record<string, string> = {
    tableExtension: 'table', enumExtension: 'enum', formExtension: 'form', menuExtension: 'menu',
    privilegeExtension: 'privilege', dutyExtension: 'duty', roleExtension: 'role', scriptExtension: 'script',
    viewExtension: 'view', chartExtension: 'chart', functionExtension: 'function',
  };
  const update = kernel.designerDb.prepare('UPDATE "FW_WebArtifact" SET kind=?, name=?, json=?, modifiedAt=CURRENT_TIMESTAMP, modifiedBy=? WHERE name=?');
  const audit = kernel.designerDb.prepare('INSERT INTO "FW_MetadataMigrationAudit" (migration,originalName,migratedName,originalJson,migratedJson,status) VALUES (?,?,?,?,?,?)');
  kernel.designerDb.transaction(() => {
    for (const row of rows) {
      let parsed: any;
      try { parsed = JSON.parse(row.json); } catch { continue; }
      let normalized = parsed.kind === 'app' ? structuredClone(parsed) : normalizeLegacyArtifact(parsed);
      let nextName = row.name;
      let status = 'normalized';
      const targetField = targetFields[normalized.kind];
      if (targetField && normalized.app && normalized.model && normalized[targetField]) {
        const canonical = canonicalExtensionName(normalized.app, normalized.model, normalized[targetField]);
        if (canonical !== row.name) {
          if (!names.has(canonical)) {
            names.delete(row.name); names.add(canonical); nextName = canonical; status = 'renamed';
          } else status = 'collision';
        }
      }
      normalized = { ...normalized, name: nextName };
      const nextJson = JSON.stringify(normalized);
      if (nextJson !== row.json || nextName !== row.name || normalized.kind !== row.kind) {
        update.run(normalized.kind, nextName, nextJson, 'v0.1.4.0-migration', row.name);
        audit.run(migration, row.name, nextName, row.json, nextJson, status);
      }
    }
    kernel.designerDb.prepare('INSERT INTO "FW_DesignerMigration" (migration) VALUES (?)').run(migration);
  })();
}

/**
 * v0.1.1.0 used to grant Customize on every App to FW_FrameworkUser users. Customize is an explicit
 * administrator grant, so this step no longer grants anything; it only records that it ran.
 * Grants made by earlier versions are removed by revokeMigratedCustomize (v1.4.4).
 */
function migrateFrameworkUserCustomization(kernel: Kernel): void {
  const migration = 'v0.1.1.0-framework-user-customize';
  if (migrationApplied(kernel, migration)) return;
  kernel.db.transaction(() => markMigration(kernel, migration))();
}

/**
 * Revokes Customize that the v0.1.1.0 migration granted to non-admin users. The grant's source is read
 * from FW_AppAccessOrigin, not from FW_AppAccess.modifiedBy, because modifiedBy is rewritten whenever an
 * administrator saves the user. Rows still marked modifiedBy = 'migration' are tagged first; rows whose
 * origin was lost before v1.4.5 appear in the Customize review list instead. Admin rows are kept.
 * Each revoked grant is written to FW_AccessRevocationAudit so administrators can review it and
 * regrant it through Users & Security. Idempotent: the marker row prevents a second run.
 * Runs as v1.4.4 (first install of the step) and again as v1.4.5 (revoke by origin on upgraded databases).
 */
function revokeMigratedCustomizeByOrigin(kernel: Kernel, migration: string): void {
  if (migrationApplied(kernel, migration)) return;
  ensureAppAccessOriginTable(kernel.db);
  kernel.db.exec(`CREATE TABLE IF NOT EXISTS "FW_AccessRevocationAudit" (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    migration TEXT NOT NULL,
    userId INTEGER NOT NULL,
    username TEXT NOT NULL,
    appName TEXT NOT NULL,
    revokedAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  const revoked: { username: string; appName: string }[] = [];
  kernel.db.transaction(() => {
    // Untouched migration grants have never been saved by an administrator; record their origin now.
    kernel.db.prepare(`
      INSERT OR IGNORE INTO "FW_AppAccessOrigin" (userId, appName, source)
      SELECT userId, appName, 'migration' FROM "FW_AppAccess" WHERE canCustomize = 1 AND modifiedBy = 'migration'
    `).run();
    const targets = kernel.db.prepare(`
      SELECT a.id, a.userId, a.appName, u.username
      FROM "FW_AppAccess" a
      JOIN "FW_User" u ON u.id = a.userId
      JOIN "FW_AppAccessOrigin" o ON o.userId = a.userId AND o.appName = a.appName AND o.source = 'migration'
      WHERE a.canCustomize = 1
        AND NOT EXISTS (SELECT 1 FROM "FW_UserRole" r WHERE r.userId = a.userId AND r.role = 'FW_SystemAdminRole')
      ORDER BY u.username, a.appName
    `).all() as { id: number; userId: number; appName: string; username: string }[];
    const revoke = kernel.db.prepare(`UPDATE "FW_AppAccess" SET canCustomize=0, modifiedAt=CURRENT_TIMESTAMP, modifiedBy='migration' WHERE id=?`);
    const clearOrigin = kernel.db.prepare('DELETE FROM "FW_AppAccessOrigin" WHERE userId=? AND appName=?');
    const audit = kernel.db.prepare(`INSERT INTO "FW_AccessRevocationAudit" (migration,userId,username,appName) VALUES (?,?,?,?)`);
    for (const target of targets) {
      revoke.run(target.id);
      clearOrigin.run(target.userId, target.appName);
      audit.run(migration, target.userId, target.username, target.appName);
      revoked.push({ username: target.username, appName: target.appName });
    }
    markMigration(kernel, migration);
  })();
  if (revoked.length) {
    const list = revoked.map((entry) => `${JSON.stringify(entry.username)} on ${JSON.stringify(entry.appName)}`).join(', ');
    console.warn(`[Migration ${migration.split('-')[0]}] Removed Customize granted by the v0.1.1.0 migration from ${revoked.length} grant(s): ${list}. Review them in Users & Security and regrant where needed.`);
  }
}

export function buildServer(options: ServerOptions = {}): FastifyInstance {
  const dbPath = options.dbPath ?? ':memory:';
  const designerDbPath = options.designerDbPath ?? (dbPath === ':memory:' ? undefined : dbPath.replace(/\.sqlite$|\.db$/i, '.designer.sqlite'));
  const kernel = new Kernel(dbPath, designerDbPath);
  registerSystemApp(kernel);
  kernel.registerNativeLogic(registerSystemHooks);
  const appDirs = [...(options.appDirs ?? [])];
  for (const dir of appDirs) kernel.loadAppFromDir(dir);
  for (const result of [kernel.sync({ deferIndexDrops: true }), kernel.syncDesigner()]) {
    for (const issue of result.indexErrors) console.warn(`[Schema sync] ${issue.table}.${issue.name}: ${issue.error}`);
  }
  migrateLegacyCoreTables(kernel);
  // boot-time only (seed-style logic isn't idempotent) — persistent hooks
  // belong in kernel.registerNativeLogic or script artifacts
  options.registerLogic?.(kernel);
  // First-boot: seed designer.db with all metadata if empty
  seedDesignerDb(kernel);
  migrateLegacyDesignerArtifacts(kernel);
  migrateManifestModels(kernel);
  migrateV014DesignerMetadata(kernel);

  // merge web-designer artifacts from designer.db into the registry
  const webArtifactErrors = bootWebArtifacts(kernel);
  // Only remove stale managed indexes after every file and persisted web artifact
  // has loaded. If any artifact failed to load, keep existing extension indexes.
  if (webArtifactErrors.length === 0) {
    const result = kernel.sync();
    for (const issue of result.indexErrors) console.warn(`[Schema sync] ${issue.table}.${issue.name}: ${issue.error}`);
  }
  migrateLegacyRoleTables(kernel);
  migrateRoleValuesToNames(kernel);
  migrateFrameworkUserCustomization(kernel);
  revokeMigratedCustomizeByOrigin(kernel, 'v1.4.4-revoke-migrated-customize');
  revokeMigratedCustomizeByOrigin(kernel, 'v1.4.5-revoke-migrated-customize-by-origin');
  ensureLoginLockTable(kernel.db);

  const initialCtx = kernel.context();
  const legacyAdmin = initialCtx.select('FW_User').whereEq({ username: 'admin' }).firstOnly();
  const legacyDefaultPassword = Boolean(
    legacyAdmin?.f.passwordHash && verifyPassword('admin', legacyAdmin.f.passwordHash as string),
  );
  if (legacyDefaultPassword) {
    for (const session of initialCtx.select('FW_Session').whereEq({ username: 'admin' }).toArray()) session.delete();
  }

  const hasEnabledSystemAdmin = (): boolean => {
    try {
      const roleRows = kernel.context().select('FW_UserRole').whereEq({ role: 'FW_SystemAdminRole' }).toArray();
      return roleRows.some((row) => {
        const user = kernel.context().find('FW_User', row.f.userId as number);
        return Boolean(user?.f.enabled) && !(user?.f.username === 'admin' && legacyDefaultPassword);
      });
    } catch { return false; }
  };

  let setupRequired = legacyDefaultPassword || !hasEnabledSystemAdmin();
  let setupCompleting = false;
  let setupFailures = 0;
  let setupExpiresAt = Date.now() + SETUP_TTL_MS;
  const setupCode = options.setupCode ?? randomBytes(6).toString('hex').toUpperCase();
  const setupCodeHash = createHash('sha256').update(setupCode).digest();
  if (setupRequired) {
    console.log(`[Setup] Administrator setup required. One-time code: ${setupCode} (expires in 15 minutes)`);
  }

  const trustProxySetting = parseTrustProxy(process.env.EMU_TRUST_PROXY);
  const app = Fastify({ logger: false, trustProxy: trustProxySetting });
  const integrations = createIntegrationManager(kernel, designerDbPath);
  app.register(cookie);
  app.register(multipart);

  // Serve the built client (packages/client/dist) as static files when it exists.
  // In local dev, the client runs its own Vite dev server (5199) and this dist folder
  // won't exist yet - skip silently so `pnpm --filter @emu/server dev` alone still works.
  const clientDist = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'dist');
  if (existsSync(clientDist)) {
    app.register(fastifyStatic, { root: clientDist });
    app.setNotFoundHandler((req, reply) => {
      if (req.raw.url?.startsWith('/api/')) {
        return reply.status(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html', clientDist);
    });
  }

  app.decorate('kernel', kernel);
  app.addHook('onClose', async () => { kernel.close(); });
  app.get('/api/health', () => ({ ok: true }));

  const systemCtx = () => kernel.context({ user: 'system' });

  const currentUser = (req: FastifyRequest): AuthUser | null =>
    resolveSession(systemCtx(), req.cookies[COOKIE_NAME]);

  const requireUser = (req: FastifyRequest): AuthUser => {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('Not authenticated'), { statusCode: 401 });
    return user;
  };

  const rolesOf = (username: string): string[] => {
    const ctx = systemCtx();
    const user = ctx.select('FW_User').whereEq({ username }).firstOnly();
    if (!user || !user.f.id) return [];
    try {
      return ctx
        .select('FW_UserRole')
        .whereEq({ userId: user.f.id as number })
        .toArray()
        .map((r) => r.f.role as string);
    } catch {
      return [];
    }
  };

  const appAccessOf = (username: string): { openApps: Set<string>; customizeApps: Set<string>; hasRows: boolean } => {
    const ctx = systemCtx();
    const user = ctx.select('FW_User').whereEq({ username }).firstOnly();
    const openApps = new Set<string>();
    const customizeApps = new Set<string>();
    if (!user || !user.f.id || !kernel.registry.hasTable('FW_AppAccess')) {
      return { openApps, customizeApps, hasRows: false };
    }
    const rows = ctx.select('FW_AppAccess').whereEq({ userId: user.f.id as number }).toArray();
    for (const row of rows) {
      const appName = row.f.appName as string;
      if (row.f.canOpen) openApps.add(appName);
      if (row.f.canCustomize) customizeApps.add(appName);
    }
    return { openApps, customizeApps, hasRows: rows.length > 0 };
  };

  const policyOf = (username: string): SecurityPolicy => {
    const roles = rolesOf(username);
    if (roles.includes('FW_SystemAdminRole')) return allowAll;
    const base = buildRolePolicy(kernel.registry, roles);
    const access = appAccessOf(username);
    const canOpenArtifact = (name: string) => {
      const owner = kernel.appForArtifact(name);
      return Boolean(owner && owner !== 'system' && access.openApps.has(owner));
    };
    const formAccess = base.accessibleForms();
    return {
      can: (table, op) => base.can(table, op) && canOpenArtifact(table),
      accessibleForms: () => new Set(
        (formAccess === 'all' ? kernel.registry.allForms().map((form) => form.name) : [...formAccess])
          .filter(canOpenArtifact),
      ),
      canFunction: (name) => base.canFunction(name) && canOpenArtifact(name),
      canReport: (name) => base.canReport(name) && canOpenArtifact(name),
      canView: (name) => base.canView(name) && canOpenArtifact(name),
      canChart: (name) => base.canChart(name) && canOpenArtifact(name),
      canPrivilege: (name) => base.canPrivilege(name) && canOpenArtifact(name),
      rowScope: base.rowScope,
    };
  };

  const userCtx = (req: FastifyRequest): DataContext => {
    const { username } = requireUser(req);
    return kernel.context({ user: username }, policyOf(username));
  };

  registerNavigationPreferenceRoutes(app, kernel, {
    requireUser,
    policyOf,
    isFrameworkAdmin: (username) => rolesOf(username).includes('FW_SystemAdminRole'),
    openApps: (username) => appAccessOf(username).openApps,
  });
  registerAttachmentRoutes(app, kernel, { userCtx });
  registerDataEntityRoutes(app, kernel, { userCtx });

  const dataTable = (name: string, req?: FastifyRequest) => {
    void req;
    if (PROTECTED_TABLES.has(name)) {
      throw Object.assign(new Error(`Unknown table '${name}'`), { statusCode: 404 });
    }
    if (!kernel.registry.hasTable(name)) {
      throw Object.assign(new Error(`Unknown table '${name}'`), { statusCode: 404 });
    }
    return kernel.registry.getTable(name);
  };

  /** Query-string values arrive as strings; coerce to the field's storage type. */
  const coerce = (tableName: string, field: string, value: string): FieldValue => {
    const meta = kernel.registry.getTable(tableName).fields.find((f) => f.name === field);
    if (!meta) return value; // system fields (id) — numeric below
    switch (meta.type) {
      case 'int':
      case 'real':
      case 'enum':
      case 'reference': {
        const numeric = Number(value);
        if (!value.trim() || !Number.isFinite(numeric)) throw new ValidationError(`${tableName}.${field} expects a number`);
        return numeric;
      }
      case 'boolean':
        return value === 'true' || value === '1' ? 1 : 0;
      default:
        return value;
    }
  };

  /** Writes may only touch metadata-defined, non-readOnly fields — never system columns. */
  const writableBody = (tableName: string, body: { [field: string]: FieldValue }, operation: 'create' | 'update' = 'create') => {
    const table = kernel.registry.getTable(tableName);
    const fields = new Map(table.fields.map((f) => [f.name, f]));
    const output: { [field: string]: FieldValue } = {};
    for (const [name, value] of Object.entries(body ?? {})) {
      if ((SYSTEM_FIELDS as readonly string[]).includes(name)) continue;
      const field = fields.get(name);
      if (!field) throw new ValidationError(`${tableName}: unknown field '${name}'`);
      const editable = !field.readOnly && (operation === 'create' ? field.allowEditOnCreate !== false : field.allowEdit !== false);
      if (!editable) throw new ValidationError(`${tableName}.${name} cannot be edited ${operation === 'create' ? 'during creation' : 'after creation'}`);
      if (field.encrypted && value === ENCRYPTED_FIELD_MASK) {
        if (operation === 'update') continue;
        throw new ValidationError(`${tableName}.${name}: configured-value mask is not a valid new secret`);
      }
      if (field.encrypted && (value === '' || value === null)) continue;
      if (field.type === 'datetime' && typeof value === 'string' && value.trim()) {
        let text = value.trim().replace(' ', 'T');
        if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(text)) text += 'Z';
        const instant = new Date(text);
        if (!Number.isFinite(instant.getTime())) throw new ValidationError(tableName + '.' + name + ': invalid datetime');
        output[name] = instant.toISOString();
      } else output[name] = value;
    }
    return output;
  };

  app.setErrorHandler((err: unknown, _req, reply) => {
    if (err instanceof ValidationError || err instanceof DataEventCancelled) {
      return reply.status(422).send({ error: err.message });
    }
    if (err instanceof SecurityError) {
      return reply.status(403).send({ error: err.message });
    }
    if (err instanceof MetadataError) {
      return reply.status(404).send({ error: err.message });
    }
    const details = typeof err === 'object' && err !== null ? err : {};
    const rawStatus = 'statusCode' in details ? details.statusCode : undefined;
    // Fastify 5 rejects non-HTTP status codes, which would bypass this handler's JSON shape.
    const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
      ? rawStatus
      : 500;
    if (status === 500) {
      // Internal error text can contain paths, SQL or other internals; keep it in the server log only.
      console.error('[Server] Unhandled error:', err);
      return reply.status(500).send({ error: 'Internal server error' });
    }
    const message = 'message' in details ? String(details.message) : String(err);
    return reply.status(status).send({ error: message });
  });

  // ---- auth ----

  app.get('/api/setup/status', () => ({
    branding: { title: options.appTitle ?? 'EmuFramework' },
    required: setupRequired,
    expiresAt: setupRequired ? new Date(setupExpiresAt).toISOString() : null,
    legacyReset: setupRequired && legacyDefaultPassword,
    username: setupRequired && legacyDefaultPassword ? 'admin' : null,
  }));

  app.post<{ Body: { code?: string; username?: string; displayName?: string; password?: string } }>('/api/setup/complete', (req, reply) => {
    if (!setupRequired) return reply.status(409).send({ error: 'Administrator setup is already complete' });
    if (setupCompleting) return reply.status(409).send({ error: 'Administrator setup is already in progress' });
    if (Date.now() > setupExpiresAt || setupFailures >= SETUP_MAX_FAILURES) {
      return reply.status(410).send({ error: 'Setup code expired; restart the server to generate a new code' });
    }
    const candidateHash = createHash('sha256').update(String(req.body?.code ?? '').trim().toUpperCase()).digest();
    if (!timingSafeEqual(candidateHash, setupCodeHash)) {
      setupFailures += 1;
      return reply.status(403).send({ error: 'Invalid setup code' });
    }
    const requestedUsername = String(req.body?.username ?? '').trim();
    const username = legacyDefaultPassword ? 'admin' : requestedUsername;
    const displayName = String(req.body?.displayName ?? '').trim() || username;
    const password = String(req.body?.password ?? '');
    if (!/^[A-Za-z0-9._-]{3,60}$/.test(username)) return reply.status(422).send({ error: 'Username must be 3-60 letters, numbers, dots, underscores, or hyphens' });
    if (password.length < 12) return reply.status(422).send({ error: 'Password must be at least 12 characters' });
    setupCompleting = true;
    try {
      const ctx = kernel.context();
      ctx.tts(() => {
        let user = ctx.select('FW_User').whereEq({ username }).firstOnly();
        if (user && !legacyDefaultPassword) throw Object.assign(new Error('Username already exists'), { statusCode: 409 });
        if (user) user.setMany({ displayName, passwordHash: hashPassword(password), password: null, enabled: true }).update();
        else {
          user = ctx.newRecord('FW_User').setMany({ username, displayName, passwordHash: hashPassword(password), enabled: true });
          user.insert();
        }
        const existingRole = ctx.select('FW_UserRole').whereEq({ userId: user.id as number }).where('role', '=', 'FW_SystemAdminRole').firstOnly();
        if (!existingRole) ctx.newRecord('FW_UserRole').setMany({ userId: user.id, username, role: 'FW_SystemAdminRole' }).insert();
        for (const session of ctx.select('FW_Session').whereEq({ username }).toArray()) session.delete();
      });
      setupRequired = false;
      setupExpiresAt = 0;
      const token = login(kernel.context(), username, password);
      if (!token) throw new Error('Administrator setup succeeded but login failed');
      reply.setCookie(COOKIE_NAME, token, { path: '/', httpOnly: true, sameSite: 'lax', secure: SECURE_COOKIES });
      return { ok: true };
    } finally {
      setupCompleting = false;
    }
  });

  // Sign-in has its own rate limit. It is registered in a child scope so the limiter is loaded
  // before the route is added; a global limit would throttle the whole app.
  // With EMU_TRUST_PROXY set, req.ip is the real client, so the limit is per client IP. Without it,
  // behind a reverse proxy req.ip is the proxy for everybody, so the tight limit is per IP+username
  // and the per-IP limit is only a high ceiling that keeps many different users from sharing one budget.
  let warnedUntrustedForwardedFor = false;
  const proxyTrusted = trustProxySetting !== false;
  const loginAttempts = new Map<string, { count: number; resetAt: number }>();
  const overPairLimit = (key: string, now: number): boolean => {
    if (loginAttempts.size > 10_000) for (const [entry, value] of loginAttempts) if (value.resetAt <= now) loginAttempts.delete(entry);
    const current = loginAttempts.get(key);
    if (!current || current.resetAt <= now) { loginAttempts.set(key, { count: 1, resetAt: now + 60_000 }); return false; }
    current.count += 1;
    return current.count > LOGIN_IP_MAX_PER_MINUTE;
  };
  app.register(async (signInScope) => {
    await signInScope.register(rateLimit, { global: false, keyGenerator: (req) => clientAddressKey(req.ip) });
    signInScope.post<{ Body: { username?: string; password?: string } }>('/api/login', {
      config: { rateLimit: { max: proxyTrusted ? LOGIN_IP_MAX_PER_MINUTE : LOGIN_IP_CEILING_PER_MINUTE, timeWindow: '1 minute' } },
    }, (req, reply) => {
      if (setupRequired) return reply.status(409).send({ error: 'Administrator setup is required' });
      if (!warnedUntrustedForwardedFor && !process.env.EMU_TRUST_PROXY?.trim() && req.headers['x-forwarded-for'] !== undefined) {
        warnedUntrustedForwardedFor = true;
        console.warn('[Auth] X-Forwarded-For received but EMU_TRUST_PROXY is not set; all clients behind a reverse proxy share one address. Set EMU_TRUST_PROXY if this server is behind a proxy.');
      }
      const { username, password } = req.body ?? {};
      // Every rejection has the same status and body, so a locked, disabled, unknown or wrong-password
      // username cannot be told apart from the response alone.
      const reject = () => reply.status(401).send({ error: 'Invalid credentials' });
      if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) return reject();
      const now = Date.now();
      const key = loginLockKey(username);
      // The device cookie is named per username so several users of one browser each keep theirs.
      const deviceCookie = `nf_device_${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
      const deviceToken = req.cookies[deviceCookie];
      if (!proxyTrusted && overPairLimit(`${clientAddressKey(req.ip)}|${key}`, now) && !isTrustedDevice(kernel.db, username, deviceToken, now)) {
        return reply.status(429).send({ statusCode: 429, error: 'Too Many Requests', message: 'Rate limit exceeded, retry in 1 minute' });
      }
      const attempt = { throttlePair: !proxyTrusted, deviceToken };
      if (activeLoginLock(kernel.db, username, now, req.ip, attempt)) {
        equalizeLoginTiming(password);
        console.warn(`[Auth] Sign-in refused: ${JSON.stringify(key)} is locked (client ${req.ip})`);
        return reject();
      }
      const token = login(systemCtx(), username, password);
      if (!token) {
        const outcome = recordLoginFailure(kernel.db, username, now, req.ip, attempt);
        console.warn(`[Auth] Failed sign-in for ${JSON.stringify(key)} (client ${req.ip})`);
        if (outcome.locked) {
          console.warn(`[Auth] ${JSON.stringify(key)} ${proxyTrusted ? 'locked' : 'throttled'} until ${outcome.lockedUntil} after ${LOGIN_MAX_FAILURES} or more failed sign-ins (client ${req.ip})`);
        }
        if (outcome.accountThrottledUntil) {
          console.warn(`[Auth] ${JSON.stringify(key)} throttled for all new browsers until ${outcome.accountThrottledUntil} after many failed sign-ins`);
        }
        return reject();
      }
      clearLoginFailures(kernel.db, username, req.ip);
      // Only browsers (which send Origin on a POST) are remembered; API clients keep a single session cookie.
      if (req.headers.origin !== undefined) {
        const nextDeviceToken = randomBytes(32).toString('hex');
        rememberLoginDevice(kernel.db, username, nextDeviceToken, now, deviceToken);
        reply.setCookie(deviceCookie, nextDeviceToken, { path: '/api/login', httpOnly: true, sameSite: 'lax', secure: SECURE_COOKIES, maxAge: LOGIN_TRUST_MS / 1000 });
      }
      reply.setCookie(COOKIE_NAME, token, { path: '/', httpOnly: true, sameSite: 'lax', secure: SECURE_COOKIES });
      return { ok: true };
    });
  });

  app.post('/api/logout', (req, reply) => {
    const token = req.cookies[COOKIE_NAME];
    if (token) logout(systemCtx(), token);
    reply.clearCookie(COOKIE_NAME, { path: '/' });
    return { ok: true };
  });

  app.get('/api/me', (req) => {
    const user = requireUser(req);
    return { ...user, roles: rolesOf(user.username) };
  });

  app.patch<{ Body: { locale?: string } }>('/api/me/locale', (req, reply) => {
    const user = requireUser(req);
    const raw = String(req.body?.locale ?? '').trim();
    let locale: string;
    try { locale = normalizeLocale(raw, 'locale'); }
    catch (error) { return reply.status(400).send({ error: (error as Error).message }); }
    kernel.db.prepare('UPDATE "FW_User" SET locale=?, modifiedAt=CURRENT_TIMESTAMP, modifiedBy=? WHERE username=?').run(locale, user.username, user.username);
    return { ok: true, locale };
  });

  // ---- metadata (filtered by the caller's security policy) ----

  app.get('/api/metadata', (req) => {
    const user = requireUser(req);
    const policy = policyOf(user.username);
    const formAccess = policy.accessibleForms();
    const canOpen = (form: string) => {
      const metadata = kernel.registry.allForms().find((entry) => entry.name === form);
      return Boolean(
        metadata
        && !PROTECTED_TABLES.has(metadata.table)
        && (formAccess === 'all' || formAccess.has(form))
        && policy.can(metadata.table, 'read')
        && (metadata.lines ?? []).every((line) => policy.can(line.table, 'read')),
      );
    };
    const canOpenReport = (name: string) => {
      const report = kernel.registry.allReports().find((entry) => entry.name === name);
      return Boolean(report && policy.canReport(name) && policy.can(report.dataSource, 'read'));
    };
    const canOpenFunction = (name: string) => policy.canFunction(name);
    const canUseView = (name: string) => {
      if (!policy.canView(name) || !kernel.registry.hasView(name)) return false;
      const view = kernel.registry.getView(name);
      return [view.source.table, ...(view.joins ?? []).map((join) => join.table)].every((table) => policy.can(table, 'read'));
    };
    const userRoles = rolesOf(user.username);
    const isSystemAdmin = userRoles.includes('FW_SystemAdminRole');

    const forms = kernel.registry.allForms().filter((f) => !PROTECTED_TABLES.has(f.table) && canOpen(f.name)).map((f) => {
      const canUseAction = (action: NonNullable<typeof f.actions>[number]) => {
        const target = action.target ?? action.action;
        const type = action.type ?? 'function';
        const targetAllowed = type === 'report'
          ? policy.canReport(target ?? '')
          : type === 'picker'
            ? Boolean(action.picker && policy.can(action.picker.table, 'read'))
            : policy.canFunction(target ?? '');
        return targetAllowed && (!action.privilege || policy.canPrivilege(action.privilege));
      };
      return {
        ...f,
        actions: f.actions?.filter(canUseAction).map((action) => ({ ...action, disabled: false })),
        charts: f.charts?.filter((embedded) => {
          try { return policy.canChart(embedded.chart) && canUseView(kernel.registry.getChart(embedded.chart).view); } catch { return false; }
        }),
        lines: f.lines?.map((line) => ({ ...line, actions: line.actions?.filter(canUseAction).map((action) => ({ ...action, disabled: false })) })),
      };
    });
    const usedTables = new Set(forms.flatMap((f) => [f.table, ...(f.lines ?? []).map((l) => l.table)]));
    const visibleTables = kernel.registry
      .allTables()
      .filter((t) => !PROTECTED_TABLES.has(t.name))
      .filter((t) => policy.can(t.name, 'read') || usedTables.has(t.name))
      .map((t) => t);
    const visibleEnums = new Set(
      visibleTables.flatMap((table) => table.fields.filter((field) => field.type === 'enum' && field.enumName).map((field) => field.enumName!)),
    );

    // Recursively filter menu items by security
    const filterItems = (
      items: MenuItemMeta[] | undefined,
      allowRoutes = false,
    ): typeof items => {
      if (!items) return items;
      return items
        .map((item) => {
          if (!isMenuItemVisible(item)) return null;
          if (item.items) {
            const children = filterItems(item.items, allowRoutes);
            // keep container if it has visible children or a visible form
            const targetVisible = item.target?.type === 'form' ? canOpen(item.target.name) : item.target?.type === 'report' ? canOpenReport(item.target.name) : item.target?.type === 'function' ? canOpenFunction(item.target.name) : false;
            if ((children && children.length > 0) || (item.form && canOpen(item.form)) || targetVisible || (allowRoutes && item.route)) {
              return { ...item, items: children };
            }
            return null;
          }
          if (allowRoutes && item.route) return item;
          if (item.target?.type === 'form' && canOpen(item.target.name)) return item;
          if (item.target?.type === 'report' && canOpenReport(item.target.name)) return item;
          if (item.target?.type === 'function' && canOpenFunction(item.target.name)) return item;
          return item.form && canOpen(item.form) ? item : null;
        })
        .filter(Boolean) as typeof items;
    };

    // Build per-app grouping
    const allMenus = kernel.registry.allMenus();
    const isFrameworkAdmin = isSystemAdmin;
    const access = appAccessOf(user.username);
    const localeResolver = new LocaleResolver(kernel.registry);
    const frameworkMenus: typeof allMenus = [];
    const appMap = new Map<string, { name: string; label: string; defaultLocale: string; availableLocales: string[]; icon?: import('@emu/core').IconName; dependsOn?: string[]; models?: { name: string; label?: string; layer: import('@emu/core').LayerType }[]; modules: string[]; menus: typeof allMenus }>();
    for (const app of kernel.registry.loadedApps()) {
      appMap.set(app.name, {
        name: app.name,
        label: app.label ?? app.name,
        defaultLocale: kernel.registry.defaultLocaleOf(app.name),
        availableLocales: localeResolver.localesForApp(app.name),
        icon: app.icon,
        dependsOn: app.dependsOn,
        models: app.models,
        modules: kernel.modulesForApp(app.name),
        menus: [],
      });
    }

    for (const menu of allMenus) {
      const appName = kernel.appForArtifact(menu.name);
      if (appName === 'system') {
        const systemItems = menu.items.filter((item) => {
          if (item.route === '/account/password') return true;
          if (item.route === '/designer') return isFrameworkAdmin || access.customizeApps.size > 0;
          return isFrameworkAdmin;
        });
        const filtered = { ...menu, items: filterItems(systemItems, true) ?? [] };
        if (filtered.items.length > 0) frameworkMenus.push(filtered);
      } else if (appName && appMap.has(appName)) {
        const filtered = { ...menu, items: filterItems(menu.items) ?? [] };
        if (filtered.items.length > 0) {
          appMap.get(appName)!.menus.push(filtered);
        }
      } else {
        // Fallback: menu from unknown app (shouldn't happen)
        const filtered = { ...menu, items: filterItems(menu.items) ?? [] };
        if (filtered.items.length > 0) {
          frameworkMenus.push(filtered);
        }
      }
    }

    const metadata = {
      functionInputs: kernel.registry.allFunctions().filter(fn => policy.canFunction(fn.name)).map(fn => ({ name: fn.name, label: fn.label, imageInput: fn.imageInput })),
      branding: { title: options.appTitle ?? 'EmuFramework' },
      capabilities: {
        designer: isFrameworkAdmin || access.customizeApps.size > 0,
        maintenance: isFrameworkAdmin,
        tableBrowser: isFrameworkAdmin,
        securityAdmin: isFrameworkAdmin,
        myAccount: true,
      },
      tables: visibleTables.map(table => ({ ...table, fields: fieldsWithSystem(table) })),
      enums: kernel.registry.allEnums().filter((entry) => visibleEnums.has(entry.name)),
      forms,
      reports: kernel.registry.allReports().filter((r) => !PROTECTED_TABLES.has(r.dataSource) && policy.canReport(r.name) && policy.can(r.dataSource, 'read')),
      dataEntities: kernel.registry.allDataEntities().filter((entity) => policy.can(entity.rootTable, 'read') && (entity.lines ?? []).every((line) => policy.can(line.table, 'read'))),
      views: kernel.registry.allViews().filter((view) => canUseView(view.name)),
      charts: kernel.registry.allCharts().filter((chart) => policy.canChart(chart.name) && canUseView(chart.view)),
      privileges: isFrameworkAdmin ? kernel.registry.allPrivileges() : [],
      duties: isFrameworkAdmin ? kernel.registry.allDuties() : [],
      roles: isFrameworkAdmin ? kernel.registry.allRoles() : [],
      actions: [...kernel.actions.keys()].filter((name) => policy.canFunction(name)).sort(),
      frameworkMenus,
      apps: [...appMap.values()].filter((a) => {
        if (a.menus.length === 0) return false;
        if (a.name === 'system') return false;
        // App access is explicit: no FW_AppAccess row with canOpen = the app is invisible.
        // (Framework admins keep full visibility so they can manage everything.)
        if (isSystemAdmin) return true;
        return access.openApps.has(a.name);
      }),
      licenseNotices: kernel.registry.loadedApps().filter(a => isSystemAdmin || access.openApps.has(a.name)).flatMap(a => (a.models ?? []).flatMap(m => {
        const status = kernel.licenses.status(a.name, m);
        return status.blocked || status.status === 'expiring' ? [{ app: a.name, model: m.name, status: status.status, expiresAt: status.expiresAt }] : [];
      })),
    };
    return localizeMetadata(kernel.registry, metadata, user.locale);
  });

  // ---- web designer ----

  const requireDesigner = (req: FastifyRequest): string => {
    const user = requireUser(req);
    const access = appAccessOf(user.username);
    const allowed =
      rolesOf(user.username).includes('FW_SystemAdminRole') ||
      access.customizeApps.size > 0;
    if (!allowed) {
      throw Object.assign(new Error('Designer requires an administrator role'), { statusCode: 403 });
    }
    return user.username;
  };

  /** Which apps this user may customize in the Designer ('all' for framework admins). */
  const designerScope = (req: FastifyRequest): 'all' | Set<string> => {
    const user = requireUser(req);
    if (rolesOf(user.username).includes('FW_SystemAdminRole')) {
      return 'all';
    }
    return appAccessOf(user.username).customizeApps;
  };
  registerDesignerRoutes(app, kernel, requireDesigner, designerScope);
  const requireFrameworkAdmin = (req: FastifyRequest): string => {
    const user = requireUser(req);
    if (!rolesOf(user.username).includes('FW_SystemAdminRole')) {
      throw Object.assign(new Error('System maintenance requires a framework administrator'), { statusCode: 403 });
    }
    return user.username;
  };
  registerAiRoutes(app, kernel, { requireDesigner, designerScope, requireAdmin: requireFrameworkAdmin });
  registerSystemMaintenanceRoutes(app, kernel, requireFrameworkAdmin);
  registerAppModelRoutes(app, kernel, requireFrameworkAdmin);
  registerArchiveRoutes(app, kernel, requireFrameworkAdmin);
  registerAppDataManagementRoutes(app, kernel, requireFrameworkAdmin);
  registerFontRoutes(app, kernel, requireFrameworkAdmin, requireUser);
  registerIntegrationRoutes(app, integrations, requireFrameworkAdmin);
  registerUserSecurityRoutes(app, kernel, {
    requireUser,
    requireAdmin: requireFrameworkAdmin,
    cookieName: COOKIE_NAME,
    secureCookies: SECURE_COOKIES,
  });
  registerViewRoutes(app, kernel, {
    userCtx,
    requireAdmin: requireFrameworkAdmin,
    csvMaxRows: (() => {
      const configured = options.viewCsvMaxRows ?? Number(process.env.EMU_VIEW_CSV_MAX_ROWS ?? 100_000);
      return Number.isFinite(configured) ? Math.max(1, Math.trunc(configured)) : 100_000;
    })(),
  });

  // ---- actions (named server-side operations, e.g. SalesOrderPost) ----

  app.post<{ Params: { name: string }; Body: { [key: string]: unknown } }>(
    '/api/action/:name',
    async (req) => {
      const handler = kernel.actions.get(req.params.name);
      if (!handler) throw Object.assign(new Error(`Unknown action '${req.params.name}'`), { statusCode: 404 });
      const ctx = userCtx(req);
      if (!ctx.policy.canFunction(req.params.name)) throw new SecurityError(`Access denied: function '${req.params.name}'`);
      await validateFunctionImages(kernel, ctx, req.params.name, req.body ?? {});
      if (kernel.actionModes.get(req.params.name) === 'async') {
        return (await handler(ctx, req.body ?? {}, integrations.services)) ?? { ok: true };
      }
      return ctx.tts(() => handler(ctx, req.body ?? {}, integrations.services) ?? { ok: true });
    },
  );

  // ---- generic data API ----
  const drafts = recordDrafts(kernel);
  app.post<{ Params: { table: string }; Body: { [field: string]: FieldValue } }>('/api/data/:table/drafts', (req) => {
    const table = dataTable(req.params.table, req);
    const result = drafts.create(userCtx(req), table.name, writableBody(table.name, req.body ?? {}));
    return { ...result, record: publicRecord(table, result.record) };
  });
  app.post<{ Params: { table: string; token: string }; Body: { [field: string]: FieldValue } }>('/api/data/:table/drafts/:token/save', (req, reply) => {
    const table = dataTable(req.params.table, req);
    const record = drafts.save(userCtx(req), table.name, req.params.token, writableBody(table.name, req.body ?? {}));
    return reply.status(201).send(publicRecord(table, record));
  });

  app.get<{ Params: { table: string }; Querystring: ListQuery }>(
    '/api/data/:table',
    (req) => {
      const table = dataTable(req.params.table, req);
      const ctx = userCtx(req);
      const query = req.query as unknown as { [key: string]: string | undefined };
      const searchable = table.fields.filter((field) => !field.encrypted && (field.type === 'string' || field.type === 'int' || field.type === 'real')).map((field) => field.name);
      const q = buildFilteredQuery(ctx, table.name, query, coerce, searchable);
      const countQ = buildFilteredQuery(ctx, table.name, query, coerce, searchable);
      const limit = wholeNumber(req.query.limit, 50, 500);
      const offset = wholeNumber(req.query.offset, 0);
      q.limit(limit, offset);
      return { data: q.toArray().map((r) => publicRecord(table, r.toObject())), total: countQ.count() };
    },
  );

  registerImportExportRoutes(app, kernel, { userCtx, dataTable, coerce, writableBody });
  registerReportRoutes(app, kernel, { userCtx, coerce });

  app.get<{ Params: { table: string; id: string } }>('/api/data/:table/:id', (req) => {
    const table = dataTable(req.params.table, req);
    const rec = userCtx(req).find(table.name, Number(req.params.id));
    if (!rec) throw Object.assign(new Error('Not found'), { statusCode: 404 });
    return publicRecord(table, rec.toObject());
  });

  app.post<{ Params: { table: string }; Body: { [field: string]: FieldValue } }>(
    '/api/data/:table',
    (req, reply) => {
      const table = dataTable(req.params.table, req);
      const ctx = userCtx(req);
      return ctx.tts(() => {
        const rec = ctx.newRecord(table.name);
        rec.setMany(writableBody(table.name, req.body, 'create'));
        rec.insert();
        reply.status(201);
        return publicRecord(table, rec.toObject());
      });
    },
  );

  app.patch<{ Params: { table: string; id: string }; Body: { [field: string]: FieldValue } }>(
    '/api/data/:table/:id',
    (req) => {
      const table = dataTable(req.params.table, req);
      const ctx = userCtx(req);
      const rec = ctx.find(table.name, Number(req.params.id));
      if (!rec) throw Object.assign(new Error('Not found'), { statusCode: 404 });
      rec.setMany(writableBody(table.name, req.body, 'update'));
      rec.update();
      return publicRecord(table, rec.toObject());
    },
  );

  app.delete<{ Params: { table: string; id: string } }>('/api/data/:table/:id', async (req) => {
    const table = dataTable(req.params.table, req);
    const rec = userCtx(req).find(table.name, Number(req.params.id));
    if (!rec) throw Object.assign(new Error('Not found'), { statusCode: 404 });
    rec.delete();
    await deleteRecordAttachments(kernel, table.name, Number(req.params.id));
    return { ok: true };
  });

  return app;
}
