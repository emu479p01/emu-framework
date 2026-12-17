import DatabaseCtor from 'better-sqlite3';
import type { Database } from 'better-sqlite3';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { MetadataRegistry } from './metadata/registry.js';
import type { AnyMeta, AppManifest, TableMeta } from './metadata/types.js';
import { LAYER_ORDER } from './metadata/types.js';
import { dropStaleIndexes, syncSchema, type SyncOptions, type SyncResult } from './db/schemaSync.js';
import { ValidationError } from './data/hooks.js';
import { DataEventCancelled, EventBus } from './data/events.js';
import { HookRegistry } from './data/hooks.js';
import { DataContext, type SessionInfo } from './data/context.js';
import { allowAll, type SecurityPolicy } from './security/policy.js';
import { FieldEncryption } from './security/fieldEncryption.js';
import { LicenseManager } from './licensing.js';

export interface HttpRequestInput {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  json?: unknown;
  text?: string;
  timeoutMs?: number;
}

export interface HttpResponseOutput {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  text: string;
  json: unknown | null;
}

export interface EmailSendInput {
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  replyTo?: string;
  subject: string;
  text?: string;
  html?: string;
}

export interface FunctionServices {
  http: { request(input: HttpRequestInput): Promise<HttpResponseOutput> };
  email: { send(input: EmailSendInput): Promise<{ messageId: string; accepted: string[]; rejected: string[] }> };
}

export type ActionHandler = (ctx: DataContext, args: { [key: string]: unknown }, services?: FunctionServices) => unknown;
class LicensedActions extends Map<string, ActionHandler> {
  constructor(private capture: (name: string) => () => void) { super(); }
  override set(name: string, handler: ActionHandler): this {
    const guard = this.capture(name);
    return super.set(name, (ctx, args, services) => { ctx.guardWrite(guard); return handler(ctx, args, services); });
  }
}

type BootStep =
  | { kind: 'dir'; dir: string }
  | { kind: 'app'; manifest: AppManifest; artifacts: AnyMeta[] };

export interface WebArtifactError {
  /** No candidate artifacts became active. Callers must not persist any of them. */
  applyAborted?: boolean;
  kind: string;
  name: string;
  error: string;
}

export interface MetadataApplyMetrics {
  totalMs: number;
  dependencyAndRegistryMs: number;
  schemaSyncMs: number;
  executableRegistrationMs: number;
  artifactCount: number;
}

type OrderableScript = AnyMeta & { name: string; layer?: string; script?: string };

/**
 * Deterministic script execution order: base scripts sorted by (layer, name) with
 * each base immediately followed by its scriptExtensions sorted by (layer, name).
 * Extensions whose base script is not in the web set (file/TS-based base) are
 * appended last by (layer, name) — native base logic registers before web scripts
 * run, so base-before-extension still holds at runtime.
 */
export function orderScriptsForExecution<T extends OrderableScript>(scripts: T[]): T[] {
  const byLayerName = (a: T, b: T) => {
    const al = LAYER_ORDER.indexOf((a.layer as never) ?? 'SYS');
    const bl = LAYER_ORDER.indexOf((b.layer as never) ?? 'SYS');
    if (al !== bl) return al - bl;
    return a.name.localeCompare(b.name);
  };
  const bases = scripts.filter((s) => s.kind === 'script').sort(byLayerName);
  const extensions = scripts.filter((s) => s.kind === 'scriptExtension').sort(byLayerName);
  const ordered: T[] = [];
  const placed = new Set<T>();
  for (const base of bases) {
    ordered.push(base);
    for (const ext of extensions) {
      if (ext.script === base.name) { ordered.push(ext); placed.add(ext); }
    }
  }
  for (const ext of extensions) {
    if (!placed.has(ext)) ordered.push(ext);
  }
  return ordered;
}

const WEB_KIND_ORDER = [
  'app', 'enum', 'table', 'translation', 'dataEntity', 'view', 'chart', 'privilege', 'duty', 'role', 'script', 'function',
  'tableExtension', 'enumExtension', 'dataEntityExtension', 'form', 'formExtension',
  'menu', 'menuExtension', 'privilegeExtension', 'dutyExtension',
  'roleExtension', 'scriptExtension',
  'viewExtension', 'chartExtension', 'functionExtension',
];

