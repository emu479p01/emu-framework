import { describe, expect, it } from 'vitest';
import { Kernel, type AnyMeta } from '../src/index.js';

const manifest = { kind: 'app', name: 'web', models: [{ name: 'Base', layer: 'SYS' }, { name: 'Custom', layer: 'CUS' }] } as unknown as AnyMeta;
const table = (name: string, indexed: boolean): AnyMeta => ({
  kind: 'table', name, app: 'web', model: 'Base', layer: 'SYS',
  fields: [{ name: 'key', type: 'string' }, { name: 'other', type: 'string' }],
  indexes: indexed ? [{ name: 'KeyIdx', fields: ['key'], unique: true }] : [],
});
const extension = (target: string, extra: object = {}): AnyMeta => ({
  kind: 'tableExtension', name: `WEB_Custom_${target}_Extension`, app: 'web', model: 'Custom', layer: 'CUS', table: target,
  indexes: [{ name: 'OtherIdx', fields: ['other'], unique: true }], ...extra,
} as AnyMeta);
const badForm = { kind: 'form', name: 'WEB_BadForm', app: 'web', model: 'Base', layer: 'SYS', table: 'Nope' } as AnyMeta;
const badScript = { kind: 'script', name: 'WEB_BadScript', app: 'web', model: 'Base', layer: 'SYS', code: 'throw new Error("boom")' } as AnyMeta;

