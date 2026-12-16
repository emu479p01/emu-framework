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
  db.exec(`CREATE TABLE IF NOT EXISTS "FW_ManagedIndex" (tableName TEXT NOT NULL, indexName TEXT NOT NULL, PRIMARY KEY (tableName, indexName))`);
  for (const table of registry.allTables()) {
    if (options.onlyTable && table.name !== options.onlyTable) continue;
    syncTable(db, table, result);
  }
  return result;
}

function syncTable(db: Database, table: TableMeta, result: SyncResult): void {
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

  syncIndexes(db, table, result);
}

const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

function syncIndexes(db: Database, table: TableMeta, result: SyncResult): void {
  const declared = new Set<string>();
  for (const idx of table.indexes ?? []) {
    const name = `${table.name}_${idx.name}`;
    declared.add(name);
    const prior = db.prepare(`PRAGMA index_list(${quote(table.name)})`).all() as { name: string; unique: number; origin: string; partial: number }[];
    const existing = prior.find((row) => row.name === name);
    const actualColumns = existing
      ? (db.prepare(`PRAGMA index_info(${quote(name)})`).all() as { name: string | null; seqno: number }[]).sort((a, b) => a.seqno - b.seqno).map((c) => c.name)
      : [];
    const matches = !!existing && existing.unique === Number(!!idx.unique) && existing.partial === 0 && JSON.stringify(actualColumns) === JSON.stringify(idx.fields);
    const owned = !!db.prepare(`SELECT 1 FROM "FW_ManagedIndex" WHERE tableName = ? AND indexName = ?`).get(table.name, name);
    if (!matches) {
      try {
        if (existing && !owned) throw new Error(`index ${name} exists but is not framework-managed`);
        db.exec('SAVEPOINT sync_managed_index');
        if (existing) db.exec(`DROP INDEX ${quote(name)}`);
        db.exec(`CREATE ${idx.unique ? 'UNIQUE ' : ''}INDEX ${quote(name)} ON ${quote(table.name)} (${idx.fields.map(quote).join(', ')})`);
        db.exec('RELEASE sync_managed_index');
        if (existing) result.changedIndexes.push(name);
      } catch (err) {
        try { db.exec('ROLLBACK TO sync_managed_index'); db.exec('RELEASE sync_managed_index'); } catch { /* enclosing transaction may already have rolled back */ }
        result.indexErrors.push({ table: table.name, name, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
    }
    if (matches || !existing || owned) {
      db.prepare(`INSERT OR IGNORE INTO "FW_ManagedIndex" (tableName, indexName) VALUES (?, ?)`).run(table.name, name);
    }
  }

  const managed = db.prepare(`SELECT indexName FROM "FW_ManagedIndex" WHERE tableName = ?`).all(table.name) as { indexName: string }[];
  for (const { indexName } of managed) {
    if (declared.has(indexName)) continue;
    const row = (db.prepare(`PRAGMA index_list(${quote(table.name)})`).all() as { name: string; origin: string; partial: number }[]).find((item) => item.name === indexName);
    if (!row || row.origin !== 'c' || row.partial !== 0 || !indexName.startsWith(`${table.name}_`)) continue;
    try {
      db.exec(`DROP INDEX ${quote(indexName)}`);
      db.prepare(`DELETE FROM "FW_ManagedIndex" WHERE tableName = ? AND indexName = ?`).run(table.name, indexName);
      result.droppedIndexes.push(indexName);
    } catch (err) {
      result.indexErrors.push({ table: table.name, name: indexName, error: err instanceof Error ? err.message : String(err) });
    }
  }
}
