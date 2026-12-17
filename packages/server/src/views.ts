import { safeCsvCell } from './importExport.js';
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { stringify } from 'csv-stringify/sync';
import { SecurityError, ValidationError, falseWhenUnsetBooleans, fieldsWithSystem, storageField, type DataContext, type FieldMeta, type Kernel, type ViewMeta } from '@emu/core';

interface ViewRouteDeps {
  userCtx(req: FastifyRequest): DataContext;
  requireAdmin(req: FastifyRequest): string;
  csvMaxRows: number;
}

type QueryValue = string | number | boolean | null;
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

function legacyFieldError(kernel: Kernel, registry: Kernel['registry'], field: FieldMeta, value: unknown): string | null {
  if (field.mandatory && (value == null || value === '')) return 'is mandatory';
  if (value == null) return null;
  if (field.type === 'date' && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:/.test(value)) return 'contains a timestamp instead of a date';
  if (field.maxLength !== undefined && typeof value === 'string' && value.length > field.maxLength) return `exceeds maxLength ${field.maxLength}`;
  if (field.type === 'int' && (typeof value !== 'number' || !Number.isInteger(value))) return 'is not an integer';
  if (['real', 'enum', 'reference'].includes(field.type) && (typeof value !== 'number' || !Number.isFinite(value))) return 'is not a finite number';
  // Enums come from the registry the scan started with, so a reload mid-scan cannot change the rules half-way through.
  if (field.type === 'enum' && field.enumName && !registry.getEnum(field.enumName).values.some((entry) => entry.value === value)) return 'is not a valid enum value';
  if (field.type === 'reference' && field.reference && !kernel.db.prepare(`SELECT 1 FROM "${field.reference.table}" WHERE id=?`).get(value)) return 'references a missing record';
  return null;
}

const VALIDATION_SCAN_TTL_MS = 5 * 60 * 1000;
const VALIDATION_CHUNK_ROWS = 2000;
const VALIDATION_STORED_LIMIT = 100_000;
const VALIDATION_PAGE_SIZE = 500;

interface ValidationViolation { table: string; id: number; field: string; issue: string }
interface ValidationScan {
  registry: Kernel['registry'];
  scannedAt: string;
  scanId: string;
  completedAtMs: number;
  /** Full number of violations found, even past the stored limit. */
  count: number;
  violations: ValidationViolation[];
}

/**
 * Walks each table by primary key in small chunks. Each chunk is fully read before the next
 * query, and the loop yields between chunks. No better-sqlite3 iterator stays open across an await,
 * because that would make the connection busy for every other request.
 */
