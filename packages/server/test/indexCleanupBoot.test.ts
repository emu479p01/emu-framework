import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Kernel } from '@emu/core';
import { buildServer } from '../src/server.js';
import { TEST_SETUP_CODE } from './setupHelper.js';

const manifest = { kind: 'app', name: 'web', models: [{ name: 'Base', layer: 'SYS' }, { name: 'Custom', layer: 'CUS' }] };
const table = (name: string, indexed: boolean) => ({
  kind: 'table', name, app: 'web', model: 'Base', layer: 'SYS',
  fields: [{ name: 'key', type: 'string' }, { name: 'other', type: 'string' }],
  indexes: indexed ? [{ name: 'KeyIdx', fields: ['key'], unique: true }] : [],
});
const extension = {
  kind: 'tableExtension', name: 'WEB_Custom_WEB_B_Extension', app: 'web', model: 'Custom', layer: 'CUS', table: 'WEB_B',
  indexes: [{ name: 'OtherIdx', fields: ['other'], unique: true }],
};
const badForm = { kind: 'form', name: 'WEB_BadForm', app: 'web', model: 'Base', layer: 'SYS', table: 'Nope' };
const badScript = { kind: 'script', name: 'WEB_BadScript', app: 'web', model: 'Base', layer: 'SYS', code: 'throw new Error("boom")' };

async function reboot(changes: (kernel: Kernel) => void): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), 'emu-index-boot-'));
  const options = { dbPath: join(dir, 'data.sqlite'), designerDbPath: join(dir, 'designer.sqlite'), setupCode: TEST_SETUP_CODE };
  const kernelOf = (app: unknown) => (app as { kernel: Kernel }).kernel;
  try {
    const first = buildServer(options); await first.ready();
    const kernel = kernelOf(first);
    for (const artifact of [manifest, table('WEB_A', true), table('WEB_B', true), extension]) store(kernel, artifact.name, JSON.stringify(artifact), artifact.kind);
    await first.close();
    const second = buildServer(options); await second.ready();
    changes(kernelOf(second));
    await second.close();
    const third = buildServer(options); await third.ready();
    const names = kernelOf(third).db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name LIKE 'WEB!_%' ESCAPE '!' ORDER BY name").pluck().all() as string[];
    await third.close();
    return names;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function store(kernel: Kernel, name: string, json: string, kind: string): void {
  kernel.designerDb.prepare('DELETE FROM "FW_WebArtifact" WHERE name=?').run(name);
  kernel.designerDb.prepare('INSERT INTO "FW_WebArtifact" (kind,name,json) VALUES (?,?,?)').run(kind, name, json);
}

const removeIndex = (kernel: Kernel) => store(kernel, 'WEB_A', JSON.stringify(table('WEB_A', false)), 'table');

describe('boot index cleanup', () => {
  it('drops a removed index despite unrelated form and script errors', async () => {
    const names = await reboot((kernel) => {
      removeIndex(kernel);
      store(kernel, badForm.name, JSON.stringify(badForm), 'form');
      store(kernel, badScript.name, JSON.stringify(badScript), 'script');
    });
    expect(names).toEqual(['WEB_B_KeyIdx', 'WEB_B_OtherIdx']);
  });

  it('keeps the indexes of a table whose extension is broken', async () => {
    const names = await reboot((kernel) => {
      removeIndex(kernel);
      store(kernel, extension.name, JSON.stringify({ ...extension, fields: [{ name: 'key', type: 'string' }] }), 'tableExtension');
    });
    expect(names).toEqual(['WEB_B_KeyIdx', 'WEB_B_OtherIdx']);
  });

  it('keeps every index while a stored artifact is not valid JSON', async () => {
    const names = await reboot((kernel) => {
      removeIndex(kernel);
      store(kernel, extension.name, '{broken', 'tableExtension');
    });
    expect(names).toEqual(['WEB_A_KeyIdx', 'WEB_B_KeyIdx', 'WEB_B_OtherIdx']);
  });
});
