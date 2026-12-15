import type { Database } from 'better-sqlite3';
import type { MetadataRegistry } from '../metadata/registry.js';
import { falseWhenUnsetBooleans, type TableMeta } from '../metadata/types.js';
import { EventBus } from './events.js';
import { HookRegistry, ValidationError, assertSynchronous } from './hooks.js';
import { Record, type FieldValue } from './record.js';
import { Query } from './query.js';
import { allowAll, SecurityError, type SecurityPolicy } from '../security/policy.js';
import type { FieldEncryption } from '../security/fieldEncryption.js';

export interface SessionInfo {
  user: string;
}

/**
 * The data kernel: every read/write goes through here so hooks, events and
 * (later) security always apply, regardless of caller (REST, script, test).
 */
export class DataContext {
  readonly events: EventBus;
  readonly hooks: HookRegistry;
  private ttsLevel = 0;
  private deleting = new Set<string>();
  private writeGuards = new Set<() => void>();
  guardWrite(guard: () => void): void { guard(); if (this.ttsLevel > 0) this.writeGuards.add(guard); }

  constructor(
    private readonly db: Database,
    readonly registry: MetadataRegistry,
    readonly session: SessionInfo = { user: 'system' },
    events?: EventBus,
    hooks?: HookRegistry,
    readonly policy: SecurityPolicy = allowAll,
    private readonly fieldEncryption?: FieldEncryption,
    private readonly assertWritable?: (table: string) => void,
  ) {
    // events/hooks are usually shared kernel-wide so app logic registered at
    // boot applies to every request context
    this.events = events ?? new EventBus();
    this.hooks = hooks ?? new HookRegistry();
  }

  newRecord(tableName: string, initial: { [field: string]: FieldValue } = {}): Record {
    const table = this.registry.getTable(tableName);
    const rec = new Record(this, table);
    for (const field of table.fields) {
      if (field.default !== undefined) rec.set(field.name, field.default as FieldValue);
    }
    rec.setMany(initial);
    for (const hooks of this.hooks.for(tableName)) {
      assertSynchronous(hooks.initValue?.(rec, this), tableName + '.initValue');
    }
    return rec;
  }

  select(tableName: string): Query {
    return new Query(this, this.registry.getTable(tableName));
  }

  find(tableName: string, id: number): Record | null {
    return this.select(tableName).where('id', '=', id).firstOnly();
  }

  /**
   * Transaction begin/commit. Nested calls use savepoints; any throw rolls back.
   */
  tts<T>(fn: () => T): T {
    const savepoint = `tts_${this.ttsLevel}`;
    const ownsTransaction = this.ttsLevel === 0 && !this.db.inTransaction;
    if (ownsTransaction) {
      this.db.exec('BEGIN');
    } else {
      this.db.exec(`SAVEPOINT ${savepoint}`);
    }
    this.ttsLevel++;
    try {
      const result = fn();
      assertSynchronous(result, 'Transaction');
      if (this.ttsLevel === 1) for (const guard of this.writeGuards) guard();
      if (ownsTransaction) {
        this.db.exec('COMMIT');
      } else {
        this.db.exec(`RELEASE ${savepoint}`);
      }
      this.ttsLevel--;
      if (this.ttsLevel === 0) this.writeGuards.clear();
      return result;
    } catch (err) {
      this.ttsLevel--;
      if (ownsTransaction) {
        this.db.exec('ROLLBACK');
      } else {
        this.db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      }
      if (this.ttsLevel === 0) this.writeGuards.clear();
      throw err;
    }
  }

  // ---- internal write path (called by Record) ----

  private assertAllowed(table: string, op: 'read' | 'create' | 'update' | 'delete'): void {
    if (op !== 'read' && this.assertWritable) this.guardWrite(() => this.assertWritable!(table));
    if (!this.policy.can(table, op)) {
      throw new SecurityError(`Access denied: ${op} on '${table}' (user '${this.session.user}')`);
    }
  }