async function scanDataValidation(kernel: Kernel, registry: Kernel['registry']): Promise<ValidationScan> {
  const scannedAtMs = Date.now();
  const violations: ValidationViolation[] = [];
  let count = 0;
  for (const table of registry.allTables()) {
    if (table.name.startsWith('FW_')) continue;
    const fields = table.fields.filter((field) => !field.encrypted && (field.mandatory || field.maxLength !== undefined || ['date', 'int', 'real', 'enum', 'reference'].includes(field.type)));
    if (!fields.length) continue;
    const columns = fields.map((field) => quote(storageField(field.name))).join(', ');
    const chunk = kernel.db.prepare(`SELECT id, ${columns} FROM ${quote(table.name)} WHERE id>? ORDER BY id LIMIT ?`);
    let after = 0;
    for (;;) {
      const rows = chunk.all(after, VALIDATION_CHUNK_ROWS) as Array<Record<string, unknown> & { id: number }>;
      if (!rows.length) break;
      for (const row of rows) for (const field of fields) {
        const issue = legacyFieldError(kernel, registry, field, row[storageField(field.name)]);
        if (!issue) continue;
        count += 1;
        if (violations.length < VALIDATION_STORED_LIMIT) violations.push({ table: table.name, id: row.id, field: field.name, issue });
      }
      if (rows.length < VALIDATION_CHUNK_ROWS) break;
      after = rows[rows.length - 1]!.id;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return { registry, scannedAt: new Date(scannedAtMs).toISOString(), scanId: randomBytes(16).toString('hex'), completedAtMs: Date.now(), count, violations };
}

function viewTables(view: ViewMeta): string[] {
  return [view.source.table, ...(view.joins ?? []).map((join) => join.table)];
}

function fieldMap(kernel: Kernel, view: ViewMeta): Map<string, FieldMeta | { name: string; type: 'int' }> {
  const output = new Map<string, FieldMeta | { name: string; type: 'int' }>();
  const sources = [view.source, ...(view.joins ?? []).map((join) => ({ table: join.table, alias: join.alias }))];
  for (const source of sources) {
    output.set(`${source.alias}.id`, { name: 'id', type: 'int' });
    for (const field of fieldsWithSystem(kernel.registry.getTable(source.table))) output.set(`${source.alias}.${field.name}`, field);
  }
  return output;
}

function parameterOf(value: unknown): string | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && 'parameter' in value
    ? String((value as { parameter: string }).parameter)
    : undefined;
}

function bindable(value: QueryValue): QueryValue {
  return typeof value === 'boolean' ? (value ? 1 : 0) : value;
}

function convertParameter(type: string, value: string): QueryValue {
  if (!value.trim()) throw new ValidationError('View parameter cannot be blank');
  switch (type) {
    case 'int': {
      const converted = Number(value);
      if (!Number.isInteger(converted)) throw new ValidationError(`Expected an integer parameter, received '${value}'`);
      return converted;
    }
    case 'real': {
      const converted = Number(value);
      if (!Number.isFinite(converted)) throw new ValidationError(`Expected a numeric parameter, received '${value}'`);
      return converted;
    }
    case 'boolean':
      if (!['true', 'false', '1', '0'].includes(value.toLowerCase())) throw new ValidationError(`Expected a boolean parameter, received '${value}'`);
      return value === '1' || value.toLowerCase() === 'true' ? 1 : 0;
    case 'date': {
      const parsed = Date.parse(`${value}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) {
        throw new ValidationError(`Expected an ISO date parameter, received '${value}'`);
      }
      return value;
    }
    case 'datetime':
      if (!/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value))) throw new ValidationError(`Expected an ISO datetime parameter, received '${value}'`);
      return new Date(value).toISOString();
    default:
      return value;
  }
}

function compile(
  kernel: Kernel,
  view: ViewMeta,
  query: Record<string, string | undefined>,
  rowScope?: (table: string) => { field: string; value: string } | undefined,
  requireParameters = true,
): { sql: string; parameters: QueryValue[]; schema: Array<{ name: string; label: string; type: string }>; supplied: Map<string, QueryValue> } {
  const fields = fieldMap(kernel, view);
  const supplied = new Map<string, QueryValue>();
  for (const parameter of view.parameters ?? []) {
    const raw = query[`param.${parameter.name}`];
    if (raw === undefined || raw === '') {
      if (parameter.required && requireParameters) throw new ValidationError(`Required View parameter '${parameter.name}' is missing`);
      continue;
    }
    // Validate now so a bad value is a 422 before any SQL runs; each filter converts the value for its own operator.
    const usedByIn = (view.filters ?? []).some((filter) => filter.operator === 'in' && parameterOf(filter.value) === parameter.name);
    const usedByScalar = (view.filters ?? []).some((filter) => filter.operator !== 'in' && parameterOf(filter.value) === parameter.name);
    if (usedByIn) raw.split(',').forEach((entry) => convertParameter(parameter.type, entry.trim()));
    if (usedByScalar || !usedByIn) supplied.set(parameter.name, convertParameter(parameter.type, raw));
  }
  const nullableBoolean = (name: string) => {
    const [alias, field] = name.split('.');
    const source = [view.source, ...(view.joins ?? [])].find((entry) => entry.alias === alias);
    const table = source ? kernel.registry.getTable(source.table) : undefined;
    return !!table && table.fields.some((f) => f.name === field && f.type === 'boolean') && !falseWhenUnsetBooleans(table).some((f) => f.name === field);
  };
  const ref = (name: string) => {
    if (!fields.has(name)) throw new ValidationError(`Unknown View field '${name}'`);
    const [alias, field] = name.split('.');
    return `${quote(alias!)}.${quote(storageField(field!))}`;
  };
  const schema = view.columns.map((column) => {
    const expression = column.expression;
    let type = 'string';
    if (expression.type === 'field') type = fields.get(expression.ref)?.type ?? 'string';
    else if (expression.fn === 'count') type = 'int';
    else if (expression.fn === 'avg') type = 'real';
    else if (expression.ref) type = fields.get(expression.ref)?.type ?? 'real';
    return { name: column.name, label: column.label ?? column.name, type };
  });
  const select = view.columns.map((column) => {
    const expression = column.expression;
    const sql = expression.type === 'field'
      ? ref(expression.ref)
      : `${expression.fn.toUpperCase()}(${expression.ref ? ref(expression.ref) : '*'})`;
    return `${sql} AS ${quote(column.name)}`;
  }).join(', ');
  let sql = `SELECT ${select} FROM ${quote(view.source.table)} AS ${quote(view.source.alias)}`;
  for (const join of view.joins ?? []) {
    sql += ` ${join.type.toUpperCase()} JOIN ${quote(join.table)} AS ${quote(join.alias)} ON `;
    sql += join.on.map((condition) => `${ref(condition.left)} = ${ref(condition.right)}`).join(' AND ');
  }
  const parameters: QueryValue[] = [];
  const where: string[] = [];
  const operators: Record<string, string> = { eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };
  for (const filter of view.filters ?? []) {
    let value: QueryValue | QueryValue[] | undefined;
    const parameterName = parameterOf(filter.value);
    if (parameterName !== undefined) {
      const parameter = (view.parameters ?? []).find((entry) => entry.name === parameterName)!;
      const raw = query[`param.${parameter.name}`];
      if (raw === undefined || raw === '') continue;
      value = filter.operator === 'in' ? raw.split(',').map((entry) => convertParameter(parameter.type, entry.trim())) : supplied.get(parameter.name);
    } else value = filter.value as QueryValue | QueryValue[];
    // SQLite cannot bind JS booleans; boolean fields are stored as 0/1.
    value = Array.isArray(value) ? value.map(bindable) : bindable(value as QueryValue);
    const isBoolean = fields.get(filter.ref)?.type === 'boolean';
    if (filter.operator === 'in') {
      const values = Array.isArray(value) ? value : [];
      if (values.length === 0) where.push('0=1');
      else { where.push(`${ref(filter.ref)} IN (${values.map(() => '?').join(',')})`); parameters.push(...values); }
    } else if (filter.operator === 'contains') {
      where.push(`${ref(filter.ref)} LIKE ? ESCAPE '\\'`);
      parameters.push(`%${String(value ?? '').replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`);
    } else if (value === null && isBoolean && filter.operator === 'eq') where.push(`(${ref(filter.ref)} IS NULL OR ${ref(filter.ref)} = 0)`);
    else if (value === null && isBoolean && filter.operator === 'ne') where.push(`${ref(filter.ref)} <> 0`);
    else if (value === null && filter.operator === 'eq') where.push(`${ref(filter.ref)} IS NULL`);
    else if (value === null && filter.operator === 'ne') where.push(`${ref(filter.ref)} IS NOT NULL`);
    else if (isBoolean && nullableBoolean(filter.ref) && ((filter.operator === 'eq' && value === 0) || (filter.operator === 'ne' && value === 1))) {
      // Booleans inside a unique index keep NULL for unset; NULL still means false.
      where.push(`(${ref(filter.ref)} IS NULL OR ${ref(filter.ref)} = 0)`);
    } else { where.push(`${ref(filter.ref)} ${operators[filter.operator]} ?`); parameters.push(value as QueryValue); }
  }
  if (rowScope) {
    for (const source of [view.source, ...(view.joins ?? []).map((join) => ({ table: join.table, alias: join.alias }))]) {
      const scope = rowScope(source.table);
      if (!scope) continue;
      const scopedRef = `${source.alias}.${scope.field}`;
      if (!fields.has(scopedRef)) throw new SecurityError(`Invalid row scope for '${source.table}'`);
      where.push(`${ref(scopedRef)} = ?`);
      parameters.push(scope.value);
    }
  }
  if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
  if (view.groupBy?.length) sql += ` GROUP BY ${view.groupBy.map(ref).join(', ')}`;
  if (view.orderBy?.length) sql += ` ORDER BY ${view.orderBy.map((order) => `${quote(order.column)} ${(order.direction ?? 'asc').toUpperCase()}`).join(', ')}`;
  return { sql, parameters, schema, supplied };
}

export function registerViewRoutes(app: FastifyInstance, kernel: Kernel, deps: ViewRouteDeps): void {
  const tokenAuthorization = (req: FastifyRequest, viewName: string): boolean => {
    const auth = req.headers.authorization;
    if (!auth) return false;
    if (!auth.startsWith('Bearer ')) throw Object.assign(new Error('Bearer token required'), { statusCode: 401 });
    const presented = auth.slice(7).trim();
    const token = kernel.db.prepare(`SELECT id,enabled,expiresAt,revokedAt FROM "FW_ViewToken" WHERE tokenHash=?`).get(hashToken(presented)) as { id: number; enabled: number; expiresAt?: string; revokedAt?: string } | undefined;
    if (!token || !token.enabled || token.revokedAt || (token.expiresAt && new Date(token.expiresAt).getTime() <= Date.now())) {
      throw Object.assign(new Error('Invalid or expired View token'), { statusCode: 401 });
    }
    if (!kernel.db.prepare('SELECT 1 FROM "FW_ViewTokenScope" WHERE tokenId=? AND viewName=?').get(token.id, viewName)) {
      throw new SecurityError(`View token is not scoped for '${viewName}'`);
    }
    kernel.db.prepare('UPDATE "FW_ViewToken" SET lastUsedAt=CURRENT_TIMESTAMP,modifiedAt=CURRENT_TIMESTAMP,modifiedBy=? WHERE id=?').run('service-token', token.id);
    return true;
  };
  const authorize = (req: FastifyRequest, view: ViewMeta) => {
    const external = tokenAuthorization(req, view.name);
    if (external) return { external, ctx: undefined as DataContext | undefined };
    const ctx = deps.userCtx(req);
    if (!ctx.policy.canView(view.name)) throw new SecurityError(`Access denied: view '${view.name}'`);
    for (const table of viewTables(view)) if (!ctx.policy.can(table, 'read')) throw new SecurityError(`Access denied: table '${table}'`);
    return { external, ctx };
  };
  const viewFor = (name: string) => {
    if (!kernel.registry.hasView(name)) throw Object.assign(new Error(`Unknown view '${name}'`), { statusCode: 404 });
    return kernel.registry.getView(name);
  };
  const queryOf = (req: FastifyRequest) => {
    const raw = req.query as Record<string, unknown>;
    const query: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (value !== undefined && typeof value !== 'string') throw new ValidationError(`Query parameter '${key}' must be supplied once`);
      query[key] = value;
    }
    return query;
  };
  const boundedInteger = (value: string | undefined, fallback: number, minimum: number, maximum: number) => {
    const parsed = value === undefined ? fallback : Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(minimum, Math.min(Math.trunc(parsed), maximum));
  };

  app.get<{ Params: { name: string } }>('/api/views/:name/schema', (req) => {
    const view = viewFor(req.params.name);
    const auth = authorize(req, view);
    const compiled = compile(kernel, view, queryOf(req), auth.ctx?.policy.rowScope, false);
    return { name: view.name, label: view.label ?? view.name, columns: compiled.schema, parameters: view.parameters ?? [] };
  });

  app.get<{ Params: { name: string } }>('/api/views/:name/data', (req) => {
    const view = viewFor(req.params.name);
    const auth = authorize(req, view);
    const query = queryOf(req);
    const compiled = compile(kernel, view, query, auth.ctx?.policy.rowScope);
    const limit = boundedInteger(query.limit, 1000, 1, 10_000);
    const offset = boundedInteger(query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const data = kernel.db.prepare(`${compiled.sql} LIMIT ? OFFSET ?`).all(...compiled.parameters, limit, offset);
    return { schema: compiled.schema, data, limit, offset, hasMore: data.length === limit };
  });

  app.get<{ Params: { name: string } }>('/api/views/:name/export', (req, reply) => {
    const view = viewFor(req.params.name);
    const auth = authorize(req, view);
    const query = queryOf(req);
    if ((query.format ?? 'csv').toLowerCase() !== 'csv') throw new ValidationError('Only CSV export is supported');
    const preflight = query.preflight === '1';
    // Sorting can require a temporary copy of the whole view and cannot change its row count.
    const compiled = compile(kernel, preflight ? { ...view, orderBy: [] } : view, query, auth.ctx?.policy.rowScope);
    if (preflight) {
      // Probe the row at offset cap without fetching any row data.
      const beyond = kernel.db.prepare(`SELECT 1 FROM (${compiled.sql}) LIMIT 1 OFFSET ?`).get(...compiled.parameters, deps.csvMaxRows);
      return { truncated: beyond !== undefined, cap: deps.csvMaxRows };
    }
    // One extra row tells a capped export apart from one that happens to be exactly the cap.
    const probe = kernel.db.prepare(`${compiled.sql} LIMIT ?`).all(...compiled.parameters, deps.csvMaxRows + 1);
    const truncated = probe.length > deps.csvMaxRows;
    const data = truncated ? probe.slice(0, deps.csvMaxRows) : probe;
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="${view.name}.csv"`);
    if (truncated) reply.header('X-Emu-Export-Truncated', String(deps.csvMaxRows));
    const safe = data.map((row) => Object.fromEntries(Object.entries(row as Record<string, unknown>).map(([key, value]) => [key, safeCsvCell(value)])));
    return '\uFEFF' + stringify(safe, { header: true, columns: compiled.schema.map((column) => ({ key: column.name, header: safeCsvCell(column.label) })) });
  });

  // One shared scan per kernel: concurrent requests await the same run, the first page caches it for a bounded time,
  // and later pages read that same cached list so their offsets stay valid.
  let validationCache: ValidationScan | null = null;
  let validationCacheGeneration = 0;
  let validationCacheTimer: ReturnType<typeof setTimeout> | undefined;
  let validationGeneration = 0;
  let validationInFlight: { registry: Kernel['registry']; promise: Promise<ValidationScan>; refresh?: Promise<ValidationScan> } | null = null;
  const dropValidationCache = () => {
    validationCache = null;
    clearTimeout(validationCacheTimer);
    validationCacheTimer = undefined;
  };
  app.addHook('onClose', async () => { dropValidationCache(); });
  const keepValidationCache = (scan: ValidationScan, generation: number) => {
    dropValidationCache();
    validationCache = scan;
    validationCacheGeneration = generation;
    // Free the list (it can hold 100,000 violations) even if nobody asks for the report again.
    validationCacheTimer = setTimeout(() => { if (validationCache === scan) dropValidationCache(); }, VALIDATION_SCAN_TTL_MS);
    validationCacheTimer.unref?.();
  };
  const startValidationScan = (registry: Kernel['registry']): Promise<ValidationScan> => {
    const generation = ++validationGeneration;
    const promise = scanDataValidation(kernel, registry).then((scan) => {
      // A scan that finishes after a newer one started, or after the registry changed, must not replace the cache.
      if (generation > validationCacheGeneration && scan.registry === kernel.registry) keepValidationCache(scan, generation);
      return scan;
    }).finally(() => {
      if (validationInFlight?.promise === promise) validationInFlight = null;
    });
    validationInFlight = { registry, promise };
    return promise;
  };
  const validationScan = (refresh: boolean, offset: number): Promise<ValidationScan> => {
    const registry = kernel.registry;
    // The cache is tied to one registry object; a new registry means the table set may differ.
    if (validationCache && validationCache.registry !== registry) dropValidationCache();
    if (validationInFlight && validationInFlight.registry !== registry) validationInFlight = null;
    if (validationCache && Date.now() - validationCache.completedAtMs >= VALIDATION_SCAN_TTL_MS) dropValidationCache();
    // Only the first page starts a scan. Later pages must read the list their offsets came from.
    if (offset > 0) {
      if (!validationCache) return Promise.reject(Object.assign(new Error('The data validation report has expired. Reload it from the first page.'), { statusCode: 409 }));
      return Promise.resolve(validationCache);
    }
    if (validationCache && !refresh) return Promise.resolve(validationCache);
    if (validationInFlight && !refresh) return validationInFlight.promise;
    // A refresh that arrives during a running scan may have been asked after that scan read some rows, so it runs again once that scan ends.
    if (validationInFlight) {
      // All refresh requests queued during this scan can share the next one.
      validationInFlight.refresh ??= validationInFlight.promise.catch(() => undefined).then(() => validationScan(true, 0));
      return validationInFlight.refresh;
    }
    return startValidationScan(registry);
  };

  app.get<{ Querystring: { offset?: string; refresh?: string; scanId?: string } }>('/api/system/data-validation-report', async (req) => {
    deps.requireAdmin(req);
    const offset = Math.max(0, Math.trunc(Number(req.query.offset) || 0));
    const scan = await validationScan(req.query.refresh === '1', offset);
    if (offset > 0 && req.query.scanId && req.query.scanId !== scan.scanId) {
      throw Object.assign(new Error('The report has changed. Reload it from the first page.'), { statusCode: 409 });
    }
    const violations = scan.violations.slice(offset, offset + VALIDATION_PAGE_SIZE);
    const next = offset + violations.length;
    return {
      count: scan.count,
      violations,
      nextOffset: next < scan.violations.length ? next : null,
      scanId: scan.scanId,
      scannedAt: scan.scannedAt,
      truncated: scan.count > scan.violations.length,
    };
  });

  app.get<{ Params: { name: string } }>('/api/charts/:name', (req) => {
    const chart = kernel.registry.getChart(req.params.name);
    const view = viewFor(chart.view);
    // Service tokens are deliberately limited to /api/views/* endpoints.
    const ctx = deps.userCtx(req);
    if (!ctx.policy.canChart(chart.name) || !ctx.policy.canView(view.name)) throw new SecurityError(`Access denied: chart '${chart.name}'`);
    for (const table of viewTables(view)) if (!ctx.policy.can(table, 'read')) throw new SecurityError(`Access denied: table '${table}'`);
    return chart;
  });

  app.get('/api/system/view-tokens', (req) => {
    deps.requireAdmin(req);
    const tokens = kernel.db.prepare('SELECT id,name,enabled,expiresAt,lastUsedAt,revokedAt,createdAt,createdBy FROM "FW_ViewToken" ORDER BY id DESC').all() as Array<Record<string, unknown> & { id: number }>;
    return { data: tokens.map((token) => ({ ...token, enabled: Boolean(token.enabled), views: (kernel.db.prepare('SELECT viewName FROM "FW_ViewTokenScope" WHERE tokenId=? ORDER BY viewName').all(token.id) as { viewName: string }[]).map((scope) => scope.viewName) })) };
  });

  app.post<{ Body: { name?: string; views?: string[]; expiresAt?: string | null } }>('/api/system/view-tokens', (req, reply) => {
    const actor = deps.requireAdmin(req);
    const name = String(req.body?.name ?? '').trim();
    const views = [...new Set((req.body?.views ?? []).map(String))];
    if (!name) throw new ValidationError('Token name is required');
    if (!views.length) throw new ValidationError('At least one View scope is required');
    for (const view of views) if (!kernel.registry.hasView(view)) throw new ValidationError(`Unknown view '${view}'`);
    const expiresAt = req.body?.expiresAt ? new Date(req.body.expiresAt) : null;
    if (expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now())) throw new ValidationError('Token expiry must be a valid future date');
    const secret = `emu_view_${randomBytes(32).toString('base64url')}`;
    const id = kernel.db.transaction(() => {
      const result = kernel.db.prepare(`INSERT INTO "FW_ViewToken" (createdAt,createdBy,modifiedAt,modifiedBy,name,tokenHash,enabled,expiresAt) VALUES (CURRENT_TIMESTAMP,?,CURRENT_TIMESTAMP,?,?,?,1,?)`)
        .run(actor, actor, name, hashToken(secret), expiresAt?.toISOString() ?? null);
      const tokenId = Number(result.lastInsertRowid);
      const insertScope = kernel.db.prepare(`INSERT INTO "FW_ViewTokenScope" (createdAt,createdBy,modifiedAt,modifiedBy,tokenId,viewName) VALUES (CURRENT_TIMESTAMP,?,CURRENT_TIMESTAMP,?,?,?)`);
      for (const view of views) insertScope.run(actor, actor, tokenId, view);
      return tokenId;
    })();
    reply.status(201);
    return { id, name, views, expiresAt: expiresAt?.toISOString() ?? null, token: secret };
  });

  app.post<{ Params: { id: string } }>('/api/system/view-tokens/:id/revoke', (req) => {
    const actor = deps.requireAdmin(req);
    const result = kernel.db.prepare(`UPDATE "FW_ViewToken" SET enabled=0,revokedAt=CURRENT_TIMESTAMP,modifiedAt=CURRENT_TIMESTAMP,modifiedBy=? WHERE id=? AND revokedAt IS NULL`).run(actor, Number(req.params.id));
    if (!result.changes) throw Object.assign(new Error('View token not found or already revoked'), { statusCode: 404 });
    return { ok: true };
  });
}
