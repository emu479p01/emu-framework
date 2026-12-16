import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  CORE_VERSION,
  metadataArtifactSchema,
  metadataChangeSetSchema,
  metadataRevision,
  previewMetadataChangeSet,
  translationDiagnostics,
  validateMetadataArtifact,
  validateReportLayout,
  type AnyMeta,
  type ChangeSetPreview,
  type Kernel,
  type MetadataArtifact,
  type MetadataChangeSet,
  type WebArtifactError,
} from '@emu/core';
import { readdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createMetadataPackage, mergeAppManifest, parseMetadataPackage, modelPackageOperations } from './metadataPackage.js';
import { missingReportFonts } from './fontManager.js';
import { assertExecutableChangesAllowed } from './executableGuard.js';

const MAX_METADATA_PACKAGE_BYTES = 20 * 1024 * 1024;
const METADATA_PACKAGE_TOO_LARGE = 'Package is too large (maximum 20 MB)';
export let lastArtifactReadMetrics = { sqliteQueryMs: 0, jsonParseMs: 0, serializationMs: 0, rows: 0 };
export let lastMetadataValidationMs = 0;

function artifactColumns(artifact: MetadataArtifact) {
  return {
    kind: artifact.kind,
    app: artifact.kind === 'app' ? artifact.name : artifact.app ?? null,
    model: artifact.kind === 'app' ? null : artifact.model ?? null,
    layer: artifact.kind === 'app' ? null : artifact.layer ?? null,
    revision: metadataRevision([artifact]),
    json: JSON.stringify(artifact),
  };
}

/**
 * Web Designer API — CRUD over runtime metadata artifacts stored in
 * FW_WebArtifact. Every change revalidates and rebuilds the registry via
 * kernel.applyWebArtifacts, so it takes effect immediately (no restart).
 */

const DESIGNER_KINDS = new Set([
  'app',
  'table',
  'enum',
  'form',
  'menu',
  'script',
  'tableExtension',
  'enumExtension',
  'formExtension',
  'menuExtension',
  'privilege',
  'privilegeExtension',
  'duty',
  'dutyExtension',
  'role',
  'roleExtension',
  'scriptExtension',
  'function',
  'report',
  'view',
  'chart',
  'viewExtension',
  'chartExtension',
  'functionExtension',
  'translation',
  'dataEntity',
  'dataEntityExtension',
]);

function loadStored(kernel: Kernel, skipped?: WebArtifactError[]): MetadataArtifact[] {
  const artifacts: MetadataArtifact[] = [];
  for (const row of kernel.designerContext().select('FW_WebArtifact').toArray()) {
    try {
      artifacts.push(JSON.parse(row.f.json as string) as MetadataArtifact);
    } catch {
      skipped?.push({ kind: 'artifact', name: String(row.f.name), error: 'Invalid JSON' });
      console.warn(`FW_WebArtifact '${row.f.name}': invalid JSON — skipped`);
    }
  }
  return artifacts;
}
export const loadStoredArtifacts = loadStored;

function backfillArtifactColumns(kernel: Kernel): void {
  const rows = kernel.designerDb.prepare('SELECT name, app, model, layer, revision, json FROM "FW_WebArtifact"').all() as Array<{
    name: string; app?: string | null; model?: string | null; layer?: string | null; revision?: string | null; json: string;
  }>;
  const update = kernel.designerDb.prepare('UPDATE "FW_WebArtifact" SET kind=?, app=?, model=?, layer=?, revision=? WHERE name=?');
  const migrate = kernel.designerDb.transaction(() => {
    for (const row of rows) {
      try {
        const artifact = JSON.parse(row.json) as MetadataArtifact;
        const columns = artifactColumns(artifact);
        if (row.app !== columns.app || row.model !== columns.model || row.layer !== columns.layer || row.revision !== columns.revision) {
          update.run(columns.kind, columns.app, columns.model, columns.layer, columns.revision, row.name);
        }
      } catch {
        // Invalid legacy JSON is reported by loadStored and left untouched.
      }
    }
  });
  migrate();
}

export function persistStoredArtifacts(kernel: Kernel, candidate: MetadataArtifact[], actor = 'changeset'): void {
  const transaction = kernel.designerDb.transaction(() => {
    const names = new Set(candidate.map((artifact) => artifact.name));
    const rows = kernel.designerDb.prepare('SELECT name, revision FROM "FW_WebArtifact"').all() as { name: string; revision?: string }[];
    const remove = kernel.designerDb.prepare('DELETE FROM "FW_WebArtifact" WHERE name = ?');
    for (const row of rows) if (!names.has(row.name)) remove.run(row.name);
    const upsert = kernel.designerDb.prepare(`
      INSERT INTO "FW_WebArtifact" (kind, name, app, model, layer, revision, json, createdAt, createdBy, modifiedAt, modifiedBy)
      VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, CURRENT_TIMESTAMP, ?)
      ON CONFLICT(name) DO UPDATE SET kind=excluded.kind, app=excluded.app, model=excluded.model,
        layer=excluded.layer, revision=excluded.revision, json=excluded.json,
        modifiedAt=CURRENT_TIMESTAMP, modifiedBy=excluded.modifiedBy
    `);
    const revisions = new Map(rows.map((row) => [row.name, row.revision]));
    for (const artifact of candidate) {
      const columns = artifactColumns(artifact);
      if (revisions.get(artifact.name) === columns.revision) continue;
      upsert.run(columns.kind, artifact.name, columns.app, columns.model, columns.layer, columns.revision, columns.json, actor, actor);
    }
  });
  transaction();
}

/** Load stored web artifacts and merge them into the registry (boot). */
export function bootWebArtifacts(kernel: Kernel): WebArtifactError[] {
  backfillArtifactColumns(kernel);
  const errors: WebArtifactError[] = [];
  const stored = loadStored(kernel, errors);
  errors.push(...kernel.applyWebArtifacts(stored as unknown as AnyMeta[], { boot: true }));
  if (errors.length) console.warn('[Schema sync] Deferring index removal until all artifacts load successfully.');
  for (const e of errors) {
    console.warn(`Web artifact ${e.kind} '${e.name}' skipped: ${e.error}`);
  }
  return errors;
}

