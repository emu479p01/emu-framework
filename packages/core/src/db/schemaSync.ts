import type { Database } from 'better-sqlite3';
import { falseWhenUnsetBooleans, SYSTEM_FIELD_ALIASES } from '../metadata/types.js';
import type { FieldMeta, TableMeta } from '../metadata/types.js';
import type { MetadataRegistry } from '../metadata/registry.js';

/**
 * Frappe-style additive schema sync: CREATE missing tables, ADD missing columns.
 * Never drops or alters existing columns — safe to run on every boot.
 */

function sqlType(field: FieldMeta): string {
  switch (field.type) {
    case 'int':
    case 'boolean':
    case 'enum':
    case 'reference':
      return 'INTEGER';
    case 'real':
      return 'REAL';
    case 'string':
    case 'date':
    case 'datetime':
      return 'TEXT';
  }
}

/** A boolean column added to existing rows starts at the field's default (false unless set). */
function columnDefault(table: TableMeta, field: FieldMeta): string {
  if (!falseWhenUnsetBooleans(table).includes(field)) return '';
  return ` DEFAULT ${field.default === true || field.default === 1 ? 1 : 0}`;
}

const SYSTEM_COLUMNS_SQL = [
  'id INTEGER PRIMARY KEY AUTOINCREMENT',
  'createdAt TEXT',
  'createdBy TEXT',
  'modifiedAt TEXT',
  'modifiedBy TEXT',
];

export interface SyncResult {
  createdTables: string[];
  addedColumns: string[]; // "Table.column"
  changedIndexes: string[];
  droppedIndexes: string[];
  indexErrors: { table: string; name: string; error: string }[];
}

export interface SyncOptions {
  /** Only sync this specific table (e.g. FW_WebArtifact for designer.db). */
  onlyTable?: string;
  /** Keep managed indexes absent from this registry until all artifact sources load. */
  deferIndexDrops?: boolean;
  /** Tables whose definition is incomplete (a failed artifact): keep their managed indexes. */
  protectedTables?: ReadonlySet<string>;
}

/** An unset boolean is false: replace NULLs left by older writes, raw restores or new columns with 0. */
export function backfillUnsetBooleans(db: Database, table: TableMeta): void {
  const booleans = falseWhenUnsetBooleans(table).map((f) => `"${f.name}"`);
  if (!booleans.length) return;
  db.prepare(`UPDATE "${table.name}" SET ${booleans.map((c) => `${c} = COALESCE(${c}, 0)`).join(', ')} WHERE ${booleans.map((c) => `${c} IS NULL`).join(' OR ')}`).run();
}

export function syncSchema(db: Database, registry: MetadataRegistry, options: SyncOptions = {}): SyncResult {
  // Preflight the entire registry before making any schema changes.
  for (const table of registry.allTables()) {
    if (options.onlyTable && table.name !== options.onlyTable) continue;
    const columns = db.prepare(`PRAGMA table_info("${table.name}")`).all() as { name: string }[];
    const collisions = columns.filter(column => Object.keys(SYSTEM_FIELD_ALIASES).some(alias => alias.toLowerCase() === column.name.toLowerCase()));
    if (collisions.length) throw new Error(table.name + ': reserved audit aliases collide with stored columns: ' + collisions.map(c => c.name).join(', '));
  }
  const result: SyncResult = { createdTables: [], addedColumns: [], changedIndexes: [], droppedIndexes: [], indexErrors: [] };
  db.exec(`CREATE TABLE IF NOT EXISTS "FW_ManagedIndex" (tableName TEXT NOT NULL, indexName TEXT NOT NULL, definition TEXT NOT NULL, PRIMARY KEY (tableName, indexName))`);
  for (const table of registry.allTables()) {
    if (options.onlyTable && table.name !== options.onlyTable) continue;
    syncTable(db, table, result, options.deferIndexDrops === true || options.protectedTables?.has(table.name) === true);
  }
  return result;
}

