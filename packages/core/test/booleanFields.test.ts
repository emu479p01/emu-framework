import { describe, expect, it } from 'vitest';
import { Kernel, type AnyMeta } from '../src/index.js';

const manifest = { kind: 'app', name: 'flags', models: [{ name: 'Core', layer: 'CUS' }] } as unknown as AnyMeta;
const table = (fields: unknown[] = [{ name: 'isPaid', type: 'boolean' }], extra: object = {}): AnyMeta => ({
  kind: 'table', name: 'FLAGS_Item', app: 'flags', model: 'Core', layer: 'CUS',
  fields: [{ name: 'label', type: 'string' }, ...fields], ...extra,
} as AnyMeta);

describe('boolean fields', () => {
  it('store false (0) when never set, in the row and in the record', () => {
    const kernel = new Kernel();
    expect(kernel.applyWebArtifacts([manifest, table()])).toEqual([]);
    const ctx = kernel.context();
    const unset = ctx.newRecord('FLAGS_Item').setMany({ label: 'unset' }).insert();
    expect(unset.get('isPaid')).toBe(0);
    const cleared = ctx.newRecord('FLAGS_Item').setMany({ label: 'cleared', isPaid: true }).insert();
    cleared.set('isPaid', null).update();
    expect(cleared.get('isPaid')).toBe(0);
    expect(kernel.db.prepare('SELECT label, isPaid FROM "FLAGS_Item" ORDER BY id').all())
      .toEqual([{ label: 'unset', isPaid: 0 }, { label: 'cleared', isPaid: 0 }]);
  });

  it('accept JS booleans and null in Query.where', () => {
    const kernel = new Kernel();
    expect(kernel.applyWebArtifacts([manifest, table()])).toEqual([]);
    const ctx = kernel.context();
    ctx.newRecord('FLAGS_Item').setMany({ label: 'paid', isPaid: true }).insert();
    ctx.newRecord('FLAGS_Item').setMany({ label: 'unpaid', isPaid: false }).insert();
    ctx.newRecord('FLAGS_Item').setMany({ label: 'unset' }).insert();
    const labels = (query: ReturnType<typeof ctx.select>) => query.toArray().map((row) => row.f.label).sort();
    expect(labels(ctx.select('FLAGS_Item').where('isPaid', '=', false))).toEqual(['unpaid', 'unset']);
    expect(labels(ctx.select('FLAGS_Item').where('isPaid', '=', true))).toEqual(['paid']);
    expect(labels(ctx.select('FLAGS_Item').where('isPaid', '=', 0))).toEqual(['unpaid', 'unset']);
    expect(labels(ctx.select('FLAGS_Item').where('isPaid', '=', null))).toEqual(['unpaid', 'unset']);
    expect(labels(ctx.select('FLAGS_Item').where('isPaid', '!=', true))).toEqual(['unpaid', 'unset']);
    expect(labels(ctx.select('FLAGS_Item').where('isPaid', 'IN', [false]))).toEqual(['unpaid', 'unset']);
  });

  it('backfill legacy NULLs on sync, and new columns start at the field default', () => {
    const kernel = new Kernel();
    expect(kernel.applyWebArtifacts([manifest, table([])])).toEqual([]);
    kernel.context().newRecord('FLAGS_Item').setMany({ label: 'old' }).insert();
    expect(kernel.applyWebArtifacts([manifest, table([{ name: 'isPaid', type: 'boolean' }, { name: 'active', type: 'boolean', default: true }])])).toEqual([]);
    expect(kernel.db.prepare('SELECT isPaid, active FROM "FLAGS_Item"').get()).toEqual({ isPaid: 0, active: 1 });
    kernel.db.prepare('UPDATE "FLAGS_Item" SET isPaid = NULL').run();
    kernel.sync();
    expect(kernel.db.prepare('SELECT isPaid FROM "FLAGS_Item"').get()).toEqual({ isPaid: 0 });
  });

  it('keep NULL for a boolean inside a unique index', () => {
    const kernel = new Kernel();
    const unique = table([{ name: 'isDefault', type: 'boolean' }], { indexes: [{ name: 'OneDefault', fields: ['label', 'isDefault'], unique: true }] });
    expect(kernel.applyWebArtifacts([manifest, unique])).toEqual([]);
    const ctx = kernel.context();
    ctx.newRecord('FLAGS_Item').setMany({ label: 'x' }).insert();
    ctx.newRecord('FLAGS_Item').setMany({ label: 'x' }).insert();
    expect(() => kernel.sync()).not.toThrow();
    expect(kernel.db.prepare('SELECT isDefault FROM "FLAGS_Item"').all()).toEqual([{ isDefault: null }, { isDefault: null }]);
    ctx.newRecord('FLAGS_Item').setMany({ label: 'y', isDefault: true }).insert();
    const labels = (query: ReturnType<typeof ctx.select>) => query.toArray().map((row) => row.f.label).sort();
    expect(labels(ctx.select('FLAGS_Item').where('isDefault', '=', false))).toEqual(['x', 'x']);
    expect(labels(ctx.select('FLAGS_Item').where('isDefault', '!=', true))).toEqual(['x', 'x']);
    expect(labels(ctx.select('FLAGS_Item').where('isDefault', '=', true))).toEqual(['y']);
  });
});
