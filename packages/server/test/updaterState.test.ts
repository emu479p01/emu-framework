import { describe, expect, it } from 'vitest';
import { compareVersions, interruptedRestoreAction, isRestoreStagePath, isStableVersion, isValidJobId, isValidJobState, mergeContainerEnvironment, updateChangedState, type UpdaterPhase } from '../src/updaterState.js';

describe('updater durable-state decisions', () => {
  it('only accepts stable X.Y.Z target versions', () => {
    expect(isStableVersion('1.0.2')).toBe(true);
    for (const value of ['v1.0.2', '1.0', '1.0.2-beta.1', 'latest', '1.0.2.3']) expect(isStableVersion(value)).toBe(false);
  });

  it('orders stable versions and refuses unknown versions', () => {
    expect(compareVersions('1.4.4', '1.4.3')).toBeGreaterThan(0);
    expect(compareVersions('1.4.3', '1.4.3')).toBe(0);
    expect(() => compareVersions('latest', '1.4.3')).toThrow('Unknown current or target version');
  });

  it('accepts only updater state with required fields and known enum values', () => {
    const id = '4f9a1176-0d0a-4d2c-a33b-9ca0e6bb17bd';
    expect(isValidJobId(id)).toBe(true);
    expect(isValidJobId('../etc')).toBe(false);
    expect(isValidJobState({ id, status: 'running', phase: 'restoring' })).toBe(true);
    expect(isValidJobState({ id, status: 'mystery' })).toBe(false);
    expect(isValidJobState({ id: 1, status: 'running' })).toBe(false);
    expect(isValidJobState({ id, status: 'running', components: ['../../etc'] })).toBe(false);
    expect(isValidJobState({ id, status: 'running', recoveryRequired: 'yes' })).toBe(false);
  });

  it('limits restore staging to the configured directory and UUID job id', () => {
    const id = '4f9a1176-0d0a-4d2c-a33b-9ca0e6bb17bd';
    expect(isRestoreStagePath(`/data/backups/restore-jobs/${id}`, '/data/backups/restore-jobs', id)).toBe(true);
    expect(isRestoreStagePath(`/data/${id}`, '/data/backups/restore-jobs', id)).toBe(false);
    expect(isRestoreStagePath(`/data/backups/restore-jobs/${id}`, '/data/backups/restore-jobs', '../etc')).toBe(false);
  });

  it.each<[UpdaterPhase | undefined, boolean]>([
    [undefined, false], ['preparing', false], ['stopping', false],
    ['snapshotting', true], ['switching', true], ['verifying', true], ['rolling_back', true],
  ])('classifies interrupted update phase %s safely', (phase, changed) => {
    expect(updateChangedState(phase, false, false)).toBe(changed);
  });

  it('always compensates when a snapshot or rollback container exists', () => {
    expect(updateChangedState('stopping', true, false)).toBe(true);
    expect(updateChangedState('preparing', false, true)).toBe(true);
  });

  it.each<[UpdaterPhase | undefined, boolean, string]>([
    [undefined, false, 'resume_original'],
    ['stopping', false, 'resume_original'],
    ['snapshotting', false, 'resume_original'],
    ['restoring', false, 'recovery_required'],
    ['verifying', false, 'recovery_required'],
    ['restoring', true, 'rollback'],
  ])('chooses restore compensation for phase %s and snapshot=%s', (phase, snapshot, expected) => {
    expect(interruptedRestoreAction(phase, snapshot)).toBe(expected);
  });

  it('uses candidate image defaults while carrying explicit runtime environment overrides', () => {
    expect(mergeContainerEnvironment(
      ['NODE_VERSION=24.18.0', 'NODE_ENV=production', 'EMU_APP_TITLE=Custom'],
      ['NODE_VERSION=24.18.0', 'NODE_ENV=production'],
      ['NODE_VERSION=24.20.0', 'NODE_ENV=production', 'NEW_DEFAULT=yes'],
    )).toEqual(['NODE_VERSION=24.20.0', 'NODE_ENV=production', 'NEW_DEFAULT=yes', 'EMU_APP_TITLE=Custom']);
  });
});

it('checks the staging directory and nested entries before restoring', async () => {
  const { mkdtemp, realpath, mkdir, symlink, writeFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { validateRestoreStage } = await import('../src/updaterState.js');
  const root = await mkdtemp(join(await realpath(tmpdir()), 'emu-stage-'));
  try {
    const stage = join(root, 'job');
    await mkdir(stage);
    await writeFile(join(stage, 'file'), 'fixture');
    await validateRestoreStage(stage);
    await symlink(root, join(root, 'alias'), 'junction');
    await expect(validateRestoreStage(join(root, 'alias', 'job'))).rejects.toThrow(/symbolic/);
    await symlink(root, join(stage, 'link'), 'junction');
    await expect(validateRestoreStage(stage)).rejects.toThrow(/symbolic/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
