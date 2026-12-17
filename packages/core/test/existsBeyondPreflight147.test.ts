import { describe, expect, it, vi } from 'vitest';
import { Kernel, allowAll, type AnyMeta } from '../src/index.js';
import type { SecurityPolicy } from '../src/security/policy.js';

function setup(policy?: SecurityPolicy) {
  const kernel = new Kernel();
  expect(kernel.applyWebArtifacts([
    { kind: 'app', name: 'exb', models: [{ name: 'Core', layer: 'CUS' }] } as unknown as AnyMeta,
    { kind: 'table', name: 'EXB_Item', app: 'exb', model: 'Core', layer: 'CUS', fields: [{ name: 'label', type: 'string' }, { name: 'grp', type: 'string' }] } as AnyMeta,
  ])).toEqual([]);
  const ctx = kernel.context({ user: 'tester' }, policy ?? allowAll);
  // Five rows in total: three in group A, two in group B.
  const admin = kernel.context();
  for (const [label, grp] of [['a1', 'A'], ['a2', 'A'], ['a3', 'A'], ['b1', 'B'], ['b2', 'B']] as const) {
    admin.newRecord('EXB_Item').setMany({ label, grp }).insert();
  }
  return { kernel, ctx };
}

describe('Query.existsBeyond(cap) preflight probe', () => {
  it('is true only when more than cap rows match (boundaries)', () => {
    const { ctx } = setup();
    expect(ctx.select('EXB_Item').existsBeyond(0)).toBe(true);
    expect(ctx.select('EXB_Item').existsBeyond(4)).toBe(true);
    expect(ctx.select('EXB_Item').existsBeyond(5)).toBe(false);
    expect(ctx.select('EXB_Item').existsBeyond(6)).toBe(false);
  });

  it('treats a negative, fractional or non-finite cap like limit() does', () => {
    const { ctx } = setup();
    expect(ctx.select('EXB_Item').existsBeyond(-3)).toBe(true);
    expect(ctx.select('EXB_Item').existsBeyond(Number.NaN)).toBe(true);
    expect(ctx.select('EXB_Item').existsBeyond(4.9)).toBe(true);
    expect(ctx.select('EXB_Item').existsBeyond(Number.POSITIVE_INFINITY)).toBe(true);
  });

  it('is false for an empty result set', () => {
    const { ctx } = setup();
    expect(ctx.select('EXB_Item').where('grp', '=', 'Z').existsBeyond(0)).toBe(false);
  });

  it('applies the caller filters', () => {
    const { ctx } = setup();
    const groupB = () => ctx.select('EXB_Item').where('grp', '=', 'B');
    expect(groupB().existsBeyond(1)).toBe(true);
    expect(groupB().existsBeyond(2)).toBe(false);
  });

  it('applies the row scope from the security policy', () => {
    const scoped: SecurityPolicy = { ...allowAll, rowScope: (table) => (table === 'EXB_Item' ? { field: 'grp', value: 'A' } : undefined) };
    const { ctx } = setup(scoped);
    expect(ctx.select('EXB_Item').existsBeyond(2)).toBe(true);
    expect(ctx.select('EXB_Item').existsBeyond(3)).toBe(false);
  });

  it('does not hydrate any rows', () => {
    const { ctx } = setup();
    const query = vi.spyOn(ctx, '_query');
    expect(ctx.select('EXB_Item').existsBeyond(1)).toBe(true);
    expect(ctx.select('EXB_Item').where('grp', '=', 'A').existsBeyond(3)).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });

  it('checks read permission like every other query', () => {
    const denied: SecurityPolicy = { ...allowAll, can: () => false };
    const { ctx } = setup(denied);
    expect(() => ctx.select('EXB_Item').existsBeyond(0)).toThrow();
  });

  it('leaves the query own limit, offset and ordering untouched', () => {
    const { ctx } = setup();
    const query = ctx.select('EXB_Item').orderBy('label', 'desc').limit(2, 1);
    expect(query.existsBeyond(0)).toBe(true);
    expect(query.existsBeyond(10)).toBe(false);
    expect(query.toArray().map((row) => row.get('label'))).toEqual(['b1', 'a3']);
  });
});
