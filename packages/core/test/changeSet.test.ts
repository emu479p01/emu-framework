import { describe, expect, it } from 'vitest';
import {
  Kernel,
  metadataRevision,
  previewMetadataChangeSet,
  validateMetadataArtifact,
  validateMetadataChangeSet,
  type MetadataArtifact,
  type MetadataChangeSet,
} from '../src/index.js';

const app: MetadataArtifact = {
  kind: 'app', name: 'sales', label: 'Sales', models: [{ name: 'Customizations', layer: 'CUS' }],
};
const table: MetadataArtifact = {
  kind: 'table', name: 'SALES_Customer', app: 'sales', model: 'Customizations', layer: 'CUS',
  fields: [{ name: 'name', type: 'string', mandatory: true }],
};

describe('metadata schemas and change sets', () => {
  it('validates representative metadata and reports schema paths', () => {
    expect(validateMetadataArtifact(table)).toEqual([]);
    const errors = validateMetadataArtifact({ kind: 'table', name: '', fields: [{ name: 'x', type: 'unknown' }] });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((error) => error.path.includes('name') || error.path.includes('type'))).toBe(true);
  });

  it('validates the public change-set wire shape', () => {
    const changeSet: MetadataChangeSet = {
      version: 1,
      baseRevision: metadataRevision([app, table]),
      operations: [{ op: 'delete', kind: 'table', name: 'SalesCustomer' }],
    };
    expect(validateMetadataChangeSet(changeSet)).toEqual([]);
  });

  it('previews atomically without changing the live registry or database', () => {
    const kernel = new Kernel(':memory:');
    const current = [app, table];
    const updated: MetadataArtifact = { ...table, fields: [...table.fields, { name: 'email', type: 'string' }] };
    const preview = previewMetadataChangeSet(kernel, current, {
      version: 1,
      baseRevision: metadataRevision(current),
      operations: [{ op: 'upsert', kind: 'table', name: table.name, artifact: updated }],
    });
    expect(preview.valid).toBe(true);
    expect(preview.schemaEffects).toContainEqual({ type: 'add-field', target: 'SALES_Customer.email' });
    expect(kernel.registry.hasTable('SALES_Customer')).toBe(false);
    expect(kernel.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='SALES_Customer'").get()).toBeUndefined();
  });

  it('rejects stale revisions and AI-created scripts', () => {
    const kernel = new Kernel(':memory:');
    const preview = previewMetadataChangeSet(kernel, [app], {
      version: 1,
      baseRevision: 'old',
      source: 'ai',
      operations: [{ op: 'upsert', kind: 'script', name: 'Unsafe', artifact: { kind: 'script', name: 'Unsafe', code: 'throw 1' } }],
    });
    expect(preview.valid).toBe(false);
    expect(preview.diagnostics.map((item) => item.code)).toEqual(expect.arrayContaining(['stale_revision', 'high_risk_script']));
  });

  it('marks table deletion as destructive metadata while preserving data policy', () => {
    const kernel = new Kernel(':memory:');
    const current = [app, table];
    const preview = previewMetadataChangeSet(kernel, current, {
      version: 1,
      baseRevision: metadataRevision(current),
      operations: [{ op: 'delete', kind: 'table', name: table.name }],
    });
    expect(preview.valid).toBe(true);
    expect(preview.destructive).toBe(true);
    expect(preview.schemaEffects).toContainEqual({ type: 'orphan-table', target: table.name });
  });
  describe('identical upserts', () => {
    const script = { kind: 'script', name: 'SALES_Hello', app: 'sales', model: 'Customizations', layer: 'CUS', code: 'return 1' } as MetadataArtifact;
    const upsert = (artifact: MetadataArtifact) => ({ op: 'upsert' as const, kind: artifact.kind, name: artifact.name, artifact });
    const preview = (current: MetadataArtifact[], operations: MetadataChangeSet['operations'], options?: { allowScripts?: boolean }) =>
      previewMetadataChangeSet(new Kernel(':memory:'), current, { version: 1, baseRevision: metadataRevision(current), operations }, options);

    it('skips an unchanged upsert: no diff, no schema effects, same revision', () => {
      const current = [app, table];
      const result = preview(current, [upsert(structuredClone(table))]);
      expect(result.valid).toBe(true);
      expect(result.diff).toEqual([]);
      expect(result.schemaEffects).toEqual([]);
      expect(result.nextRevision).toBe(result.baseRevision);
      expect(result.destructive).toBe(false);
    });

    it('treats reordered object keys as identical but reordered arrays as a change', () => {
      const current = [app, table];
      const reorderedKeys = { fields: [{ mandatory: true, type: 'string', name: 'name' }], layer: 'CUS', model: 'Customizations', app: 'sales', name: table.name, kind: 'table' } as unknown as MetadataArtifact;
      const same = preview(current, [upsert(reorderedKeys)]);
      expect(same.valid).toBe(true);
      expect(same.diff).toEqual([]);

      const two = { ...table, fields: [{ name: 'a', type: 'string' }, { name: 'b', type: 'string' }] } as MetadataArtifact;
      const swapped = { ...table, fields: [{ name: 'b', type: 'string' }, { name: 'a', type: 'string' }] } as MetadataArtifact;
      const changed = preview([app, two], [upsert(swapped)]);
      expect(changed.diff.map((item) => item.op)).toEqual(['update']);
      expect(changed.nextRevision).not.toBe(changed.baseRevision);
    });

    it('keeps real changes and creates in a mixed change set and skips only the identical ones', () => {
      const current = [app, table];
      const changed: MetadataArtifact = { ...table, fields: [...table.fields, { name: 'email', type: 'string' }] } as MetadataArtifact;
      const created: MetadataArtifact = { kind: 'table', name: 'SALES_Order', app: 'sales', model: 'Customizations', layer: 'CUS', fields: [{ name: 'no', type: 'string' }] };
      const result = preview(current, [upsert(app), upsert(changed), upsert(created), upsert(changed)]);
      expect(result.valid).toBe(true);
      expect(result.diff.map((item) => `${item.op}:${item.name}`)).toEqual(['update:SALES_Customer', 'create:SALES_Order']);
      expect(result.schemaEffects).toContainEqual({ type: 'add-field', target: 'SALES_Customer.email' });
      expect(result.schemaEffects.filter((effect) => effect.target === 'sales')).toEqual([]);
      expect(result.candidateArtifacts.map((item) => item.name).sort()).toEqual(['SALES_Customer', 'SALES_Order', 'sales']);
    });

    it('still reports diagnostics for an invalid or mismatched upsert even when the payload equals the existing artifact', () => {
      const invalid = { kind: 'table', name: 'SALES_Bad', fields: [{ name: 'x', type: 'unknown' }] } as unknown as MetadataArtifact;
      const bad = preview([invalid], [upsert(structuredClone(invalid))]);
      expect(bad.valid).toBe(false);
      expect(bad.diagnostics.length).toBeGreaterThan(0);

      const mismatch = preview([app, table], [{ op: 'upsert', kind: 'table', name: 'Other', artifact: table }]);
      expect(mismatch.valid).toBe(false);
      expect(mismatch.diagnostics.map((item) => item.code)).toContain('identity_mismatch');
    });

    it('enforces the script policy before skipping an identical script upsert', () => {
      const blocked = preview([app, script], [upsert(structuredClone(script))]);
      expect(blocked.valid).toBe(false);
      expect(blocked.diagnostics.map((item) => item.code)).toContain('high_risk_script');

      const allowed = preview([app, script], [upsert(structuredClone(script))], { allowScripts: true });
      expect(allowed.valid).toBe(true);
      expect(allowed.diff).toEqual([]);

      const edited = preview([app, script], [upsert({ ...script, code: 'return 2' } as MetadataArtifact)], { allowScripts: true });
      expect(edited.diff).toEqual([expect.objectContaining({ op: 'update', name: 'SALES_Hello', highRisk: true })]);
    });

    it('does not alias or mutate the caller inputs', () => {
      const current = [structuredClone(app), structuredClone(table)];
      const snapshot = structuredClone(current);
      const payload = structuredClone(table);
      const result = preview(current, [upsert(payload)]);
      expect(current).toEqual(snapshot);
      const candidate = result.candidateArtifacts.find((item) => item.name === table.name)!;
      expect(candidate).toEqual(table);
      expect(candidate).not.toBe(payload);
      expect(candidate).not.toBe(current[1]);
      (candidate as any).fields.push({ name: 'leak', type: 'string' });
      expect(current).toEqual(snapshot);
      expect(payload).toEqual(table);
    });
  });
});