  private validateWrite(table: TableMeta, rec: Record): void {
    const changed = rec._changedFields();
    for (const f of table.fields) {
      if (!changed.has(f.name)) continue;
      const value = rec.get(f.name);
      if (f.mandatory && (rec.get(f.name) === null || rec.get(f.name) === '')) {
        throw new ValidationError(`${table.name}.${f.name} is mandatory`);
      }
      if (value !== null) {
        if ((f.type === 'int' || f.type === 'real' || f.type === 'enum' || f.type === 'reference') && typeof value !== 'number') {
          throw new ValidationError(`${table.name}.${f.name} expects ${f.type === 'reference' ? 'a numeric record id' : 'a number'}; received '${String(value)}'`);
        }
        if ((f.type === 'string' || f.type === 'date' || f.type === 'datetime') && typeof value !== 'string') {
          throw new ValidationError(`${table.name}.${f.name} expects text; received ${typeof value}`);
        }
        if ((f.type === 'int' && !Number.isInteger(value)) || ((f.type === 'real' || f.type === 'enum' || f.type === 'reference') && !Number.isFinite(value))) {
          throw new ValidationError(`${table.name}.${f.name} expects a valid ${f.type}`);
        }
        if (f.maxLength !== undefined && typeof value === 'string' && value.length > f.maxLength) {
          throw new ValidationError(`${table.name}.${f.name} exceeds maximum length ${f.maxLength}`);
        }
        if (f.type === 'enum' && f.enumName && !this.registry.getEnum(f.enumName).values.some((entry) => entry.value === value)) {
          throw new ValidationError(`${table.name}.${f.name} has an invalid enum value`);
        }
        if (f.type === 'reference' && f.reference && !this.db.prepare(`SELECT 1 FROM "${f.reference.table}" WHERE id=?`).get(value)) {
          throw new ValidationError(`${table.name}.${f.name} references a missing record`);
        }
      }
    }
    this.events.emit(table.name, 'onValidating', rec, this);
    for (const hooks of this.hooks.for(table.name)) {
      const result = hooks.validateWrite?.(rec, this);
      assertSynchronous(result, table.name + '.validateWrite');
      if (result === false) {
        throw new ValidationError(`${table.name}: validateWrite failed`);
      }
    }
  }

