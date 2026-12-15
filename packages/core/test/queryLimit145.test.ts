import { describe, expect, it } from 'vitest';
import { Kernel, type AnyMeta } from '../src/index.js';

describe('Query.limit clamps to non-negative whole numbers', () => {
  it('never lets a negative limit or offset reach SQL', () => {
    const kernel = new Kernel();
    expect(kernel.applyWebArtifacts([
      { kind: 'app', name: 'lim', models: [{ name: 'Core', layer: 'CUS' }] } as unknown as AnyMeta,
      { kind: 'table', name: 'LIM_Item', app: 'lim', model: 'Core', layer: 'CUS', fields: [{ name: 'label', type: 'string' }] } as AnyMeta,
    ])).toEqual([]);
    const ctx = kernel.context();
    for (let index = 0; index < 4; index += 1) ctx.newRecord('LIM_Item').setMany({ label: `n${index}` }).insert();
    expect(ctx.select('LIM_Item').limit(-1).toArray()).toHaveLength(0);
    expect(ctx.select('LIM_Item').limit(2.7, -3).toArray()).toHaveLength(2);
    expect(ctx.select('LIM_Item').limit(Number.NaN).toArray()).toHaveLength(0);
    expect(ctx.select('LIM_Item').limit(10, 3).toArray()).toHaveLength(1);
  });
});