const hasIndex = (kernel: Kernel, name: string) =>
  Boolean(kernel.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?").get(name));

function seeded(): Kernel {
  const kernel = new Kernel();
  expect(kernel.applyWebArtifacts([manifest, table('WEB_A', true), table('WEB_B', true), extension('WEB_B')])).toEqual([]);
  return kernel;
}

describe('stale managed index cleanup', () => {
  it.each([['form', badForm], ['script', badScript]])('drops a removed unique index despite an unrelated %s error', (_kind, bad) => {
    const kernel = seeded();
    const errors = kernel.applyWebArtifacts([manifest, table('WEB_A', false), table('WEB_B', true), extension('WEB_B'), bad]);
    expect(errors).toHaveLength(1);
    expect(hasIndex(kernel, 'WEB_A_KeyIdx')).toBe(false);
    expect(hasIndex(kernel, 'WEB_B_KeyIdx')).toBe(true);
    expect(hasIndex(kernel, 'WEB_B_OtherIdx')).toBe(true);
  });

  it('keeps indexes across tables when the entire boot apply aborted', () => {
    const kernel = seeded();
    const next = [manifest, table('WEB_A', false), table('WEB_B', true), extension('WEB_B')];
    expect(kernel.applyWebArtifacts(next, { boot: true })).toEqual([]);
    kernel.retryIndexCleanup([{ kind: 'table', name: 'WEB_B', error: 'schema failed', applyAborted: true }]);
    expect(hasIndex(kernel, 'WEB_A_KeyIdx')).toBe(true);
    kernel.close();
  });

  it('retries a failed boot drop on an identical save', () => {
    const kernel = seeded();
    const next = [manifest, table('WEB_A', false), table('WEB_B', true), extension('WEB_B')];
    expect(kernel.applyWebArtifacts(next, { boot: true })).toEqual([]);
    kernel.db.exec(`CREATE TRIGGER block_boot BEFORE DELETE ON "FW_ManagedIndex" BEGIN SELECT RAISE(ABORT, 'blocked'); END`);
    expect(kernel.sync().indexErrors).toHaveLength(1);
    expect(hasIndex(kernel, 'WEB_A_KeyIdx')).toBe(true);
    kernel.db.exec('DROP TRIGGER block_boot');
    expect(kernel.applyWebArtifacts(next)).toEqual([]);
    expect(hasIndex(kernel, 'WEB_A_KeyIdx')).toBe(false);
    kernel.close();
  });

  it('retries cleanup on a later save that leaves the table unchanged', () => {
    const kernel = seeded();
    // an app-level failure defers every drop
    const badApp = { kind: 'app', name: 'broken', dependsOn: ['missing'], models: [] } as unknown as AnyMeta;
    expect(kernel.applyWebArtifacts([manifest, badApp, table('WEB_A', false), table('WEB_B', true), extension('WEB_B')]).length).toBeGreaterThan(0);
    expect(hasIndex(kernel, 'WEB_A_KeyIdx')).toBe(true);
    expect(kernel.applyWebArtifacts([manifest, table('WEB_A', false), table('WEB_B', true), extension('WEB_B'), badForm])).toHaveLength(1);
    expect(hasIndex(kernel, 'WEB_A_KeyIdx')).toBe(false);
  });

  it('keeps indexes of a failed extension target, also through sync()', () => {
    const kernel = seeded();
    const broken = extension('WEB_B', { fields: [{ name: 'key', type: 'string' }] }); // duplicate field
    const errors = kernel.applyWebArtifacts([manifest, table('WEB_A', false), table('WEB_B', true), broken]);
    expect(errors).toHaveLength(1);
    kernel.sync();
    expect(hasIndex(kernel, 'WEB_A_KeyIdx')).toBe(false);
    expect(hasIndex(kernel, 'WEB_B_OtherIdx')).toBe(true);
  });

  it('keeps the stored extension index when a rejected replacement changes kind', () => {
    const kernel = seeded();
    const invalid = { ...badForm, name: extension('WEB_B').name } as AnyMeta;
    expect(kernel.applyWebArtifacts([manifest, table('WEB_A', true), table('WEB_B', true), invalid])).toHaveLength(1);
    kernel.sync();
    expect(hasIndex(kernel, 'WEB_B_OtherIdx')).toBe(true);
    kernel.close();
  });

  it('keeps the old target of an extension whose broken edit points elsewhere', () => {
    const kernel = seeded();
    const retargeted = extension('WEB_B', { table: 'WEB_A', fields: [{ name: 'key', type: 'string' }] });
    expect(kernel.applyWebArtifacts([manifest, table('WEB_A', true), table('WEB_B', true), retargeted])).toHaveLength(1);
    expect(hasIndex(kernel, 'WEB_B_OtherIdx')).toBe(true);
  });

  it.each([
    ['extension without a target', { ...extension('WEB_B'), table: undefined }],
    ['extension without a model', { ...extension('WEB_B'), model: undefined }],
    ['unknown kind', { kind: 'mystery', name: 'WEB_Mystery', app: 'web', model: 'Base' }],
  ])('defers every drop for an %s', (_label, bad) => {
    const kernel = seeded();
    expect(kernel.applyWebArtifacts([manifest, table('WEB_A', false), table('WEB_B', true), bad as unknown as AnyMeta]).length).toBeGreaterThan(0);
    kernel.sync();
    expect(hasIndex(kernel, 'WEB_A_KeyIdx')).toBe(true);
    expect(hasIndex(kernel, 'WEB_B_OtherIdx')).toBe(true);
  });

  it('preserves unmanaged, altered and orphan indexes', () => {
    const kernel = seeded();
    kernel.db.exec('CREATE INDEX "WEB_A_Manual" ON "WEB_A" ("other"); DROP INDEX "WEB_A_KeyIdx"; CREATE INDEX "WEB_A_KeyIdx" ON "WEB_A" ("key" COLLATE NOCASE)');
    expect(kernel.applyWebArtifacts([manifest, table('WEB_A', false), badForm])).toHaveLength(1);
    expect(hasIndex(kernel, 'WEB_A_Manual')).toBe(true);
    expect(hasIndex(kernel, 'WEB_A_KeyIdx')).toBe(true);
    expect(hasIndex(kernel, 'WEB_B_KeyIdx')).toBe(true); // table metadata removed: orphan
  });

  it('keeps cleanup failures non-aborting and retries them on an identical re-apply', () => {
    const kernel = seeded();
    kernel.db.exec(`CREATE TRIGGER block_forget BEFORE DELETE ON "FW_ManagedIndex" BEGIN SELECT RAISE(ABORT, 'blocked'); END`);
    kernel.db.prepare('INSERT INTO "FW_ManagedIndex" VALUES (?,?,?)').run('WEB_B', 'WEB_B_Gone', 'x');
    // every table is unchanged by this apply, so only the retry scan touches the stale record
    const next = [manifest, table('WEB_A', true), table('WEB_B', true), extension('WEB_B'), { kind: 'enum', name: 'WEB_Status', app: 'web', model: 'Base', layer: 'SYS', values: [{ name: 'Open', value: 0 }] } as AnyMeta];
    expect(kernel.applyWebArtifacts(next)).toEqual([]);
    kernel.db.exec('DROP TRIGGER block_forget');
    expect(kernel.applyWebArtifacts(next)).toEqual([]);
    expect(kernel.db.prepare("SELECT 1 FROM FW_ManagedIndex WHERE indexName='WEB_B_Gone'").get()).toBeUndefined();
  });

  it('does not treat an older successful artifact set as current after a partial apply', () => {
    const kernel = new Kernel();
    const first = [manifest, table('WEB_A', true)];
    expect(kernel.applyWebArtifacts(first)).toEqual([]);
    expect(kernel.applyWebArtifacts([manifest, table('WEB_A', false), badForm])).toHaveLength(1);
    expect(hasIndex(kernel, 'WEB_A_KeyIdx')).toBe(false);
    expect(kernel.applyWebArtifacts(first)).toEqual([]);
    expect(hasIndex(kernel, 'WEB_A_KeyIdx')).toBe(true);
  });
});