/** Failures of these kinds cannot leave a table's index list incomplete. */
const INDEX_NEUTRAL_KINDS = new Set([...WEB_KIND_ORDER, 'report'].filter((kind) => !['app', 'table', 'tableExtension'].includes(kind)));

/** Tables whose managed indexes must be kept; 'all' when the affected tables cannot be known. */
type IndexProtection = ReadonlySet<string> | 'all';

function indexProtection(errors: WebArtifactError[], artifacts: AnyMeta[]): IndexProtection {
  const tables = new Set<string>();
  for (const error of errors) {
    if (error.applyAborted) return 'all';
    // Designer identifies stored rows by name. A rejected replacement can have
    // a different kind from the extension whose index is still needed.
    if (artifacts.some((a) => a.name === error.name && a.kind !== error.kind &&
      ['tableExtension', 'table', 'app'].includes(a.kind))) return 'all';
    if (INDEX_NEUTRAL_KINDS.has(error.kind)) continue;
    if ((error.kind !== 'table' && error.kind !== 'tableExtension') || !error.name) return 'all';
    const failed = artifacts.filter((a) => a.kind === error.kind && a.name === error.name) as (AnyMeta & { app?: string; model?: string; table?: unknown })[];
    if (failed.some((a) => !a.app || !a.model)) return 'all';
    if (error.kind === 'table') { tables.add(error.name); continue; }
    if (!failed.length) return 'all';
    for (const extension of failed) {
      if (typeof extension.table !== 'string' || !extension.table) return 'all';
      tables.add(extension.table);
    }
  }
  return tables;
}

/**
 * Boot-time container: holds data database, designer database, metadata registry,
 * and shared event/hook registries.
 */
export class Kernel {
  /** Apply a validated package without retaining a partial runtime on failure. */
  applyWebArtifactsAtomic(artifacts: AnyMeta[], persist: () => void): void {
    const registry = this._registry, web = this._webArtifacts;
    const executable = this.executableSignature, successful = this.successfulWebSignature;
    const protection = this.indexProtection;
    const restoreEvents = this.events.snapshot(), restoreHooks = this.hooks.snapshot();
    const actions = new Map(this.actions), modes = new Map(this.actionModes);
    try {
      this.designerDb.transaction(() => this.db.transaction(() => {
        const errors = this.previewWebArtifacts(artifacts);
        if (errors.length) throw Object.assign(new Error('Deployment validation failed'), { statusCode: 422, errors });
        const applied = this.applyWebArtifacts(artifacts);
        if (applied.length) throw Object.assign(new Error(`Deployment apply failed: ${applied.map((item) => `${item.name}: ${item.error}`).join('; ')}`), { statusCode: 422, errors: applied });
        persist();
      })())();
    } catch (error) {
      this._registry = registry; this._webArtifacts = web;
      this.executableSignature = executable; this.successfulWebSignature = successful;
      this.indexProtection = protection;
      restoreEvents(); restoreHooks(); this.actions.clear(); this.actionModes.clear();
      for (const [key, value] of actions) this.actions.set(key, value);
      for (const [key, value] of modes) this.actionModes.set(key, value);
      throw error;
    }
  }
  readonly db: Database;
  readonly designerDb: Database;
  private scriptApp?: string;
  private scriptGuard(): (() => void) | undefined { const owner = this.scriptApp; return owner ? () => this.licenses.assertApp(owner) : undefined; }
  readonly events = new EventBus(() => this.scriptGuard());
  readonly hooks = new HookRegistry(() => this.scriptGuard());
  readonly actions = new LicensedActions((name) => { const owner = this.scriptApp; return () => { this.licenses.assertApp(owner); this.assertArtifactWritable(name); }; });
  readonly licenses: LicenseManager;
  assertArtifactWritable(name: string): void {
    if (!this.registry.loadedApps().some(app => app.models?.some(model => model.license))) return;
    this.licenses.assertApp(this.appForArtifact(name));
    for (const kind of ['table', 'function', 'form', 'dataEntity']) {
      for (const artifact of this.registry.customizationLayers(kind, name)) this.licenses.assertApp(artifact.app);
    }
  }
  readonly actionModes = new Map<string, 'transactional' | 'async'>();
  readonly fieldEncryption: FieldEncryption;

