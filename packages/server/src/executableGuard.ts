import type { AppManifest, MetadataArtifact } from '@emu/core';

/**
 * Executable metadata (script, function and their extensions) runs inside the
 * server process with its full privileges. Only a FW_SystemAdminRole user may
 * add, change or delete it; app customize access is not enough. Every write path
 * passes the stored artifacts before and after the write to this one check.
 */

type ExecutableArtifact = MetadataArtifact & {
  app?: string; model?: string; layer?: string; code?: string; executionMode?: string; script?: string; function?: string;
};

export interface ExecutableChange {
  op: 'create' | 'update' | 'delete';
  kind: string;
  name: string;
  before?: ExecutableState;
  after?: ExecutableState;
}

/** The properties that decide what code runs, on which target and in which order. */
export interface ExecutableState {
  app?: string;
  model?: string;
  privileges?: string[];
  imageInput?: { table: string; recordIdArgument: string; multiple?: boolean };
  code: string;
  executionMode?: string;
  target?: string;
  layer: string;
}

const EXECUTABLE_KINDS = new Set(['script', 'scriptExtension', 'function', 'functionExtension']);

function executableStates(artifacts: readonly MetadataArtifact[]): Map<string, ExecutableState & { kind: string }> {
  const manifests = new Map(artifacts.flatMap((artifact) => artifact.kind === 'app' ? [[artifact.name, artifact as unknown as AppManifest] as const] : []));
  const states = new Map<string, ExecutableState & { kind: string }>();
  for (const artifact of artifacts as readonly ExecutableArtifact[]) {
    if (!EXECUTABLE_KINDS.has(artifact.kind)) continue;
    // Same fallback the kernel uses to order scripts that carry no layer.
    const models = manifests.get(artifact.app ?? '')?.models;
    states.set(artifact.name, {
      kind: artifact.kind,
      app: artifact.app,
      model: artifact.model,
      privileges: artifact.kind === 'function' ? artifact.privileges : undefined,
      imageInput: artifact.kind === 'function' ? artifact.imageInput : undefined,
      code: artifact.code ?? '',
      executionMode: artifact.kind === 'function' ? artifact.executionMode ?? 'transactional' : undefined,
      target: artifact.kind === 'scriptExtension' ? artifact.script : artifact.kind === 'functionExtension' ? artifact.function : undefined,
      layer: artifact.layer ?? (models?.find((model) => model.name === artifact.model) ?? models?.[0])?.layer ?? 'SYS',
    });
  }
  return states;
}

export function executableChanges(before: readonly MetadataArtifact[], after: readonly MetadataArtifact[]): ExecutableChange[] {
  const previous = executableStates(before);
  const next = executableStates(after);
  const changes: ExecutableChange[] = [];
  for (const name of new Set([...previous.keys(), ...next.keys()])) {
    const from = previous.get(name);
    const to = next.get(name);
    if (from && to && JSON.stringify(from) === JSON.stringify(to)) continue;
    const { kind: fromKind, ...beforeState } = from ?? {} as Partial<ExecutableState & { kind: string }>;
    const { kind: toKind, ...afterState } = to ?? {} as Partial<ExecutableState & { kind: string }>;
    changes.push({
      op: !from ? 'create' : !to ? 'delete' : 'update',
      kind: (toKind ?? fromKind)!,
      name,
      ...(from ? { before: beforeState as ExecutableState } : {}),
      ...(to ? { after: afterState as ExecutableState } : {}),
    });
  }
  return changes;
}

export function assertExecutableChangesAllowed(
  scope: 'all' | Set<string>,
  before: readonly MetadataArtifact[],
  after: readonly MetadataArtifact[],
): void {
  // The designer scope is 'all' exactly when the user holds FW_SystemAdminRole.
  if (scope === 'all') return;
  const changes = executableChanges(before, after);
  if (!changes.length) return;
  throw Object.assign(
    new Error(`Only a framework administrator (FW_SystemAdminRole) can add, change or delete executable code: ${changes.map((change) => change.name).join(', ')}`),
    { statusCode: 403 },
  );
}
