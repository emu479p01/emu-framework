import { createHash } from 'node:crypto';
import type { Kernel, WebArtifactError } from '../kernel.js';
import { EXTENSION_KINDS, canonicalExtensionName, type AnyMeta } from './types.js';
import { validateMetadataArtifact, validateMetadataChangeSet, type MetadataArtifact, type MetadataChangeSet, type SchemaDiagnostic } from './schema.js';

export interface ArtifactDiff { op: 'create' | 'update' | 'delete'; kind: string; name: string; highRisk?: boolean; before?: { app?: string; model?: string }; after?: { app?: string; model?: string } }
export interface SchemaEffect { type: 'create-table' | 'add-field' | 'orphan-table' | 'metadata-only'; target: string }
export interface ChangeSetPreview {
  valid: boolean;
  baseRevision: string;
  nextRevision: string;
  diagnostics: SchemaDiagnostic[];
  registryErrors: WebArtifactError[];
  warnings: SchemaDiagnostic[];
  diff: ArtifactDiff[];
  schemaEffects: SchemaEffect[];
  destructive: boolean;
  candidateArtifacts: MetadataArtifact[];
}

function placement(artifact: MetadataArtifact): { app?: string; model?: string } {
  return artifact.kind === 'app' ? { app: artifact.name } : { app: artifact.app, model: artifact.model };
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]));
  }
  return value;
}

/** Canonical JSON text: object keys sorted recursively, array order preserved. Shared by revisions and equivalence. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(canonical(value));
}

export function metadataRevision(artifacts: readonly unknown[]): string {
  const ordered = [...artifacts].sort((a: any, b: any) => `${a.kind}:${a.name}`.localeCompare(`${b.kind}:${b.name}`));
  return createHash('sha256').update(canonicalJson(ordered)).digest('hex');
}

export function previewMetadataChangeSet(
  kernel: Kernel,
  current: MetadataArtifact[],
  changeSet: MetadataChangeSet,
  options: { allowScripts?: boolean } = {},
): ChangeSetPreview {
  const baseRevision = metadataRevision(current);
  const diagnostics = validateMetadataChangeSet(changeSet);
  if (changeSet.baseRevision !== baseRevision) {
    diagnostics.push({ path: '/baseRevision', code: 'stale_revision', message: `Workspace changed; expected '${baseRevision}'` });
  }
  const byName = new Map(current.map((artifact) => [artifact.name, structuredClone(artifact)]));
  const diff: ArtifactDiff[] = [];
  const schemaEffects: SchemaEffect[] = [];
  for (const operation of changeSet.operations ?? []) {
    const existing = byName.get(operation.name);
    if (operation.op === 'delete') {
      if (!existing) diagnostics.push({ path: `/operations/${operation.name}`, code: 'not_found', message: `Artifact '${operation.name}' does not exist` });
      else {
        byName.delete(operation.name);
        diff.push({ before: placement(existing), op: 'delete', kind: operation.kind, name: operation.name, highRisk: operation.kind === 'table' || operation.kind === 'app' });
        schemaEffects.push({ type: operation.kind === 'table' || operation.kind === 'app' ? 'orphan-table' : 'metadata-only', target: operation.name });
        if (operation.kind === 'app') {
          for (const [childName, child] of [...byName.entries()]) {
            if ('app' in child && child.app === operation.name) {
              byName.delete(childName);
              diff.push({ before: placement(child), op: 'delete', kind: child.kind, name: child.name, highRisk: child.kind === 'table' });
              schemaEffects.push({ type: child.kind === 'table' ? 'orphan-table' : 'metadata-only', target: child.name });
            }
          }
        }
      }
      continue;
    }
    const artifact = operation.artifact as MetadataArtifact;
    const diagnosticsBefore = diagnostics.length;
    diagnostics.push(...validateMetadataArtifact(artifact));
    if (artifact.kind !== operation.kind || artifact.name !== operation.name) {
      diagnostics.push({ path: `/operations/${operation.name}`, code: 'identity_mismatch', message: 'Operation kind/name must match the artifact' });
    }
    if (!options.allowScripts && (artifact.kind === 'script' || artifact.kind === 'scriptExtension' || artifact.kind === 'function' || artifact.kind === 'functionExtension')) {
      diagnostics.push({ path: `/operations/${operation.name}`, code: 'high_risk_script', message: 'AI and automated change sets cannot create executable scripts' });
    }
    // An upsert that is canonically identical to the artifact already in the working set changes nothing: skip it
    // (no diff, no schema effect) once every diagnostic, including the script policy, has passed. The existing
    // working-set clone is kept, so candidateArtifacts never alias the caller's operation payload.
    if (existing && diagnostics.length === diagnosticsBefore && canonicalJson(existing) === canonicalJson(artifact)) continue;
    byName.set(operation.name, structuredClone(artifact));
    diff.push({ before: existing ? placement(existing) : undefined, after: placement(artifact), op: existing ? 'update' : 'create', kind: operation.kind, name: operation.name, highRisk: artifact.kind === 'script' || artifact.kind === 'scriptExtension' || artifact.kind === 'function' || artifact.kind === 'functionExtension' });
    if (artifact.kind === 'table') {
      schemaEffects.push({ type: existing ? 'metadata-only' : 'create-table', target: artifact.name });
      const oldFields = new Set(existing?.kind === 'table' ? existing.fields.map((field) => field.name) : []);
      for (const field of artifact.fields) if (!oldFields.has(field.name)) schemaEffects.push({ type: 'add-field', target: `${artifact.name}.${field.name}` });
    } else schemaEffects.push({ type: 'metadata-only', target: artifact.name });
  }
  const candidateArtifacts = [...byName.values()];
  const warnings: SchemaDiagnostic[] = candidateArtifacts.flatMap((artifact) => {
    if (!EXTENSION_KINDS.has(artifact.kind) || !('app' in artifact) || !artifact.app || !('model' in artifact) || !artifact.model) return [];
    const targetField = ({ tableExtension: 'table', formExtension: 'form', menuExtension: 'menu', enumExtension: 'enum', privilegeExtension: 'privilege', dutyExtension: 'duty', roleExtension: 'role', scriptExtension: 'script', viewExtension: 'view', chartExtension: 'chart', functionExtension: 'function' } as Record<string, string>)[artifact.kind];
    const target = (artifact as unknown as Record<string, string>)[targetField];
    const expected = canonicalExtensionName(artifact.app, artifact.model, target);
    return artifact.name === expected ? [] : [{ path: `/artifacts/${artifact.name}/name`, code: 'legacy_extension_name', message: `Canonical extension name is '${expected}'` }];
  });
  const registryErrors = diagnostics.length === 0 ? kernel.previewWebArtifacts(candidateArtifacts as unknown as AnyMeta[]) : [];
  const nextRevision = metadataRevision(candidateArtifacts);
  return {
    valid: diagnostics.length === 0 && registryErrors.length === 0,
    baseRevision,
    nextRevision,
    diagnostics,
    registryErrors,
    warnings,
    diff,
    schemaEffects,
    destructive: diff.some((item) => item.op === 'delete' && item.highRisk),
    candidateArtifacts,
  };
}