  private _registry = new MetadataRegistry();
  private bootSteps: BootStep[] = [];
  private _webArtifacts: AnyMeta[] = [];
  private executableSignature = '';
  private successfulWebSignature = '';
  /** From the artifacts that failed in the apply which built the current registry. */
  private indexProtection: IndexProtection = new Set();
  lastApplyMetrics: MetadataApplyMetrics = {
    totalMs: 0, dependencyAndRegistryMs: 0, schemaSyncMs: 0, executableRegistrationMs: 0, artifactCount: 0,
  };
  /** TS-registered logic (system hooks etc.) — re-applied after every web-script rebuild. */
  private nativeLogic: ((kernel: Kernel) => void)[] = [];

  constructor(dbPath = ':memory:', designerDbPath?: string) {
    this.db = new DatabaseCtor(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('wal_autocheckpoint = 1000');

    const ddp = designerDbPath ?? (dbPath === ':memory:' ? ':memory:' : dbPath.replace(/\.sqlite$|\.db$/i, '.designer.sqlite'));
    this.fieldEncryption = new FieldEncryption(ddp);
    this.designerDb = new DatabaseCtor(ddp);
    this.designerDb.pragma('journal_mode = WAL');
    this.designerDb.pragma('foreign_keys = ON');
    this.designerDb.pragma('busy_timeout = 5000');
    this.designerDb.pragma('wal_autocheckpoint = 1000');
    this.licenses = new LicenseManager(this.designerDb, () => this.registry.loadedApps());
  }

  /** Flushes WAL state and closes both persistent stores before container shutdown. */
  close(): void {
    for (const db of [this.db, this.designerDb]) {
      if (!db.open) continue;
      try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* Close still releases the handle. */ }
      db.close();
    }
  }

  get registry(): MetadataRegistry { return this._registry; }
  get webArtifacts(): AnyMeta[] { return this._webArtifacts; }

  loadAppFromDir(appDir: string): void {
    if (this.bootSteps.some((s) => s.kind === 'dir' && s.dir === appDir)) return;
    this._registry.loadAppFromDir(appDir);
    this.bootSteps.push({ kind: 'dir', dir: appDir });
  }

  /** Force reload of any file-based apps recorded in bootSteps (idempotent). */
  reloadFileApps(): void {
    for (const step of this.bootSteps) {
      if (step.kind === 'dir') {
        try {
          this._registry.loadAppFromDir(step.dir);
        } catch {
          // will surface on next apply
        }
      }
    }
  }

