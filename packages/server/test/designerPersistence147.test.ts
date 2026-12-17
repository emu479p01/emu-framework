import { expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Kernel } from '@emu/core';
import { buildServer } from '../src/server.js';
import { completeTestSetup, TEST_SETUP_CODE } from './setupHelper.js';

it('keeps the previous model and table layer across restart after a real index failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'emu-model-'));
  const options = { dbPath: join(dir, 'data.sqlite'), setupCode: TEST_SETUP_CODE };
  let app = buildServer(options);
  const kernel = () => (app as unknown as { kernel: Kernel }).kernel;
  const saved = () => kernel().designerDb.prepare(
    "SELECT name, json, layer, revision FROM FW_WebArtifact WHERE name IN ('web', 'WEB_Row') ORDER BY name",
  ).all();
  try {
    await app.ready();
    const headers = await completeTestSetup(app);
    const put = (path: string, payload: object) =>
      app.inject({ method: 'PUT', url: '/api/designer/artifacts/' + path, headers, payload });
    expect((await put('app/web', { kind: 'app', name: 'web', models: [{ name: 'Custom', layer: 'CUS' }] })).statusCode).toBe(200);
    expect((await put('table/WEB_Row', {
      kind: 'table', name: 'WEB_Row', app: 'web', model: 'Custom', layer: 'CUS',
      fields: [{ name: 'code', type: 'string' }], indexes: [{ name: 'CodeIdx', fields: ['code'], unique: true }],
    })).statusCode).toBe(200);
    const before = saved();
    // Simulate an older database containing duplicates. Changing the layer forces a schema sync.
    kernel().db.exec('DROP INDEX "WEB_Row_CodeIdx"');
    for (let i = 0; i < 2; i++) kernel().context().newRecord('WEB_Row').set('code', 'same').insert();
    const response = await put('model/web/Custom', { layer: 'DEV' });
    expect(response.statusCode).toBe(422);
    expect(response.json().error).toMatch(/unique/i);
    expect(saved()).toEqual(before);
    expect(kernel().registry.getTable('WEB_Row').layer).toBe('CUS');
    await app.close();
    app = buildServer(options);
    await app.ready();
    expect(saved()).toEqual(before);
    expect(kernel().registry.getTable('WEB_Row').layer).toBe('CUS');
    expect(kernel().context().select('WEB_Row').count()).toBe(2);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
