import { describe, expect, it } from 'vitest';
import { ValidationError } from '../src/index.js';
import { testContext } from './helpers.js';

describe('PU 1.4.5 field validation', () => {
  it('allows editing a different field on an existing row with a legacy invalid value', () => {
    const { ctx, db } = testContext();
    const row = ctx.newRecord('TESTAPP_CustTable').setMany({ accountNum: 'C1', name: 'Original' }).insert();
    db.prepare('UPDATE TESTAPP_CustTable SET accountNum=? WHERE id=?').run('a'.repeat(25), row.id);
    const legacy = ctx.find('TESTAPP_CustTable', row.id!)!;
    legacy.set('name', 'Updated').update();
    expect(ctx.find('TESTAPP_CustTable', row.id!)?.get('name')).toBe('Updated');
    const changed = ctx.find('TESTAPP_CustTable', row.id!)!;
    changed.set('accountNum', 'b'.repeat(25));
    expect(() => changed.update()).toThrow(ValidationError);
  });

  it('rejects LIKE wildcards in literal search text', () => {
    const { ctx } = testContext();
    ctx.newRecord('TESTAPP_CustTable').setMany({ accountNum: 'A%_\\B', name: 'Literal' }).insert();
    ctx.newRecord('TESTAPP_CustTable').setMany({ accountNum: 'AXYZB', name: 'Wildcard' }).insert();
    expect(ctx.select('TESTAPP_CustTable').search(['accountNum'], '%_\\').count()).toBe(1);
  });
});

describe('PU 1.4.5 missing update target', () => {
  it('fails when a previously loaded record has been deleted', () => {
    const { ctx, db } = testContext();
    const row = ctx.newRecord('TESTAPP_CustTable').setMany({ accountNum: 'C1', name: 'Before' }).insert();
    const loaded = ctx.find('TESTAPP_CustTable', row.id!)!;
    db.prepare('DELETE FROM TESTAPP_CustTable WHERE id=?').run(row.id);
    loaded.set('name', 'After');
    expect(() => loaded.update()).toThrow(/no longer exists/);
  });
});
