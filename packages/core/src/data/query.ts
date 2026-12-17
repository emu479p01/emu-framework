import type { TableMeta } from '../metadata/types.js';
import { falseWhenUnsetBooleans, SYSTEM_FIELDS, storageField } from '../metadata/types.js';
import { ValidationError } from './hooks.js';
import type { FieldValue, Record } from './record.js';
import type { DataContext } from './context.js';

type Op = '=' | '!=' | '>' | '>=' | '<' | '<=' | 'LIKE' | 'IN';

interface Condition {
  field: string;
  op: Op;
  value: FieldValue | FieldValue[];
}

/** SQLite cannot bind JS booleans. */
function bindable(value: FieldValue): FieldValue {
  return typeof value === 'boolean' ? (value ? 1 : 0) : value;
}

/**
 * Fluent query builder over one table:
 *   ctx.select('Member').where('memberNo', '=', 'M-001').firstOnly()
 *   for (const loan of ctx.select('BookLoan').where('status', '=', LoanStatus.Open)) { ... }
 */
export class Query implements Iterable<Record> {
  private conditions: Condition[] = [];
  private orderings: { field: string; dir: 'ASC' | 'DESC' }[] = [];
  private anyLike?: { fields: string[]; value: string };
  private limitN?: number;
  private offsetN?: number;

  constructor(
    private readonly ctx: DataContext,
    private readonly table: TableMeta,
  ) {
    const scope = ctx.policy.rowScope?.(table.name);
    if (scope) this.conditions.push({ field: scope.field, op: '=', value: scope.value });
  }

  private assertField(name: string): void {
    const ok =
      (SYSTEM_FIELDS as readonly string[]).includes(name) ||
      this.table.fields.some((f) => f.name === name);
    if (!ok) throw new ValidationError(`Table '${this.table.name}' has no field '${name}'`);
  }

  private assertQueryable(name: string): void {
    this.assertField(name);
    if (this.table.fields.find((field) => field.name === name)?.encrypted) {
      throw new ValidationError(`${this.table.name}.${name}: encrypted fields cannot be filtered, searched, or sorted`);
    }
  }

  where(field: string, op: Op, value: FieldValue | FieldValue[]): this {
    this.assertQueryable(field);
    this.conditions.push({ field: storageField(field), op, value });
    return this;
  }

  /** Shorthand for equality conditions: .whereEq({ accountNum: 'C001' }) */
  whereEq(fields: { [field: string]: FieldValue }): this {
    for (const [field, value] of Object.entries(fields)) this.where(field, '=', value);
    return this;
  }

  /** Case-insensitive free-text search across metadata-defined fields. */
  search(fields: string[], value: string): this {
    for (const field of fields) this.assertQueryable(field);
    if (fields.length > 0 && value.trim()) this.anyLike = { fields: fields.map(storageField), value: `%${value.trim().replace(/[\\%_]/g, '\\$&')}%` };
    return this;
  }

  orderBy(field: string, dir: 'asc' | 'desc' = 'asc'): this {
    this.assertQueryable(field);
    this.orderings.push({ field: storageField(field), dir: dir.toUpperCase() as 'ASC' | 'DESC' });
    return this;
  }

  limit(n: number, offset = 0): this {
    // Negative or fractional values must never reach SQL: LIMIT -1 means "no limit" in SQLite.
    const whole = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0);
    this.limitN = whole(n);
    this.offsetN = whole(offset);
    return this;
  }

  private buildSql(selectExpr: string, options: { ordered?: boolean; paged?: boolean } = {}): { sql: string; params: FieldValue[] } {
    const params: FieldValue[] = [];
    let sql = `SELECT ${selectExpr} FROM "${this.table.name}"`;
    if (this.conditions.length > 0 || this.anyLike) {
      const clauses = this.conditions.map((c) => {
        // Booleans are stored as 0/1; an unset boolean (null) means false.
        const isBoolean = this.table.fields.some((f) => f.name === c.field && f.type === 'boolean');
        const bind = (value: FieldValue) => bindable(isBoolean && value === null && c.op !== 'LIKE' ? false : value);
        // Booleans inside a unique index keep NULL for unset; NULL still means false.
        const nullable = isBoolean && !falseWhenUnsetBooleans(this.table).some((f) => f.name === c.field);
        const scalar = c.op === 'IN' || c.op === 'LIKE' ? undefined : bind(c.value as FieldValue);
        if (nullable && ((c.op === '=' && scalar === 0) || (c.op === '!=' && scalar === 1))) {
          return `("${c.field}" IS NULL OR "${c.field}" = 0)`;
        }
        if (c.op === 'IN') {
          const arr = Array.isArray(c.value) ? c.value : [c.value];
          params.push(...arr.map(bind));
          return `"${c.field}" IN (${arr.map(() => '?').join(', ')})`;
        }
        params.push(bind(c.value as FieldValue));
        return c.op === 'LIKE' ? `"${c.field}" LIKE ? ESCAPE '\\'` : `"${c.field}" ${c.op} ?`;
      });
      if (this.anyLike) {
        clauses.push(`(${this.anyLike.fields.map((field) => `CAST("${field}" AS TEXT) LIKE ? ESCAPE '\\' COLLATE NOCASE`).join(' OR ')})`);
        params.push(...this.anyLike.fields.map(() => this.anyLike!.value));
      }
      sql += ` WHERE ${clauses.join(' AND ')}`;
    }
    if (options.ordered !== false && this.orderings.length > 0) {
      sql += ` ORDER BY ${this.orderings.map((o) => `"${o.field}" ${o.dir}`).join(', ')}`;
    }
    if (options.paged !== false && this.limitN !== undefined) {
      sql += ` LIMIT ${this.limitN} OFFSET ${this.offsetN ?? 0}`;
    }
    return { sql, params };
  }

  toArray(): Record[] {
    const { sql, params } = this.buildSql('*');
    return this.ctx._query(this.table, sql, params);
  }

  [Symbol.iterator](): Iterator<Record> {
    return this.toArray()[Symbol.iterator]();
  }

  /** firstOnly — returns the first match or null. */
  firstOnly(): Record | null {
    const prev = this.limitN;
    this.limitN = 1;
    const rows = this.toArray();
    this.limitN = prev;
    return rows[0] ?? null;
  }

  count(): number {
    this.ctx._assertRead(this.table);
    const { sql, params } = this.buildSql('COUNT(*) AS n');
    return this.ctx._scalar(sql, params) as number;
  }

  /**
   * True when more than `cap` rows match, i.e. the row at offset `cap` exists. One existence check that returns no
   * row data, so a capped export can be checked without hydrating the rows. Ordering is skipped (it cannot change
   * whether a row exists), and this query's own limit, offset and ordering are left as they were.
   */
  existsBeyond(cap: number): boolean {
    this.ctx._assertRead(this.table);
    const whole = Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : 0;
    const { sql, params } = this.buildSql('1', { ordered: false, paged: false });
    return this.ctx._scalar(`${sql} LIMIT 1 OFFSET ${whole}`, params) !== null;
  }
}