  _insert(rec: Record): void {
    if (this.ttsLevel === 0) { this.tts(() => this._insert(rec)); return; }
    const table = rec.table;
    if (rec.id !== null) throw new ValidationError(`${table.name}: record already inserted`);
    this.assertAllowed(table.name, 'create');
    this.validateWrite(table, rec);
    this.events.emit(table.name, 'onInserting', rec, this);

    defaultUnsetBooleans(table, rec);
    const now = new Date().toISOString();
    rec.set('createdAt', now).set('createdBy', this.session.user);
    rec.set('modifiedAt', now).set('modifiedBy', this.session.user);

    const cols = ['createdAt', 'createdBy', 'modifiedAt', 'modifiedBy', ...table.fields.map((f) => f.name)];
    const sql = `INSERT INTO "${table.name}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
    const info = this.db.prepare(sql).run(...cols.map((c) => this.storageValue(table, c, rec.get(c))));
    rec.set('id', Number(info.lastInsertRowid));

    this.events.emit(table.name, 'onInserted', rec, this);
    rec._markClean();
  }

  _update(rec: Record): void {
    if (this.ttsLevel === 0) { this.tts(() => this._update(rec)); return; }
    const table = rec.table;
    if (rec.id === null) throw new ValidationError(`${table.name}: cannot update unsaved record`);
    this.assertAllowed(table.name, 'update');
    const originalAudit = this.db.prepare(`SELECT createdAt,createdBy FROM "${table.name}" WHERE id=?`).get(rec.id) as { createdAt: string | null; createdBy: string | null } | undefined;
    if (!originalAudit) throw new ValidationError(`${table.name}: record ${rec.id} no longer exists`);
    this.validateWrite(table, rec);
    this.events.emit(table.name, 'onUpdating', rec, this);

    rec.set('createdAt', originalAudit.createdAt).set('createdBy', originalAudit.createdBy);
    rec.set('modifiedAt', new Date().toISOString()).set('modifiedBy', this.session.user);
    defaultUnsetBooleans(table, rec);

    const cols = ['modifiedAt', 'modifiedBy', ...table.fields.map((f) => f.name)];
    const sql = `UPDATE "${table.name}" SET ${cols.map((c) => `"${c}" = ?`).join(', ')} WHERE id = ?`;
    const result = this.db.prepare(sql).run(...cols.map((c) => this.storageValue(table, c, rec.get(c))), rec.id);
    if (result.changes === 0) throw new ValidationError(`${table.name}: record ${rec.id} no longer exists`);

    this.events.emit(table.name, 'onUpdated', rec, this);
    rec._markClean();
  }

  _delete(rec: Record): void {
    if (this.ttsLevel === 0) {
      this.tts(() => this.deleteWithinTransaction(rec));
      return;
    }
    this.deleteWithinTransaction(rec);
  }

  private deleteWithinTransaction(rec: Record): void {
    const table = rec.table;
    if (rec.id === null) throw new ValidationError(`${table.name}: cannot delete unsaved record`);
    this.assertAllowed(table.name, 'delete');
    const deleteKey = `${table.name}:${rec.id}`;
    if (this.deleting.has(deleteKey)) return;
    this.deleting.add(deleteKey);
    try {
      for (const childTable of this.registry.allTables()) {
        for (const field of childTable.fields) {
          if (field.type !== 'reference' || field.reference?.table !== table.name) continue;
          // Relation discovery is an internal integrity check and must not require read
          // permission on every possible child table. Any resulting update/delete still
          // passes through that table's normal write policy below.
          const childRows = this.db.prepare(`SELECT * FROM "${childTable.name}" WHERE "${field.name}" = ?`).all(rec.id) as { [column: string]: unknown }[];
          const children = childRows.map((row) => new Record(this, childTable)._hydrate(row));
          if (children.length === 0) continue;
          const behavior = field.reference.onDelete ?? 'restrict';
          if (behavior === 'restrict') {
            throw new ValidationError(`Cannot delete ${table.name} ${rec.id}: ${children.length} record(s) in ${childTable.name}.${field.name} still reference it`);
          }
          if (behavior === 'setNull') {
            if (field.mandatory) throw new ValidationError(`${childTable.name}.${field.name}: mandatory references cannot use onDelete 'setNull'`);
            for (const child of children) child.set(field.name, null).update();
          } else {
            for (const child of children) child.delete();
          }
        }
      }
    for (const hooks of this.hooks.for(table.name)) {
      const result = hooks.validateDelete?.(rec, this);
      assertSynchronous(result, table.name + '.validateDelete');
      if (result === false) {
        throw new ValidationError(`${table.name}: validateDelete failed`);
      }
    }
    this.events.emit(table.name, 'onDeleting', rec, this);
    this.db.prepare(`DELETE FROM "${table.name}" WHERE id = ?`).run(rec.id);
    this.events.emit(table.name, 'onDeleted', rec, this);
    } finally {
      this.deleting.delete(deleteKey);
    }
  }

  // ---- internal read path (called by Query) ----

  _query(table: TableMeta, sql: string, params: FieldValue[]): Record[] {
    this.assertAllowed(table.name, 'read');
    const rows = this.db.prepare(sql).all(...params) as { [column: string]: unknown }[];
    return rows.map((row) => {
      if (this.fieldEncryption) {
        for (const field of table.fields) {
          const value = row[field.name];
          if (field.encrypted && typeof value === 'string' && this.fieldEncryption.isEncrypted(value)) row[field.name] = this.fieldEncryption.decrypt(value);
        }
      }
      return new Record(this, table)._hydrate(row);
    });
  }

  _assertRead(table: TableMeta): void {
    this.assertAllowed(table.name, 'read');
  }

  _scalar(sql: string, params: FieldValue[]): unknown {
    const row = this.db.prepare(sql).get(...params) as { [column: string]: unknown } | undefined;
    return row ? Object.values(row)[0] : null;
  }

  private storageValue(table: TableMeta, column: string, value: FieldValue): string | number | null {
    const field = table.fields.find((candidate) => candidate.name === column);
    if (field?.encrypted && typeof value === 'string') {
      if (!this.fieldEncryption) throw new ValidationError(`${table.name}.${field.name}: encryption is not configured`);
      return this.fieldEncryption.encrypt(value);
    }
    return normalize(value);
  }
}

/** An unset boolean is false: store 0 and keep the record in step with the row. */
function defaultUnsetBooleans(table: TableMeta, rec: Record): void {
  for (const field of falseWhenUnsetBooleans(table)) if (rec.get(field.name) === null || rec.get(field.name) === undefined) rec.set(field.name, 0);
}

/** SQLite cannot bind booleans — store as 0/1. */
function normalize(v: FieldValue): string | number | null {
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}
