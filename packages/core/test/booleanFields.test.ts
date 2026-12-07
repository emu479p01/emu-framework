import { describe, expect, it } from 'vitest';
import { Kernel, type AnyMeta } from '../src/index.js';

const manifest = { kind: 'app', name: 'flags', models: [{ name: 'Core', layer: 'CUS' }] } as unknown as AnyMeta;
const table = (withFlag: boolean): AnyMeta => ({
  kind: 'table', name: 'FLAGS_Item', app: 'flags', model: 'Core', layer: 'CUS',
  fields: [{ name: 'label', type: 'string' }, ...(withFlag ? [{ name: 'isPaid', type: 'boolean' }] : [])],
} as AnyMeta);

describe('boolean fields', () => {
  it('store 0 instead of NULL when never set, on insert and update', () => {
    const kernel = new Kernel();
    expect(kernel.applyWebArtifacts([manifest, table(true)])).toEqual([]);
    const ctx = kernel.context();
    const unset = ctx.newRecord('FLAGS_Item').setMany({ label: 'unset' }).insert();
    const cleared = ctx.newRecord('FLAGS_Item').setMany({ label: 'cleared', isPaid: true }).insert();
    cleared.set('isPaid', null).update();
    const raw = kernel.db.prepare('SELECT label, isPaid FROM "FLAGS_Item" ORDER BY id').all();
    expect(raw).toEqual([{ label: 'unset', isPaid: 0 }, { label: 'cleared', isPaid: 0 }]);
  });

  it('accept JS booleans in Query.where and treat legacy NULL as false', () => {
    const kernel = new Kernel();
    expect(kernel.applyWebArtifacts([manifest, table(true)])).toEqual([]);
    const ctx = kernel.context();
    ctx.newRecord('FLAGS_Item').setMany({ label: 'paid', isPaid: true }).insert();
    ctx.newRecord('FLAGS_Item').setMany({ label: 'unpaid', isPaid: false }).insert();
    ctx.newRecord('FLAGS_Item').setMany({ label: 'legacy', isPaid: true }).insert();
    kernel.db.prepare(`UPDATE "FLAGS_Item" SET isPaid = NULL WHERE label = 'legacy'`).run();
    const labels = (query: ReturnType<typeof ctx.select>) => query.toArray().map((row) => row.f.label).sort();
    expect(labels(ctx.select('FLAGS_Item').where('isPaid', '=', false))).toEqual(['legacy', 'unpaid']);
    expect(labels(ctx.select('FLAGS_Item').where('isPaid', '=', true))).toEqual(['paid']);
    expect(labels(ctx.select('FLAGS_Item').where('isPaid', '=', 0))).toEqual(['legacy', 'unpaid']);
    expect(labels(ctx.select('FLAGS_Item').where('isPaid', '!=', true))).toEqual(['legacy', 'unpaid']);
    expect(labels(ctx.select('FLAGS_Item').where('isPaid', 'IN', [false]))).toEqual(['legacy', 'unpaid']);
  });

  it('backfills NULL to 0 when a boolean column is added to existing rows', () => {
    const kernel = new Kernel();
    expect(kernel.applyWebArtifacts([manifest, table(false)])).toEqual([]);
    kernel.context().newRecord('FLAGS_Item').setMany({ label: 'old' }).insert();
    expect(kernel.applyWebArtifacts([manifest, table(true)])).toEqual([]);
    expect(kernel.db.prepare('SELECT isPaid FROM "FLAGS_Item"').get()).toEqual({ isPaid: 0 });
  });
});