function syncTable(db: Database, table: TableMeta, result: SyncResult, deferIndexDrops: boolean): void {
  const exists = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table.name);

  if (!exists) {
    const cols = [
      ...SYSTEM_COLUMNS_SQL,
      ...table.fields.map((f) => `"${f.name}" ${sqlType(f)}`),
    ];
    db.exec(`CREATE TABLE "${table.name}" (${cols.join(', ')})`);
    result.createdTables.push(table.name);
  } else {
    const existing = new Set(
      (db.prepare(`PRAGMA table_info("${table.name}")`).all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
    for (const definition of SYSTEM_COLUMNS_SQL.slice(1)) {
      const name = definition.split(' ')[0]!;
      if (!existing.has(name)) { db.exec(`ALTER TABLE "${table.name}" ADD COLUMN ${definition}`); result.addedColumns.push(table.name + '.' + name); }
    }
    for (const f of table.fields) {
      if (!existing.has(f.name)) {
        db.exec(`ALTER TABLE "${table.name}" ADD COLUMN "${f.name}" ${sqlType(f)}${columnDefault(table, f)}`);
        result.addedColumns.push(`${table.name}.${f.name}`);
      }
    }
    backfillUnsetBooleans(db, table);
  }

  syncIndexes(db, table, result, deferIndexDrops);
}

const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

// Before 1.4.6 SQLite retained the exact generated DDL except for IF NOT EXISTS.
// Only recognize a declared name and the precise simple column list emitted then.
function isLegacyIndex(db: Database, table: string, name: string, sql: string): boolean {
  const columns = db.prepare(`PRAGMA index_info(${quote(name)})`).all() as { name: string | null }[];
  if (!columns.length || columns.some(column => column.name === null)) return false;
  const body = `INDEX ${quote(name)} ON ${quote(table)} (${columns.map(column => quote(column.name!)).join(', ')})`;
  return sql === `CREATE ${body}` || sql === `CREATE UNIQUE ${body}`;
}

function syncIndexes(db: Database, table: TableMeta, result: SyncResult, deferIndexDrops: boolean): void {
  const declared = new Set<string>();
  const managed = db.prepare('SELECT indexName, definition FROM "FW_ManagedIndex" WHERE tableName = ?')
    .all(table.name) as { indexName: string; definition: string }[];
  const prior = new Map(managed.map(row => [row.indexName, row.definition]));
  const lookup = db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND tbl_name=? AND name=?");
  const definitionOf = (name: string) => (lookup.get(table.name, name) as { sql: string | null } | undefined)?.sql;
  const remember = db.prepare('INSERT OR REPLACE INTO "FW_ManagedIndex" (tableName,indexName,definition) VALUES (?,?,?)');

  for (const idx of table.indexes ?? []) {
    const name = `${table.name}_${idx.name}`;
    declared.add(name);
    const definition = `CREATE ${idx.unique ? 'UNIQUE ' : ''}INDEX ${quote(name)} ON ${quote(table.name)} (${idx.fields.map(quote).join(', ')})`;
    const existing = definitionOf(name);
    // SQLite omits IF NOT EXISTS from the stored SQL of pre-1.4.6 framework indexes.
    // An index recreated manually with different SQL no longer belongs to us.
    if (existing === definition) {
      if (prior.get(name) !== definition) remember.run(table.name, name, definition);
      continue;
    }
    try {
      if (existing && !prior.has(name) && isLegacyIndex(db, table.name, name, existing)) {
        // Retain ownership of the old definition even if a new unique constraint fails.
        remember.run(table.name, name, existing);
        prior.set(name, existing);
      }
      if (existing !== undefined && existing !== prior.get(name)) {
        throw new Error(`index ${name} exists but is not framework-managed`);
      }
      db.transaction(() => {
        if (existing) db.exec(`DROP INDEX ${quote(name)}`);
        db.exec(definition);
        remember.run(table.name, name, definition);
      })();
      if (existing) result.changedIndexes.push(name);
    } catch (err) {
      result.indexErrors.push({ table: table.name, name, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (deferIndexDrops) return;
  for (const { indexName, definition } of managed) {
    if (!declared.has(indexName)) dropManagedIndex(db, { tableName: table.name, indexName, definition }, result);
  }
}

interface ManagedIndex { tableName: string; indexName: string; definition: string }

/** Drop a stale managed index if it is still ours; either way release the ownership record. */
function dropManagedIndex(db: Database, { tableName, indexName, definition }: ManagedIndex, result: Pick<SyncResult, 'droppedIndexes' | 'indexErrors'>): void {
  try {
    const owned = db.transaction(() => {
      // The retry scan can precede this write lock. Recheck both the tracking row
      // and the physical index before removing anything another connection changed.
      const tracked = db.prepare('SELECT 1 FROM "FW_ManagedIndex" WHERE tableName=? AND indexName=? AND definition=?')
        .get(tableName, indexName, definition);
      if (!tracked) return false;
      const current = db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND tbl_name=? AND name=?")
        .get(tableName, indexName) as { sql: string | null } | undefined;
      const matches = indexName.startsWith(`${tableName}_`) && current?.sql === definition;
      if (matches) db.exec(`DROP INDEX ${quote(indexName)}`);
      db.prepare('DELETE FROM "FW_ManagedIndex" WHERE tableName=? AND indexName=?').run(tableName, indexName);
      return matches;
    }).immediate();
    if (owned) result.droppedIndexes.push(indexName);
  } catch (err) {
    result.indexErrors.push({ table: tableName, name: indexName, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Retry the index drops an earlier partial apply deferred, without resyncing any table:
 * one scan of FW_ManagedIndex. Tables absent from the registry keep their indexes.
 * `blocked` is only consulted when something is actually stale.
 */
export function dropStaleIndexes(db: Database, registry: MetadataRegistry, protectedTables: ReadonlySet<string>, blocked: () => boolean): Pick<SyncResult, 'droppedIndexes' | 'indexErrors'> {
  const result: Pick<SyncResult, 'droppedIndexes' | 'indexErrors'> = { droppedIndexes: [], indexErrors: [] };
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='FW_ManagedIndex'").get()) return result;
  const declared = new Map(registry.allTables().map(table => [table.name, new Set((table.indexes ?? []).map(idx => `${table.name}_${idx.name}`))]));
  const stale = (db.prepare('SELECT tableName, indexName, definition FROM "FW_ManagedIndex"').all() as ManagedIndex[])
    .filter(row => !protectedTables.has(row.tableName) && declared.get(row.tableName)?.has(row.indexName) === false);
  if (!stale.length || blocked()) return result;
  for (const row of stale) dropManagedIndex(db, row, result);
  return result;
}