  /** Discover apps/ folder relative to cwd and load any new ones. */
  discoverAndLoadApps(): void {
    try {
      const appsRoot = join(process.cwd(), 'apps');
      if (!existsSync(appsRoot)) return;
      for (const entry of readdirSync(appsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = join(appsRoot, entry.name);
        const manifest = join(dir, 'app.json');
        if (existsSync(manifest)) {
          try { this.loadAppFromDir(dir); } catch {}
        }
      }
    } catch {}
  }

  registerApp(manifest: AppManifest, artifacts: AnyMeta[]): void {
    this._registry.registerApp(manifest, artifacts);
    this.bootSteps.push({ kind: 'app', manifest, artifacts });
  }

  /** Register TS logic (hooks/events/actions) that survives web-artifact rebuilds. */
  registerNativeLogic(fn: (kernel: Kernel) => void): void {
    this.nativeLogic.push(fn);
    fn(this);
  }

  /** Sync data DB schema. */
  sync(options: SyncOptions = {}): SyncResult {
    let result!: SyncResult;
    const protection = this.indexProtection;
    const deferIndexDrops = !!options.deferIndexDrops || protection === 'all' || this.hasUnreadableArtifact();
    this.db.transaction(() => {
      result = syncSchema(this.db, this._registry, { ...options, deferIndexDrops, protectedTables: protection === 'all' ? undefined : protection });
      this.migrateEncryptedFields(undefined, this._registry.allTables());
    })();
    return result;
  }

  /**
   * Drop managed indexes that metadata no longer declares, after the web registry is
   * assembled. Tables touched by `errors` or by the last apply keep theirs. Failures
   * are logged, never thrown; returns false when some drop still has to be retried.
   */
  retryIndexCleanup(errors: WebArtifactError[] = []): boolean {
    const extra = indexProtection(errors, this._webArtifacts), applied = this.indexProtection;
    if (extra === 'all' || applied === 'all') return true;
    try {
      const result = dropStaleIndexes(this.db, this._registry, new Set([...applied, ...extra]), () => this.hasUnreadableArtifact());
      for (const issue of result.indexErrors) console.warn(`[Schema sync] ${issue.table}.${issue.name}: ${issue.error}`);
      return result.indexErrors.length === 0;
    } catch (err) {
      console.warn(`[Schema sync] Index cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** A stored artifact that cannot be parsed may declare indexes on any table. */
  private hasUnreadableArtifact(): boolean {
    if (!this.designerDb.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='FW_WebArtifact'").get()) return false;
    return Boolean(this.designerDb.prepare('SELECT 1 FROM "FW_WebArtifact" WHERE NOT coalesce(json_valid(json), 0) LIMIT 1').get());
  }

  /** Sync designer DB for FW_WebArtifact table. */
  syncDesigner(): SyncResult {
    return syncSchema(this.designerDb, this._registry, { onlyTable: 'FW_WebArtifact' });
  }

  /**
   * Drop business tables from the data DB — only tables that are no longer in
   * the registry (i.e. their metadata was deleted). Used when deleting an app
   * from the Designer so its data doesn't linger. System tables are refused.
   */
  dropTables(names: string[]): string[] {
    const dropped: string[] = [];
    for (const name of names) {
      if (name.startsWith('FW_')) continue; // never drop framework tables
      if (this._registry.hasTable(name)) continue; // still defined — keep
      this.db.exec(`DROP TABLE IF EXISTS "${name}"`);
      dropped.push(name);
    }
    return dropped;
  }

  appForArtifact(name: string): string | undefined {
    return this._registry.appForArtifact(name);
  }

  modulesForApp(appName: string): string[] {
    return this._registry.modulesForApp(appName);
  }

  /**
   * Replace the runtime web layer: rebuilds registry, syncs data DB (business tables
   * only - no FW_WebArtifact) and designer DB (FW_WebArtifact only).
   */
  applyWebArtifacts(artifacts: AnyMeta[], options: { boot?: boolean } = {}): WebArtifactError[] {
    for (const current of this.registry.loadedApps()) {
      const next = artifacts.find((a) => (a as { kind: string }).kind === 'app' && a.name === current.name) as unknown as AppManifest | undefined;
      if (!next) continue;
      for (const model of current.models ?? []) if (model.license) {
        const replacement = next.models?.find((m) => m.name === model.name);
        if (replacement?.layer !== 'ISV' || replacement.license?.vendor !== model.license.vendor) return [{ kind: 'app', name: current.name, error: `Cannot remove or change license requirement for '${model.name}'` }];
      }
    }
    const applyStartedAt = performance.now();
    const raw = artifacts as (AnyMeta & { app?: string })[];
    const sorted = [...raw].sort((a, b) => {
      const ak = WEB_KIND_ORDER.indexOf(a.kind);
      const bk = WEB_KIND_ORDER.indexOf(b.kind);
      if (ak !== bk) return ak - bk;
      // Within same kind, sort by layer (SYS first, CUS last — so higher layers override)
      const al = LAYER_ORDER.indexOf((a as any).layer ?? 'SYS');
      const bl = LAYER_ORDER.indexOf((b as any).layer ?? 'SYS');
      return al - bl;
    });
    const candidateSignature = createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
    if (candidateSignature === this.successfulWebSignature) {
      // A previous boot may have deferred cleanup even though the metadata matched.
      if (!options.boot) this.retryIndexCleanup();
      const finishedAt = performance.now();
      this.lastApplyMetrics = {
        totalMs: finishedAt - applyStartedAt,
        dependencyAndRegistryMs: 0,
        schemaSyncMs: 0,
        executableRegistrationMs: 0,
        artifactCount: artifacts.length,
      };
      return [];
    }

    const appManifests: AppManifest[] = [];
    let regular: (AnyMeta & { app?: string })[] = [];
    const appArtifacts = new Map<string, AnyMeta[]>();
    const appLabels = new Map<string, string>();
    const appManifestByName = new Map<string, AppManifest>();
    const errors: WebArtifactError[] = [];

    // file-app names from boot steps
    const fileAppNames = new Set<string>();
    for (const step of this.bootSteps) {
      if (step.kind === 'app') fileAppNames.add(step.manifest.name);
    }
    {
      const tmp = new MetadataRegistry();
      for (const step of this.bootSteps) {
        if (step.kind === 'dir') { try { tmp.loadAppFromDir(step.dir); } catch { /* skip */ } }
      }
      for (const app of tmp.loadedApps()) fileAppNames.add(app.name);
    }

    for (const art of sorted) {
      if ((art as any).kind === 'app') {
        const m = art as any as AppManifest;
        if (!(m as any).name) continue;
        appManifests.push(m as any);
        appManifestByName.set((m as any).name, m as any);
        if ((m as any).label) appLabels.set((m as any).name, (m as any).label);
      } else {
        if (!art.app) {
          errors.push({ kind: art.kind, name: art.name, error: `${art.kind} '${art.name}': app is required` });
          continue;
        }
        regular.push(art);
      }
    }

    for (const art of regular) {
      const target = art.app!;
      const group = appArtifacts.get(target) ?? [];
      group.push(art);
      appArtifacts.set(target, group);
    }
    for (const m of appManifests) {
      if (!appArtifacts.has(m.name)) appArtifacts.set(m.name, []);
    }

    // Resolve the App graph once. Invalid Apps are isolated so one missing
    // dependency or cycle does not prevent unrelated valid Apps from loading.
    const invalidApps = new Set<string>();
    const availableApps = new Set([...fileAppNames, ...appManifestByName.keys()]);
    for (const [name, manifest] of appManifestByName) {
      const missing = (manifest.dependsOn ?? []).filter((dependency) => !availableApps.has(dependency));
      if (missing.length) {
        invalidApps.add(name);
        errors.push({ kind: 'app', name, error: `App '${name}' has missing dependencies: ${missing.join(', ')}` });
      }
    }
    const visitedApps = new Set<string>();
    const activePath: string[] = [];
    const findCycles = (name: string): void => {
      const cycleAt = activePath.indexOf(name);
      if (cycleAt >= 0) {
        const cycle = [...activePath.slice(cycleAt), name];
        for (const member of cycle.slice(0, -1)) {
          if (!invalidApps.has(member)) errors.push({ kind: 'app', name: member, error: `App dependency cycle: ${cycle.join(' -> ')}` });
          invalidApps.add(member);
        }
        return;
      }
      if (visitedApps.has(name) || invalidApps.has(name)) return;
      activePath.push(name);
      for (const dependency of appManifestByName.get(name)?.dependsOn ?? []) if (appManifestByName.has(dependency)) findCycles(dependency);
      activePath.pop();
      visitedApps.add(name);
    };
    for (const name of appManifestByName.keys()) findCycles(name);
    let propagated = true;
    while (propagated) {
      propagated = false;
      for (const [name, manifest] of appManifestByName) {
        if (!invalidApps.has(name) && (manifest.dependsOn ?? []).some((dependency) => invalidApps.has(dependency))) {
          invalidApps.add(name); propagated = true;
          errors.push({ kind: 'app', name, error: `App '${name}' depends on an invalid App` });
        }
      }
    }
    for (const name of invalidApps) { appArtifacts.delete(name); appManifestByName.delete(name); }
    regular = regular.filter((artifact) => !invalidApps.has(artifact.app!));

    const build = (acceptedAppArtifacts: Map<string, AnyMeta[]>): MetadataRegistry => {
      const fresh = new MetadataRegistry();
      for (const step of this.bootSteps) {
        if (step.kind === 'dir') fresh.loadAppFromDir(step.dir);
        else fresh.registerApp(step.manifest, step.artifacts);
      }
      const unorderedNames = [...new Set([...appArtifacts.keys()])];
      const names: string[] = [];
      const visiting = new Set<string>();
      const visit = (name: string, path: string[] = []) => {
        if (names.includes(name)) return;
        if (visiting.has(name)) throw new Error(`App dependency cycle: ${[...path, name].join(' -> ')}`);
        visiting.add(name);
        for (const dependency of appManifestByName.get(name)?.dependsOn ?? []) if (unorderedNames.includes(dependency)) visit(dependency, [...path, name]);
        visiting.delete(name); names.push(name);
      };
      for (const name of unorderedNames.sort((a, b) => {
        if (a === 'system') return -1;
        if (b === 'system') return 1;
        const aLayer = LAYER_ORDER.indexOf(appManifestByName.get(a)?.models?.[0]?.layer ?? 'SYS');
        const bLayer = LAYER_ORDER.indexOf(appManifestByName.get(b)?.models?.[0]?.layer ?? 'SYS');
        return aLayer - bLayer || a.localeCompare(b);
      })) visit(name);
      for (const appName of names) {
        const artifacts = (acceptedAppArtifacts.get(appName) ?? []).map((a) => ({ ...a } as AnyMeta));
        // an app with a declared manifest must register even while empty —
        // otherwise a freshly created app never reaches loadedApps()/the Designer
        const hasManifest = appManifestByName.has(appName);
        if (artifacts.length === 0 && (!hasManifest || fileAppNames.has(appName))) continue;
        if (fileAppNames.has(appName)) {
          fresh.registerWebArtifacts(appName, artifacts);
        } else {
          fresh.registerApp(appManifestByName.get(appName) ?? { name: appName, label: appLabels.get(appName) ?? appName }, artifacts);
        }
      }
      return fresh;
    };

    let accepted = new Map<string, AnyMeta[]>();
    const scriptsFor = (source: Map<string, AnyMeta[]>): (AnyMeta & { app?: string; code?: string; name: string })[] =>
      [...source.values()]
        .flat()
        .filter((a) => (a as any).kind === 'script' || (a as any).kind === 'scriptExtension') as any;
    let final: MetadataRegistry;
    // Fast path: artifacts are already deterministically ordered by kind/layer and
    // registry validation resolves cross references against the complete app set.
    // This avoids rebuilding the entire registry once per artifact (O(n²)).
    try {
      final = build(appArtifacts);
      accepted = appArtifacts;
    } catch {
      // Compatibility/error-isolation path: preserve valid artifacts and return
      // per-artifact diagnostics when a candidate set contains invalid metadata.
      let remaining = [...regular];
      while (remaining.length > 0) {
      const next: (AnyMeta & { app?: string })[] = [];
      for (const art of remaining) {
        const target = art.app!;
        const cur = [...(accepted.get(target) ?? []), art];
        const candidate = new Map(accepted);
        candidate.set(target, cur);
        try {
          build(candidate);
          accepted.set(target, cur);
        } catch (err) {
          next.push(art);
        }
      }
      if (next.length === remaining.length) {
        // No progress — report remaining as errors
        for (const art of next) {
          const target = art.app!;
          const cur = [...(accepted.get(target) ?? []), art];
          const candidate = new Map(accepted);
          candidate.set(target, cur);
          try {
            build(candidate);
          } catch (err) {
            errors.push({ kind: art.kind, name: art.name, error: err instanceof Error ? err.message : String(err) });
          }
        }
        break;
      }
        remaining = next;
      }
      final = build(accepted);
    }
    const registryFinishedAt = performance.now();
    // Include the previous definitions: a rejected edit may have retargeted a still-stored extension.
    const protection = indexProtection(errors, [...sorted, ...this._webArtifacts]);
    const deferIndexDrops = !!options.boot || protection === 'all' || this.hasUnreadableArtifact();
    // Sync data DB for all tables EXCEPT FW_WebArtifact
    let syncTableName = '';
    let phase: 'table' | 'encrypted-field-migration' = 'table';
    try {
      const previousTables = this._registry.allTables();
      this.db.transaction(() => {
        const previous = new Map(previousTables.map((table) => [table.name, JSON.stringify(table)]));
        for (const table of final.allTables()) {
          if (table.name === 'FW_WebArtifact') continue;
          if (previous.get(table.name) === JSON.stringify(table)) continue;
          syncTableName = table.name;
          const syncResult = syncSchema(this.db, final, { onlyTable: table.name, deferIndexDrops, protectedTables: protection === 'all' ? undefined : protection });
          for (const indexError of syncResult.indexErrors) {
            const detail = { kind: 'table', name: indexError.table, error: `index ${indexError.name}: ${indexError.error}` };
            if (options.boot) errors.push(detail);
            else throw Object.assign(new Error(detail.error), { webArtifactError: detail });
          }
        }
        phase = 'encrypted-field-migration';
        this.migrateEncryptedFields(previousTables, final.allTables());
      })();
    } catch (err) {
      // After a boot abort the base registry lacks every persisted web extension.
      if (options.boot) this.indexProtection = 'all';
      const webArtifactError = (err as { webArtifactError?: WebArtifactError })?.webArtifactError;
      if (webArtifactError) return [{ ...webArtifactError, applyAborted: true }];
      errors.push({ applyAborted: true, kind: 'table', name: phase === 'table' ? syncTableName : 'encrypted-field-migration', error: err instanceof Error ? err.message : String(err) });
      return errors;
    }
    // Sync designer DB for FW_WebArtifact only
    this.syncDesigner();
    const schemaFinishedAt = performance.now();
    this._registry = final;
    this._webArtifacts = regular.map((a) => ({ ...a } as AnyMeta));
    this.indexProtection = protection;
    // Unchanged tables are not resynced above, so earlier deferred drops are retried here.
    // At boot the server does this itself, once it has every load error.
    const indexesSettled = options.boot || this.retryIndexCleanup();

    const executableArtifacts = [...accepted.values()].flat().filter((artifact) =>
      artifact.kind === 'script' || artifact.kind === 'scriptExtension' || artifact.kind === 'function' || artifact.kind === 'functionExtension');
    const nextExecutableSignature = JSON.stringify(executableArtifacts);
    if (nextExecutableSignature !== this.executableSignature) {
      // Execute web scripts — clear and rebuild event/hook/action registrations
      this.events.clear();
      this.hooks.clear();
      this.actions.clear();
      this.actionModes.clear();
      // native (TypeScript) logic must survive web-script rebuilds — e.g. the
      // FW_User password-hashing hook; without this any Designer save wipes it
      for (const fn of this.nativeLogic) fn(this);
      // layer lives on the app manifest's model, not on the raw artifact — resolve it
      // before ordering so execution follows SYS→ISV→LOC→DEV→CUS deterministically
      const manifests = final.loadedApps();
      const withLayer = (scriptsFor(accepted) as OrderableScript[]).map((s) => {
        if (s.layer) return s;
        const manifest = manifests.find((m) => m.name === (s as { app?: string }).app);
        const model = manifest?.models?.find((m) => m.name === (s as { model?: string }).model);
        return { ...s, layer: model?.layer ?? manifest?.models?.[0]?.layer ?? 'SYS' };
      });
      this.executeWebScripts(orderScriptsForExecution(withLayer), errors);
      // function artifacts register last, so a function overrides a
      // script-registered action of the same name
      this.registerFunctionArtifacts(errors);
      this.executableSignature = nextExecutableSignature;
    }

    const finishedAt = performance.now();
    this.lastApplyMetrics = {
      totalMs: finishedAt - applyStartedAt,
      dependencyAndRegistryMs: registryFinishedAt - applyStartedAt,
      schemaSyncMs: schemaFinishedAt - registryFinishedAt,
      executableRegistrationMs: finishedAt - schemaFinishedAt,
      artifactCount: artifacts.length,
    };
    // A partial apply leaves a registry that matches no successful set: forget the old signature.
    this.successfulWebSignature = errors.length === 0 && indexesSettled ? candidateSignature : '';

    return errors;
  }

  /** Validate a complete web-artifact candidate set without touching the live registry or either database. */
  previewWebArtifacts(artifacts: AnyMeta[]): WebArtifactError[] {
    const preview = new Kernel(':memory:', ':memory:');
    for (const step of this.bootSteps) {
      if (step.kind === 'dir') preview.loadAppFromDir(step.dir);
      else preview.registerApp(step.manifest, step.artifacts);
    }
    // Never execute user-provided scripts during a preview. Metadata registration does not
    // depend on script bodies, so blanking them preserves structural validation safely.
    const safe = artifacts.map((artifact) =>
      artifact.kind === 'script' || artifact.kind === 'scriptExtension' || artifact.kind === 'function' || artifact.kind === 'functionExtension'
        ? ({ ...artifact, code: '' } as AnyMeta)
        : artifact,
    );
    try {
      return preview.applyWebArtifacts(safe);
    } finally {
      preview.db.close();
      preview.designerDb.close();
    }
  }

  /**
   * Run accepted `script` artifacts via new Function(). This is NOT a sandbox: the code
   * runs with the server process's full privileges (as do `function` artifacts below).
   * The server therefore lets only FW_SystemAdminRole add, change or delete them.
   */
  private executeWebScripts(
    scripts: (AnyMeta & { name: string; code?: string })[],
    errors: WebArtifactError[],
  ): void {
    for (const a of scripts) {
      if (!a.code) continue;
      try {
        const fn = new Function('kernel', 'ValidationError', 'DataEventCancelled', a.code);
        this.scriptApp = a.app;
        fn(this, ValidationError, DataEventCancelled);
      } catch (err) {
        errors.push({
          kind: 'script',
          name: a.name ?? 'unnamed',
          error: `Script '${a.name}': ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally { this.scriptApp = undefined; }
    }
  }

  /** Compile `function` artifacts into kernel actions, ordered by (layer, name). */
  private registerFunctionArtifacts(errors: WebArtifactError[]): void {
    const functions = [...this._registry.allFunctions()].sort((a, b) => {
      const al = LAYER_ORDER.indexOf(a.layer ?? 'SYS');
      const bl = LAYER_ORDER.indexOf(b.layer ?? 'SYS');
      if (al !== bl) return al - bl;
      return a.name.localeCompare(b.name);
    });
    for (const f of functions) {
      if (!f.code) continue;
      try {
        const mode = f.executionMode ?? 'transactional';
        const FunctionCtor = mode === 'async'
          ? Object.getPrototypeOf(async function () {}).constructor as FunctionConstructor
          : Function;
        const fn = new FunctionCtor('ctx', 'args', 'kernel', 'services', f.code);
        let handler: ActionHandler = (ctx, args, services) => fn(ctx, args, this, services);
        const extensions = this._registry.customizationLayers('function', f.name)
          .filter((artifact: any) => artifact.kind === 'functionExtension') as Array<AnyMeta & { code?: string; name: string }>;
        for (const extension of extensions) {
          if (!extension.code) continue;
          const extensionFn = new FunctionCtor('ctx', 'args', 'next', 'kernel', 'services', extension.code);
          const nextHandler = handler;
          if (mode === 'async') {
            handler = async (ctx, args, services) => {
              let calls = 0;
              const next = async (nextArgs: { [key: string]: unknown } = args) => {
                if (++calls > 1) throw new ValidationError(`Function extension '${extension.name}' called next() more than once`);
                return await nextHandler(ctx, nextArgs, services);
              };
              const result = await extensionFn(ctx, args, next, this, services);
              if (calls !== 1) throw new ValidationError(`Function extension '${extension.name}' must call next() exactly once`);
              return result;
            };
          } else {
            handler = (ctx, args, services) => {
              let calls = 0;
              const next = (nextArgs: { [key: string]: unknown } = args) => {
                if (++calls > 1) throw new ValidationError(`Function extension '${extension.name}' called next() more than once`);
                return nextHandler(ctx, nextArgs, services);
              };
              const result = extensionFn(ctx, args, next, this, services);
              if (calls !== 1) throw new ValidationError(`Function extension '${extension.name}' must call next() exactly once`);
              return result;
            };
          }
        }
        this.actions.set(f.name, handler);
        this.actionModes.set(f.name, mode);
      } catch (err) {
        errors.push({
          kind: 'function',
          name: f.name ?? 'unnamed',
          error: `Function '${f.name}': ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  /** DataContext connected to the data database. */
  context(session: SessionInfo = { user: 'system' }, policy: SecurityPolicy = allowAll): DataContext {
    return new DataContext(this.db, this.registry, session, this.events, this.hooks, policy, this.fieldEncryption, (table) => this.assertArtifactWritable(table));
  }

  /** DataContext connected to the designer database. */
  designerContext(): DataContext {
    return new DataContext(this.designerDb, this.registry, { user: 'system' }, this.events, this.hooks, allowAll, this.fieldEncryption);
  }

  private migrateEncryptedFields(previousTables: TableMeta[] | undefined, nextTables: TableMeta[]): void {
    const previous = new Map((previousTables ?? []).map((table) => [table.name, table]));
    for (const table of nextTables) {
      if (table.name === 'FW_WebArtifact') continue;
      const prior = previous.get(table.name);
      for (const field of table.fields) {
        const wasEncrypted = Boolean(prior?.fields.find((candidate) => candidate.name === field.name)?.encrypted);
        if (prior && Boolean(field.encrypted) === wasEncrypted) continue;
        if (!prior && !field.encrypted) continue;
        const rows = this.db.prepare(`SELECT id, "${field.name}" AS value FROM "${table.name}" WHERE "${field.name}" IS NOT NULL`).all() as Array<{ id: number; value: unknown }>;
        const update = this.db.prepare(`UPDATE "${table.name}" SET "${field.name}" = ? WHERE id = ?`);
        for (const row of rows) {
          if (typeof row.value !== 'string') continue;
          if (field.encrypted && !this.fieldEncryption.isEncrypted(row.value)) update.run(this.fieldEncryption.encrypt(row.value), row.id);
          if (!field.encrypted && wasEncrypted && this.fieldEncryption.isEncrypted(row.value)) update.run(this.fieldEncryption.decrypt(row.value), row.id);
        }
      }
    }
  }
}