export function registerDesignerRoutes(
  app: FastifyInstance,
  kernel: Kernel,
  requireDesigner: (req: FastifyRequest) => string,
  designerScope: (req: FastifyRequest) => 'all' | Set<string>,
): void {
  let lastErrors: WebArtifactError[] = [];
  const serializationStarts = new WeakMap<FastifyRequest, number>();
  app.addHook('onSend', (req, reply, payload, done) => {
    const startedAt = serializationStarts.get(req);
    if (startedAt !== undefined) {
      lastArtifactReadMetrics.serializationMs = performance.now() - startedAt;
      const current = String(reply.getHeader('Server-Timing') ?? '');
      reply.header('Server-Timing', `${current}, serialization;dur=${lastArtifactReadMetrics.serializationMs.toFixed(2)}`);
    }
    done(null, payload);
  });
  const previews = new Map<string, { actor: string; expiresAt: number; changeSet: MetadataChangeSet; preview: ChangeSetPreview }>();
  kernel.designerDb.exec(`
    CREATE TABLE IF NOT EXISTS "FW_ChangeSetAudit" (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      createdAt TEXT NOT NULL,
      actor TEXT NOT NULL,
      source TEXT NOT NULL,
      baseRevision TEXT NOT NULL,
      nextRevision TEXT NOT NULL,
      description TEXT,
      changeSetJson TEXT NOT NULL,
      resultJson TEXT NOT NULL
    )
  `);

  const saveCandidate = (candidate: MetadataArtifact[]): void => persistStoredArtifacts(kernel, candidate);

  const assertExplicitPlacement = (artifact: MetadataArtifact): void => {
    if (artifact.kind === 'app') return;
    const placed = artifact as MetadataArtifact & { app?: string; model?: string };
    if (!placed.app || !placed.model) {
      throw Object.assign(
        new Error(`Artifact '${artifact.name}' requires explicit app and model`),
        { statusCode: 422 },
      );
    }
  };

  const assertArtifactTransition = (req: FastifyRequest, artifact: MetadataArtifact): void => {
    const stored = loadStored(kernel).find((candidate) => candidate.name === artifact.name);
    if (stored) {
      assertScope(req, { kind: stored.kind, name: stored.name, app: 'app' in stored ? stored.app : undefined });
      if (stored.kind !== artifact.kind) {
        throw Object.assign(new Error(`Artifact '${artifact.name}' cannot change kind`), { statusCode: 422 });
      }
    }
    if (artifact.kind === 'app') {
      const previous = kernel.registry.loadedApps().find(a => a.name === artifact.name);
      for (const model of previous?.models ?? []) if (model.license) {
        const next = artifact.models?.find(m => m.name === model.name);
        if (next?.layer !== 'ISV' || next.license?.vendor !== model.license.vendor) throw Object.assign(new Error(`Cannot remove or change license requirement for '${model.name}'`), { statusCode: 422 });
      }
      return;
    }
    const currentApp = stored && 'app' in stored ? stored.app : kernel.registry.appForArtifact(artifact.name);
    if (currentApp && currentApp !== artifact.app) {
      throw Object.assign(new Error(`Artifact '${artifact.name}' cannot move from app '${currentApp}' to '${artifact.app}'`), { statusCode: 422 });
    }
  };

  const assertChangeSetScope = (req: FastifyRequest, changeSet: MetadataChangeSet): void => {
    for (const operation of changeSet.operations) {
      if (operation.op === 'upsert') {
        assertExplicitPlacement(operation.artifact);
        assertArtifactTransition(req, operation.artifact);
      }
      const stored = loadStored(kernel).find((artifact) => artifact.name === operation.name);
      const artifact = operation.op === 'upsert' ? operation.artifact : stored;
      assertScope(req, { kind: operation.kind, name: operation.name, app: artifact && 'app' in artifact ? artifact.app : undefined });
    }
  };

  /** true when the artifact belongs to an app this user may customize */
  const inScope = (scope: 'all' | Set<string>, artifact: { kind?: string; name?: string; app?: string }): boolean => {
    if (scope === 'all') return true;
    if (artifact.kind === 'app') return scope.has(artifact.name ?? '');
    return scope.has(artifact.app ?? '');
  };

  const assertScope = (req: FastifyRequest, artifact: { kind?: string; name?: string; app?: string }): void => {
    const appName = artifact.kind === 'app' ? artifact.name : artifact.app;
    if (appName === 'system' || artifact.name?.startsWith('FW_')) {
      throw Object.assign(new Error('Framework metadata is read-only'), { statusCode: 403 });
    }
    if (!inScope(designerScope(req), artifact)) {
      throw Object.assign(
        new Error(`No customize permission for app '${artifact.kind === 'app' ? artifact.name : (artifact.app ?? 'unknown')}'`),
        { statusCode: 403 },
      );
    }
  };

  /** Must run before any write: applying a candidate set already executes its scripts. */
  const assertExecutable = (req: FastifyRequest, before: MetadataArtifact[], after: MetadataArtifact[]): void =>
    assertExecutableChangesAllowed(designerScope(req), before, after);

  const catalogFor = (req: FastifyRequest) => {
    requireDesigner(req);
    const scope = designerScope(req);
    const readableCatalogItem = (artifact: { name: string; app?: string }): boolean => {
      const artifactApp = artifact.app ?? kernel.registry.appForArtifact(artifact.name);
      if (inScope(scope, { name: artifact.name, app: artifactApp })) return true;
      return scope !== 'all' && Boolean(artifactApp) && [...scope].some((sourceApp) => kernel.registry.appDependsOn(sourceApp, artifactApp!));
    };
    const safeTable = (item: ReturnType<typeof kernel.registry.allTables>[number]) => {
      const secretFields = new Set(['passwordHash', 'password', 'tokenHash', 'token']);
      return {
        ...item,
        ...(item.titleField && secretFields.has(item.titleField) ? { titleField: undefined } : {}),
        fields: item.fields.filter((field) => !secretFields.has(field.name)),
        indexes: item.indexes?.filter((index) => index.fields.every((field) => !secretFields.has(field))),
      };
    };
    const safeArtifact = (artifact: AnyMeta): AnyMeta => artifact.kind === 'table'
      ? safeTable(artifact) as AnyMeta
      : artifact;
    return {
      safeArtifact,
      catalog: {
        tables: kernel.registry.allTables().filter(readableCatalogItem).map(safeTable),
        enums: kernel.registry.allEnums().filter(readableCatalogItem),
        forms: kernel.registry.allForms().filter(readableCatalogItem),
        menus: kernel.registry.allMenus().filter(readableCatalogItem),
        privileges: kernel.registry.allPrivileges().filter(readableCatalogItem),
        duties: kernel.registry.allDuties().filter(readableCatalogItem),
        roles: kernel.registry.allRoles().filter(readableCatalogItem),
        scripts: kernel.registry.allScripts().filter(readableCatalogItem),
        functions: kernel.registry.allFunctions().filter(readableCatalogItem),
        reports: kernel.registry.allReports().filter(readableCatalogItem),
        views: kernel.registry.allViews().filter(readableCatalogItem),
        charts: kernel.registry.allCharts().filter(readableCatalogItem),
        dataEntities: kernel.registry.allDataEntities().filter(readableCatalogItem),
        translations: kernel.registry.allTranslations().filter(readableCatalogItem),
      },
    };
  };

  app.get<{ Querystring: { app?: string; model?: string; kind?: string; cursor?: string; limit?: string; revision?: string; includeCatalog?: string } }>(
    '/api/designer/artifacts',
    (req, reply) => {
    requireDesigner(req);
    const scope = designerScope(req);
    const { safeArtifact, catalog } = catalogFor(req);
    const sqliteStartedAt = performance.now();
    const storedRecords = kernel
      .designerContext()
      .select('FW_WebArtifact')
      .toArray();
    const sqliteFinishedAt = performance.now();
    const storedRows = storedRecords
      .map((r) => ({
        kind: r.f.kind as string,
        name: r.f.name as string,
        artifact: safeArtifact(JSON.parse(r.f.json as string) as AnyMeta),
        error: lastErrors.find((e) => e.name === r.f.name)?.error,
      }))
      .filter((r) => inScope(scope, { kind: r.kind, name: r.name, ...(r.artifact as { app?: string }) }))
      .filter((r) => !req.query.app || (r.artifact as { app?: string }).app === req.query.app)
      .filter((r) => !req.query.model || (r.artifact as { model?: string }).model === req.query.model)
      .filter((r) => !req.query.kind || r.kind === req.query.kind);
    const parseFinishedAt = performance.now();
    lastArtifactReadMetrics = {
      sqliteQueryMs: sqliteFinishedAt - sqliteStartedAt,
      jsonParseMs: parseFinishedAt - sqliteFinishedAt,
      serializationMs: 0,
      rows: storedRecords.length,
    };
    reply.header('Server-Timing', [
      `sqlite;dur=${lastArtifactReadMetrics.sqliteQueryMs.toFixed(2)}`,
      `json-parse;dur=${lastArtifactReadMetrics.jsonParseMs.toFixed(2)}`,
      `registry;dur=${kernel.lastApplyMetrics.dependencyAndRegistryMs.toFixed(2)}`,
      `schema-sync;dur=${kernel.lastApplyMetrics.schemaSyncMs.toFixed(2)}`,
    ].join(', '));
    const storedNames = new Set(storedRows.map((row) => row.name));
    const systemRows = scope === 'all'
      ? [
          ...kernel.registry.allTables(), ...kernel.registry.allEnums(), ...kernel.registry.allForms(),
          ...kernel.registry.allMenus(), ...kernel.registry.allPrivileges(), ...kernel.registry.allDuties(),
          ...kernel.registry.allRoles(), ...kernel.registry.allScripts(), ...kernel.registry.allFunctions(),
          ...kernel.registry.allReports(), ...kernel.registry.allViews(), ...kernel.registry.allCharts(),
        ]
          .filter((artifact) => kernel.registry.appForArtifact(artifact.name) === 'system' && !storedNames.has(artifact.name))
          .map((artifact) => ({ kind: artifact.kind, name: artifact.name, artifact: safeArtifact(artifact) }))
      : [];
    const rows = [...storedRows, ...systemRows].sort((a, b) => a.name.localeCompare(b.name));
    const revision = metadataRevision(rows.map((row) => row.artifact as MetadataArtifact));
    const etag = `"${revision}"`;
    if (req.headers['if-none-match'] === etag || req.query.revision === revision) return reply.status(304).send();
    reply.header('ETag', etag);
    const cursor = Math.max(0, Number.parseInt(req.query.cursor ?? '0', 10) || 0);
    const limit = Math.min(5000, Math.max(1, Number.parseInt(req.query.limit ?? '5000', 10) || 5000));
    const page = rows.slice(cursor, cursor + limit);
    serializationStarts.set(req, performance.now());
    return reply.send({
      artifacts: page,
      apps: kernel.registry.loadedApps().filter((a) => scope === 'all' || scope.has(a.name)),
      revision,
      nextCursor: cursor + limit < rows.length ? String(cursor + limit) : undefined,
      total: rows.length,
      ...(req.query.includeCatalog === 'false' ? {} : { catalog }),
    });
  });

  app.get<{ Querystring: { app?: string; kind?: string; revision?: string } }>('/api/designer/catalog', (req, reply) => {
    const fullCatalog = catalogFor(req).catalog;
    const filter = (items: AnyMeta[]) => items.filter((item) =>
      (!req.query.app || kernel.registry.appForArtifact(item.name) === req.query.app)
      && (!req.query.kind || item.kind === req.query.kind));
    const catalog = Object.fromEntries(Object.entries(fullCatalog).map(([key, items]) => [key, filter(items as AnyMeta[])]));
    const artifacts = Object.values(catalog).flat() as MetadataArtifact[];
    const revision = metadataRevision(artifacts);
    const etag = `"${revision}"`;
    if (req.headers['if-none-match'] === etag || req.query.revision === revision) return reply.status(304).send();
    reply.header('ETag', etag);
    return reply.send({ catalog, revision });
  });

  app.get<{ Params: { kind: string; name: string }; Querystring: { app?: string; model?: string } }>(
    '/api/designer/customization/:kind/:name',
    (req, reply) => {
      requireDesigner(req);
      const { kind, name } = req.params;
      const targetApp = kernel.registry.appForArtifact(name);
      const sourceApp = req.query.app;
      const scope = designerScope(req);
      const mayRead = scope === 'all'
        || Boolean(sourceApp && scope.has(sourceApp) && targetApp && kernel.registry.appDependsOn(sourceApp, targetApp));
      if (!mayRead) return reply.status(403).send({ error: `No customization access to '${name}'` });
      const effective = kind === 'table' ? kernel.registry.getTable(name)
        : kind === 'enum' ? kernel.registry.getEnum(name)
        : kind === 'form' ? kernel.registry.getForm(name)
        : kind === 'report' ? kernel.registry.getReport(name)
        : kind === 'view' ? kernel.registry.getView(name)
        : kind === 'chart' ? kernel.registry.getChart(name)
        : kind === 'menu' ? kernel.registry.allMenus().find((item) => item.name === name)
        : kind === 'privilege' ? kernel.registry.getPrivilege(name)
        : kind === 'duty' ? kernel.registry.getDuty(name)
        : kind === 'role' ? kernel.registry.getRole(name)
        : kind === 'script' ? kernel.registry.getScript(name)
        : kind === 'function' ? kernel.registry.getFunction(name)
        : kind === 'dataEntity' ? kernel.registry.allDataEntities().find((item) => item.name === name)
        : undefined;
      if (!effective) return reply.status(404).send({ error: `Unknown ${kind} '${name}'` });
      const layers = kernel.registry.customizationLayers(kind, name).map((artifact: any) => ({
        artifact,
        artifactName: artifact.name,
        app: artifact.app,
        model: artifact.model,
        layer: artifact.layer ?? 'SYS',
        editable: artifact.app === sourceApp && (!req.query.model || artifact.model === req.query.model),
      }));
      return { target: { kind, name, app: targetApp }, layers, effective, warnings: kernel.registry.warnings() };
    },
  );

  app.get('/api/designer/capabilities', (req) => {
    requireDesigner(req);
    const artifacts = loadStored(kernel);
    return {
      version: CORE_VERSION,
      revision: metadataRevision(artifacts),
      changeSets: { version: 1, previewTtlSeconds: 600, humanConfirmationRequired: true },
      executableChanges: designerScope(req) === 'all',
      ai: { inspect: true, validate: true, apply: false, businessData: false, scripts: false },
      schemas: { artifact: metadataArtifactSchema, changeSet: metadataChangeSetSchema },
    };
  });

  // Translation key warnings for the Label Designer: duplicate keys per locale
  // and resources whose metadata target no longer exists.
  app.get('/api/designer/translations/diagnostics', (req) => {
    requireDesigner(req);
    return { diagnostics: translationDiagnostics(kernel.registry) };
  });

  app.post<{ Body: { artifact?: AnyMeta } }>('/api/designer/reports/validate', (req, reply) => {
    requireDesigner(req);
    const artifact = req.body?.artifact;
    if (!artifact || artifact.kind !== 'report') return reply.status(400).send({ error: 'A full report artifact is required' });
    assertScope(req, artifact);
    const diagnostics = validateMetadataArtifact(artifact);
    if (diagnostics.length) return { valid: false, diagnostics };
    const layoutDiagnostics = validateReportLayout(artifact);
    const candidates = loadStored(kernel).filter((candidate) => candidate.name !== artifact.name);
    candidates.push(artifact as MetadataArtifact);
    const error = kernel.previewWebArtifacts(candidates as unknown as AnyMeta[]).find((entry) => entry.name === artifact.name);
    const fontWarnings = missingReportFonts(kernel, artifact);
    return {
      valid: !error,
      diagnostics: [...layoutDiagnostics, ...(error ? [{ path: '/', code: 'metadata', message: error.error, severity: 'error' as const }] : []), ...fontWarnings.map((font) => ({ path: '/defaultFont', code: 'missing_font', message: `Font '${font}' is not installed; PDF rendering will use Roboto`, severity: 'warning' as const }))],
      summary: {
        bands: artifact.bands.length,
        elements: artifact.bands.reduce((sum, band) => sum + band.elements.length, 0),
        lineSources: artifact.lineSources?.length ?? 0,
        parameters: artifact.parameters?.length ?? 0,
      },
    };
  });

  app.get<{ Querystring: { app?: string } }>('/api/designer/snapshot', (req) => {
    requireDesigner(req);
    const scope = designerScope(req);
    const requestedApp = req.query.app;
    if (requestedApp && scope !== 'all' && !scope.has(requestedApp)) {
      return { revision: metadataRevision(loadStored(kernel)), apps: [], artifacts: [] };
    }
    const artifacts = loadStored(kernel).filter((artifact) => {
      const artifactApp = artifact.kind === 'app' ? artifact.name : artifact.app;
      if (requestedApp && artifactApp !== requestedApp) return false;
      return scope === 'all' || scope.has(artifactApp ?? '');
    });
    return {
      revision: metadataRevision(loadStored(kernel)),
      apps: kernel.registry.loadedApps().filter((entry) => (!requestedApp || entry.name === requestedApp) && (scope === 'all' || scope.has(entry.name))),
      artifacts,
    };
  });

  const exportArtifacts = (appName: string, model?: string): MetadataArtifact[] => {
    const stored = loadStored(kernel);
    const manifest = stored.find((artifact) => artifact.kind === 'app' && artifact.name === appName);
    if (!manifest) {
      throw Object.assign(new Error(`App '${appName}' is file-based and must be moved using its apps/ folder`), { statusCode: 409 });
    }
    if (!model) {
      return stored.filter((artifact) => artifact === manifest || ('app' in artifact && artifact.app === appName));
    }
    const appManifest = manifest as MetadataArtifact & { models?: { name: string; label?: string; layer: 'SYS' | 'ISV' | 'LOC' | 'DEV' | 'CUS' }[] };
    const definition = appManifest.models?.find((entry) => entry.name === model);
    if (!definition) throw Object.assign(new Error(`Unknown model '${model}' in app '${appName}'`), { statusCode: 404 });
    const scopedManifest = { ...appManifest, models: [definition] } as MetadataArtifact;
    return [
      scopedManifest,
      ...stored.filter((artifact) => artifact.kind !== 'app' && 'app' in artifact && artifact.app === appName && artifact.model === model),
    ];
  };

  app.get<{ Params: { app: string } }>('/api/designer/packages/app/:app/export', (req, reply) => {
    requireDesigner(req);
    assertScope(req, { kind: 'app', name: req.params.app, app: req.params.app });
    if (req.params.app === 'system') return reply.status(400).send({ error: 'System app cannot be exported' });
    const pkg = createMetadataPackage(CORE_VERSION, { type: 'app', app: req.params.app }, exportArtifacts(req.params.app));
    reply.header('Content-Type', 'application/json; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="${req.params.app}.emuapp.json"`);
    return reply.send(JSON.stringify(pkg, null, 2));
  });

  app.get<{ Params: { app: string; model: string } }>('/api/designer/packages/model/:app/:model/export', (req, reply) => {
    requireDesigner(req);
    assertScope(req, { app: req.params.app });
    if (req.params.app === 'system') return reply.status(400).send({ error: 'System models cannot be exported' });
    const pkg = createMetadataPackage(
      CORE_VERSION,
      { type: 'model', app: req.params.app, model: req.params.model },
      exportArtifacts(req.params.app, req.params.model),
    );
    reply.header('Content-Type', 'application/json; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="${req.params.app}-${req.params.model}.emumodel.json"`);
    return reply.send(JSON.stringify(pkg, null, 2));
  });

  app.post<{ Params: { app: string }; Body: { mode: 'vendor' | 'promotion'; models: string[] } }>('/api/designer/packages/models/:app/export', (req, reply) => {
    requireDesigner(req); assertScope(req, { kind: 'app', name: req.params.app });
    const artifacts = exportArtifacts(req.params.app);
    const manifest = artifacts.find((a) => a.kind === 'app')!;
    if (manifest.kind !== 'app' || !Array.isArray(req.body?.models) || !req.body.models.length) return reply.status(422).send({ error: 'Select models to deploy' });
    const models = req.body.models.map((name) => manifest.models?.find((m) => m.name === name));
    if (models.some((m) => !m)) return reply.status(422).send({ error: 'Unknown model selection' });
    const definitions = models as NonNullable<typeof manifest.models>;
    const selected = new Set(req.body.models);
    const pkg = createMetadataPackage(CORE_VERSION, { type: 'models', app: req.params.app, mode: req.body.mode, models: definitions }, [{ ...manifest, models: definitions }, ...artifacts.filter((a) => a.kind !== 'app' && selected.has(a.model ?? ''))]);
    try { modelPackageOperations(pkg, []); } catch (error) { return reply.status(422).send({ error: (error as Error).message }); }
    return pkg;
  });

  app.post('/api/designer/packages/import/preview', async (req, reply) => {
    const actor = requireDesigner(req);
    const file = await req.file({ limits: { fileSize: MAX_METADATA_PACKAGE_BYTES }, throwFileSizeLimit: false });
    if (!file) return reply.status(400).send({ error: 'No package uploaded' });
    const buffer = await file.toBuffer();
    if (file.file.truncated) return reply.status(413).send({ error: METADATA_PACKAGE_TOO_LARGE });
    let parsed: unknown;
    try {
      parsed = JSON.parse(buffer.toString('utf8'));
    } catch {
      return reply.status(400).send({ error: 'Package is not valid JSON' });
    }
    let pkg;
    try {
      pkg = parseMetadataPackage(parsed);
    } catch (error) {
      return reply.status(422).send({ error: error instanceof Error ? error.message : String(error) });
    }
    if (pkg.scope.app === 'system') return reply.status(400).send({ error: 'System metadata cannot be imported' });
    assertScope(req, { kind: pkg.scope.type === 'app' ? 'app' : undefined, name: pkg.scope.app, app: pkg.scope.app });

    const stored = loadStored(kernel);
    const incomingNames = new Set<string>();
    let operations: MetadataChangeSet['operations'] = [];
    if (pkg.scope.type === 'models') {
      try { operations = modelPackageOperations(pkg, stored); } catch (error) { return reply.status(422).send({ error: (error as Error).message }); }
      for (const operation of operations) if (operation.op === 'upsert') {
        assertExplicitPlacement(operation.artifact); assertArtifactTransition(req, operation.artifact);
        const diagnostics = validateMetadataArtifact(operation.artifact);
        if (diagnostics.length) return reply.status(422).send({ error: `Invalid artifact '${operation.name}'`, diagnostics });
        if (operation.artifact.kind !== 'app' && !stored.some((a) => a.name === operation.name) && kernel.appForArtifact(operation.name)) return reply.status(422).send({ error: `File-based artifact '${operation.name}' cannot be replaced by a deployment` });
      }
    }
    for (const raw of pkg.scope.type === 'models' ? [] : pkg.artifacts) {
      const artifact = raw.kind === 'app'
        ? mergeAppManifest(stored.find((candidate) => candidate.kind === 'app' && candidate.name === raw.name), raw)
        : raw;
      assertArtifactTransition(req, artifact);
      assertExplicitPlacement(artifact);
      if (incomingNames.has(artifact.name)) return reply.status(422).send({ error: `Duplicate artifact '${artifact.name}' in package` });
      incomingNames.add(artifact.name);
      const diagnostics = validateMetadataArtifact(artifact);
      if (diagnostics.length) return reply.status(422).send({ error: `Invalid artifact '${artifact.name}'`, diagnostics });
      if (artifact.kind === 'app') {
        if (artifact.name !== pkg.scope.app) return reply.status(422).send({ error: 'App manifest does not match package scope' });
      } else if (!('app' in artifact) || artifact.app !== pkg.scope.app) {
        return reply.status(422).send({ error: `Artifact '${artifact.name}' is outside package app scope` });
      } else if (pkg.scope.type === 'model' && artifact.model !== pkg.scope.model) {
        return reply.status(422).send({ error: `Artifact '${artifact.name}' is outside package model scope` });
      }
      operations.push({ op: 'upsert', kind: artifact.kind, name: artifact.name, artifact });
    }

    const changeSet: MetadataChangeSet = {
      version: 1,
      baseRevision: metadataRevision(stored),
      source: 'designer',
      description: `Import ${pkg.scope.type} package ${pkg.scope.app}${pkg.scope.type === 'model' ? `/${pkg.scope.model}` : ''}`,
      operations,
    };
    const preview = previewMetadataChangeSet(kernel, stored, changeSet, { allowScripts: true });
    assertExecutable(req, stored, preview.candidateArtifacts);
    if (!preview.valid) return reply.status(422).send(preview);
    const previewId = randomUUID();
    previews.set(previewId, { actor, expiresAt: Date.now() + 10 * 60_000, changeSet, preview });
    const { candidateArtifacts: _candidateArtifacts, ...safePreview } = preview;
    return {
      ...safePreview,
      previewId,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      package: { scope: pkg.scope, frameworkVersion: pkg.frameworkVersion, exportedAt: pkg.exportedAt, artifactCount: pkg.artifacts.length },
      preservedModels: pkg.scope.type === 'models' ? (stored.find((a) => a.kind === 'app' && a.name === pkg.scope.app) as import('@emu/core').AppManifest | undefined)?.models?.filter((m) => pkg.scope.type === 'models' && !pkg.scope.models.some((selected) => selected.name === m.name)) ?? [] : [],
    };
  });

  app.post<{ Body: MetadataChangeSet }>('/api/designer/change-sets/validate', (req, reply) => {
    const actor = requireDesigner(req);
    assertChangeSetScope(req, req.body);
    const allowScripts = req.body.source === 'designer';
    const validationStartedAt = performance.now();
    const stored = loadStored(kernel);
    const preview = previewMetadataChangeSet(kernel, stored, req.body, { allowScripts });
    lastMetadataValidationMs = performance.now() - validationStartedAt;
    assertExecutable(req, stored, preview.candidateArtifacts);
    if (!preview.valid) return reply.status(422).send(preview);
    const previewId = randomUUID();
    previews.set(previewId, { actor, expiresAt: Date.now() + 10 * 60_000, changeSet: req.body, preview });
    const { candidateArtifacts: _candidateArtifacts, ...safePreview } = preview;
    return { ...safePreview, previewId, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() };
  });

  app.post<{ Body: { previewId?: string; confirmation?: boolean; confirmHighRisk?: boolean } }>(
    '/api/designer/change-sets/apply',
    (req, reply) => {
      const actor = requireDesigner(req);
      if (!req.body?.confirmation) return reply.status(400).send({ error: 'Human confirmation is required' });
      const cached = req.body.previewId ? previews.get(req.body.previewId) : undefined;
      if (!cached || cached.expiresAt < Date.now()) return reply.status(410).send({ error: 'Preview expired; validate the change set again' });
      if (cached.actor !== actor) return reply.status(403).send({ error: 'Preview belongs to another user' });
      if (cached.preview.diff.some((item) => item.highRisk) && !req.body.confirmHighRisk) {
        return reply.status(400).send({ error: 'High-risk changes require separate confirmation' });
      }
      assertChangeSetScope(req, cached.changeSet);
      const stored = loadStored(kernel);
      if (metadataRevision(stored) !== cached.preview.baseRevision) {
        return reply.status(409).send({ error: 'Workspace changed; validate the change set again' });
      }
      assertExecutable(req, stored, cached.preview.candidateArtifacts);
      kernel.applyWebArtifactsAtomic(cached.preview.candidateArtifacts as unknown as AnyMeta[], () => {
      saveCandidate(cached.preview.candidateArtifacts);
      kernel.designerDb.prepare(`
        INSERT INTO "FW_ChangeSetAudit" (createdAt, actor, source, baseRevision, nextRevision, description, changeSetJson, resultJson)
        VALUES (CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, ?, ?)
      `).run(actor, cached.changeSet.source ?? 'designer', cached.preview.baseRevision, cached.preview.nextRevision,
        cached.changeSet.description ?? null, JSON.stringify(cached.changeSet), JSON.stringify({ diff: cached.preview.diff, schemaEffects: cached.preview.schemaEffects }));
      });
      previews.delete(req.body.previewId!);
      return { ok: true, revision: cached.preview.nextRevision, diff: cached.preview.diff };
    },
  );

  app.post<{ Params: { table: string }; Body: { confirmation?: string } }>(
    '/api/designer/orphans/:table/purge',
    (req, reply) => {
      requireDesigner(req);
      if (designerScope(req) !== 'all') return reply.status(403).send({ error: 'Only a framework administrator can purge data' });
      const table = req.params.table;
      if (table.startsWith('FW_')) return reply.status(400).send({ error: 'Framework tables cannot be purged' });
      if (kernel.registry.hasTable(table)) return reply.status(409).send({ error: 'The table is still active metadata and cannot be purged' });
      if (req.body?.confirmation !== table) return reply.status(400).send({ error: `Type '${table}' to confirm permanent data deletion` });
      const droppedTables = kernel.dropTables([table]);
      return { ok: true, droppedTables };
    },
  );

  /** Create any supported metadata object using its wire representation.
   * PUT remains the idempotent upsert API; POST is create-only and rejects
   * duplicate names so integrations cannot overwrite objects accidentally. */
  app.post<{ Body: MetadataArtifact }>(
    '/api/designer/artifacts',
    (req, reply) => {
      requireDesigner(req);
      const artifact = req.body?.kind === 'app' && !Array.isArray((req.body as { models?: unknown }).models)
        ? { ...req.body, models: [] } as MetadataArtifact
        : req.body;
      if (!artifact || typeof artifact !== 'object') return reply.status(400).send({ error: 'A metadata artifact is required' });
      assertExplicitPlacement(artifact);
      assertArtifactTransition(req, artifact);
      const { kind, name } = artifact;
      assertScope(req, { kind, name, app: 'app' in artifact ? artifact.app : undefined });
      if (!DESIGNER_KINDS.has(kind)) return reply.status(400).send({ error: `Unsupported kind '${kind}'` });
      const diagnostics = validateMetadataArtifact(artifact);
      if (diagnostics.length > 0) return reply.status(422).send({ error: 'Artifact does not match the metadata schema', diagnostics });

      const stored = loadStored(kernel);
      if (stored.some((candidate) => candidate.name === name)) {
        return reply.status(409).send({ error: `Artifact '${name}' already exists` });
      }
      const candidates = [...stored, artifact];
      assertExecutable(req, stored, candidates);
      const errors = kernel.applyWebArtifacts(candidates as unknown as AnyMeta[]);
      const own = errors.find((error) => error.applyAborted || error.name === name);
      if (own) {
        lastErrors = errors;
        return reply.status(422).send({ error: own.error });
      }
      lastErrors = errors;
       kernel.designerContext().newRecord('FW_WebArtifact').setMany({ name, ...artifactColumns(artifact) }).insert();
      reply.status(201);
      return { ok: true, artifact, errors };
    },
  );

  app.put<{ Params: { kind: string; name: string }; Body: AnyMeta }>(
    '/api/designer/artifacts/:kind/:name',
    (req, reply) => {
      requireDesigner(req);
      const { kind, name } = req.params;
      assertScope(req, { kind, name, app: (req.body as { app?: string })?.app });
      if (!DESIGNER_KINDS.has(kind)) {
        return reply.status(400).send({ error: `Unsupported kind '${kind}'` });
      }
      const artifact = {
        ...req.body,
        kind,
        name,
        ...(kind === 'app' && !Array.isArray((req.body as { models?: unknown })?.models) ? { models: [] } : {}),
      } as AnyMeta;
      assertExplicitPlacement(artifact as MetadataArtifact);
      assertArtifactTransition(req, artifact as MetadataArtifact);
      const schemaDiagnostics = validateMetadataArtifact(artifact);
      if (schemaDiagnostics.length > 0) {
        return reply.status(422).send({ error: 'Artifact does not match the metadata schema', diagnostics: schemaDiagnostics });
      }

      // candidate set = stored artifacts with this one upserted
      const stored = loadStored(kernel);
      const candidates = stored.filter((a) => a.name !== name);
      candidates.push(artifact as MetadataArtifact);
      assertExecutable(req, stored, candidates);

      const errors = kernel.applyWebArtifacts(candidates as unknown as AnyMeta[]);
      const own = errors.find((e) => e.applyAborted || e.name === name);
      if (own) {
        // the new artifact is invalid — registry was rebuilt without it; report why
        lastErrors = errors;
        return reply.status(422).send({ error: own.error });
      }
      lastErrors = errors;

      const ctx = kernel.designerContext();
      const existing = ctx.select('FW_WebArtifact').whereEq({ name }).firstOnly();
      if (existing) {
        existing.setMany(artifactColumns(artifact as MetadataArtifact));
        existing.update();
      } else {
        ctx.newRecord('FW_WebArtifact').setMany({ name, ...artifactColumns(artifact as MetadataArtifact) }).insert();
      }
      return { ok: true, errors };
    },
  );

  app.delete<{ Params: { kind: string; name: string } }>(
    '/api/designer/artifacts/:kind/:name',
    (req, reply) => {
      requireDesigner(req);
      const { kind, name } = req.params;
      const ctx = kernel.designerContext();
      {
        const row = ctx.select('FW_WebArtifact').whereEq({ name }).firstOnly();
        const stored = row ? (JSON.parse(row.f.json as string) as { app?: string }) : {};
        assertScope(req, { kind, name, app: stored.app });
      }
      const before = loadStored(kernel);
      assertExecutable(req, before, before.filter((artifact) =>
        artifact.name !== name && !(kind === 'app' && 'app' in artifact && artifact.app === name)));

      if (kind === 'app') {
        if (name === 'system') return reply.status(400).send({ error: 'Cannot delete system app' });
        // Cascade metadata only. Physical tables are intentionally retained as orphans.
        const ownedTables: string[] = [];
        const all = ctx.select('FW_WebArtifact').toArray();
        for (const row of all) {
          if (row.f.name === name) {
            row.delete();
            continue;
          }
          try {
            const art = JSON.parse(row.f.json as string) as any;
            if (art && art.app === name) {
              if (art.kind === 'table') ownedTables.push(art.name);
              row.delete();
            }
          } catch {
            // ignore bad json
          }
        }
        lastErrors = kernel.applyWebArtifacts(loadStored(kernel) as unknown as AnyMeta[]);
        return { ok: true, errors: lastErrors, orphanedTables: ownedTables };
      } else {
        const existing = ctx.select('FW_WebArtifact').whereEq({ name }).firstOnly();
        if (!existing) return reply.status(404).send({ error: `Artifact '${name}' not found` });
        existing.delete();
      }

      lastErrors = kernel.applyWebArtifacts(loadStored(kernel) as unknown as AnyMeta[]);
      // deleting a table artifact also drops its (now orphaned) data table
      // Metadata deletion intentionally preserves the physical table and its data.
      return { ok: true, errors: lastErrors, orphanedTables: kind === 'table' ? [name] : [] };
    },
  );

  // Create or update a Model on an app manifest
  app.put<{ Params: { app: string; model: string }; Body: { label?: string; layer: string; license?: { vendor: string } } }>(
    '/api/designer/artifacts/model/:app/:model',
    (req, reply) => {
      requireDesigner(req);
      const { app: appName, model } = req.params;
      const { label, layer } = req.body ?? {};
      if (appName === 'system') return reply.status(400).send({ error: 'Cannot modify system models' });
      assertScope(req, { app: appName });

      if (!layer) return reply.status(400).send({ error: 'layer is required' });
      const validLayers = ['SYS', 'ISV', 'LOC', 'DEV', 'CUS'];
      if (!validLayers.includes(layer)) {
        return reply.status(400).send({ error: `Invalid layer '${layer}'. Must be one of: ${validLayers.join(', ')}` });
      }

      const ctx = kernel.designerContext();
      const manifestRow = ctx.select('FW_WebArtifact').whereEq({ name: appName }).firstOnly();
      if (!manifestRow) return reply.status(404).send({ error: `App '${appName}' not found` });

      let manifest: any;
      try { manifest = JSON.parse(manifestRow.f.json as string); } catch {
        return reply.status(400).send({ error: 'App manifest is corrupted' });
      }

      if (!Array.isArray(manifest.models)) manifest.models = [];
      const existing = manifest.models.find((m: any) => m.name === model);
      const oldLayer = existing?.layer;
      if (existing?.license && (layer !== 'ISV' || (req.body.license && req.body.license.vendor !== existing.license.vendor))) return reply.status(422).send({ error: 'Cannot change an installed license requirement' });

      if (existing) {
        if (label !== undefined) existing.label = label;
        existing.layer = layer;
        if (req.body.license) existing.license = req.body.license;
      } else {
        manifest.models.push({ name: model, label: label ?? model, layer, ...(req.body.license ? { license: req.body.license } : {}) });
      }
      const manifestDiagnostics = validateMetadataArtifact({ ...manifest, kind: 'app', name: appName });
      if (manifestDiagnostics.length) return reply.status(422).send({ error: 'Model does not match the metadata schema', diagnostics: manifestDiagnostics });

      const changedLayer = oldLayer && oldLayer !== layer;
      const before = loadStored(kernel);
      assertExecutable(req, before, before.map((artifact) => {
        if (artifact.name === appName) return manifest as MetadataArtifact;
        return changedLayer && 'app' in artifact && artifact.app === appName && artifact.model === model
          ? { ...artifact, layer: layer as 'CUS' } as MetadataArtifact
          : artifact;
      }));

      const all = ctx.select('FW_WebArtifact').toArray();
      for (const row of all) {
        if (row.f.name === appName) {
          row.set('json', JSON.stringify(manifest));
          row.update();
          continue;
        }
        if (changedLayer) {
          try {
            const art = JSON.parse(row.f.json as string) as any;
            if (art && art.app === appName && art.model === model) {
              art.layer = layer;
              row.set('json', JSON.stringify(art));
              row.update();
            }
          } catch {}
        }
      }

      lastErrors = kernel.applyWebArtifacts(loadStored(kernel) as unknown as AnyMeta[]);
      return { ok: true, errors: lastErrors };
    },
  );

  // Delete an entire Model under an app (cascade all its web artifacts + remove from app manifest)
  app.delete<{ Params: { app: string; model: string } }>(
    '/api/designer/artifacts/model/:app/:model',
    (req, reply) => {
      requireDesigner(req);
      const { app, model } = req.params;
      if (app === 'system') return reply.status(400).send({ error: 'Cannot modify system models' });
      if (kernel.registry.loadedApps().find(a => a.name === app)?.models?.find(m => m.name === model)?.license) return reply.status(422).send({ error: 'Cannot remove a licensed model through ordinary customization' });
      assertScope(req, { app });

      const before = loadStored(kernel);
      assertExecutable(req, before, before
        .filter((artifact) => !('app' in artifact && artifact.app === app && artifact.model === model))
        .map((artifact) => artifact.kind === 'app' && artifact.name === app
          ? { ...artifact, models: artifact.models?.filter((entry) => entry.name !== model) }
          : artifact));

      const ctx = kernel.designerContext();
      const all = ctx.select('FW_WebArtifact').toArray();
      for (const row of all) {
        if (row.f.name === app) {
          // patch the app manifest to drop this model
          try {
            const manifest = JSON.parse(row.f.json as string) as any;
            if (manifest && Array.isArray(manifest.models)) {
              manifest.models = manifest.models.filter((m: any) => m.name !== model);
              row.set('json', JSON.stringify(manifest));
              row.update();
            }
          } catch {}
          continue;
        }
        try {
          const art = JSON.parse(row.f.json as string) as any;
          if (art && art.app === app && art.model === model) {
            row.delete();
          }
        } catch {}
      }

      lastErrors = kernel.applyWebArtifacts(loadStored(kernel) as unknown as AnyMeta[]);
      return { ok: true, errors: lastErrors };
    },
  );

  // Reload legacy file-based apps from disk during compatibility migrations.
  app.post('/api/designer/reload', (req, reply) => {
    requireDesigner(req);
    if (designerScope(req) !== 'all') {
      return reply.status(403).send({ error: 'Reload requires a framework administrator role' });
    }
    // Discover any new apps/ folders and load them
    (kernel as any).discoverAndLoadApps?.();
    // Re-apply current web artifacts so registry is fresh
    const stored = loadStored(kernel);
    lastErrors = kernel.applyWebArtifacts(stored as unknown as AnyMeta[]);
    // Ensure schema for any new tables from file apps
    kernel.sync();
    return {
      ok: true,
      apps: kernel.registry.loadedApps(),
      errors: lastErrors,
    };
  });
}
