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
    syncTable(db, table, result, options.deferIndexDrops === true);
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
  const forget = db.prepare('DELETE FROM "FW_ManagedIndex" WHERE tableName=? AND indexName=?');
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
    if (declared.has(indexName)) continue;
    try {
      const owned = indexName.startsWith(`${table.name}_`) && definitionOf(indexName) === definition;
      db.transaction(() => {
        if (owned) db.exec(`DROP INDEX ${quote(indexName)}`);
        forget.run(table.name, indexName);
      })();
      if (owned) result.droppedIndexes.push(indexName);
    } catch (err) {
      result.indexErrors.push({ table: table.name, name: indexName, error: err instanceof Error ? err.message : String(err) });
    }
  }
}
