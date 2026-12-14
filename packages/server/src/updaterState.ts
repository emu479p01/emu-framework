import { lstat, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export type UpdaterPhase =
  | 'preparing' | 'stopping' | 'snapshotting' | 'switching' | 'restoring'
  | 'verifying' | 'completed' | 'rolling_back' | 'rolled_back' | 'recovery_required';

export type InterruptedRestoreAction = 'resume_original' | 'rollback' | 'recovery_required';

export function isStableVersion(version: string): boolean {
  return /^[0-9]+\.[0-9]+\.[0-9]+$/.test(version);
}

export function compareVersions(left: string, right: string): number {
  if (!isStableVersion(left) || !isStableVersion(right)) throw new Error('Unknown current or target version');
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

export function isValidJobId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function isValidJobState(value: unknown): value is { id: string; status: string; phase?: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  const statuses = ['pending', 'running', 'restarting', 'succeeded', 'failed'];
  const phases = ['preparing', 'stopping', 'snapshotting', 'switching', 'restoring', 'verifying', 'completed', 'rolling_back', 'rolled_back', 'recovery_required'];
  if (typeof state.id !== 'string' || !isValidJobId(state.id) || (typeof state.status !== 'string' || !statuses.includes(state.status))) return false;
  if (state.phase !== undefined && (typeof state.phase !== 'string' || !phases.includes(state.phase))) return false;
  if (state.rollbackStatus !== undefined && (typeof state.rollbackStatus !== 'string' || !['not_required', 'running', 'succeeded', 'failed'].includes(state.rollbackStatus))) return false;
  if (state.recoveryRequired !== undefined && typeof state.recoveryRequired !== 'boolean') return false;
  for (const key of ['recoveryPath', 'stagePath', 'requestedAt', 'updatedAt', 'error', 'targetVersion', 'backupPath']) {
    if (state[key] !== undefined && typeof state[key] !== 'string') return false;
  }
  if (state.components !== undefined) {
    const validComponents = ['data', 'designer', 'fonts', 'files', 'archive'];
    if (!Array.isArray(state.components) || state.components.some((item) => typeof item !== 'string' || !validComponents.includes(item))) return false;
  }
  if (state.testMode !== undefined && typeof state.testMode !== 'boolean') return false;
  return true;
}

export function isRestoreStagePath(stagePath: string, configuredJobRoot: string, jobId: string): boolean {
  return stagePath === resolve(configuredJobRoot, jobId) && isValidJobId(jobId);
}

export function updateChangedState(
  phase: UpdaterPhase | undefined,
  hasSnapshot: boolean,
  hasRollbackContainer: boolean,
): boolean {
  if (hasSnapshot || hasRollbackContainer) return true;
  return !['preparing', 'stopping', undefined].includes(phase);
}

export function interruptedRestoreAction(
  phase: UpdaterPhase | undefined,
  hasSnapshot: boolean,
): InterruptedRestoreAction {
  if (hasSnapshot) return 'rollback';
  if (['stopping', 'snapshotting', undefined].includes(phase)) return 'resume_original';
  return 'recovery_required';
}

function environmentMap(values: unknown): Map<string, string> {
  const result = new Map<string, string>();
  if (!Array.isArray(values)) return result;
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const split = item.indexOf('=');
    const key = split < 0 ? item : item.slice(0, split);
    if (key) result.set(key, split < 0 ? '' : item.slice(split + 1));
  }
  return result;
}

/** Carries operator overrides forward without pinning defaults from the previous image. */
export function mergeContainerEnvironment(current: unknown, previousImage: unknown, candidateImage: unknown): string[] {
  const running = environmentMap(current);
  const previous = environmentMap(previousImage);
  const merged = environmentMap(candidateImage);
  for (const [key, value] of running) {
    if (!previous.has(key) || previous.get(key) !== value) merged.set(key, value);
  }
  return [...merged].map(([key, value]) => `${key}=${value}`);
}

export async function assertNoLinksOrSpecialFiles(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) throw new Error(`Unsupported symbolic link or special file: ${path}`);
  if (info.isDirectory()) for (const name of await readdir(path)) await assertNoLinksOrSpecialFiles(join(path, name));
}

export async function validateRestoreStage(path: string): Promise<void> {
  if (await realpath(path) !== resolve(path) || !(await lstat(path)).isDirectory()) {
    throw new Error('Expected a restore directory without symbolic links');
  }
  await assertNoLinksOrSpecialFiles(path);
}
