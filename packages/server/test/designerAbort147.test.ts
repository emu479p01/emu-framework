import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Kernel } from '@emu/core';
import { buildServer } from '../src/server.js';
import { completeTestSetup, TEST_SETUP_CODE } from './setupHelper.js';

const kernelOf = (app: FastifyInstance) => (app as unknown as { kernel: Kernel }).kernel;

describe('PU 1.4.7 designer apply abort rollback', () => {
  let app: FastifyInstance;
  let kernel: Kernel;
  let admin: { cookie: string };

  beforeEach(async () => {
    app = buildServer({ setupCode: TEST_SETUP_CODE });
    await app.ready();
    admin = await completeTestSetup(app);
    kernel = kernelOf(app);
    const created = await app.inject({ method: 'PUT', url: '/api/designer/artifacts/app/abortapp', headers: admin, payload: { kind: 'app', name: 'abortapp', label: 'Abort app', models: [{ name: 'Main', layer: 'CUS' }] } });
    expect(created.statusCode).toBe(200);
  });

  afterEach(async () => app.close());

  const aborted = [{ kind: 'table', name: 'abort-trigger', error: 'apply aborted', applyAborted: true }];

  it('rolls back artifact deletion and keeps the stored artifact and registry on apply abort', async () => {
    const payload = { kind: 'table', name: 'ABORTAPP_Keep', app: 'abortapp', model: 'Main', fields: [{ name: 'title', type: 'string' }] };
    expect((await app.inject({ method: 'PUT', url: '/api/designer/artifacts/table/ABORTAPP_Keep', headers: admin, payload })).statusCode).toBe(200);
    const apply = vi.spyOn(kernel, 'applyWebArtifacts').mockReturnValue(aborted);
    const response = await app.inject({ method: 'DELETE', url: '/api/designer/artifacts/table/ABORTAPP_Keep', headers: admin });
    expect(response.statusCode).toBe(422);
    expect(kernel.designerContext().select('FW_WebArtifact').whereEq({ name: 'ABORTAPP_Keep' }).firstOnly()).toBeTruthy();
    expect(kernel.registry.getTable('ABORTAPP_Keep')).toBeTruthy();
    apply.mockRestore();
  });

  it('rolls back app cascade deletion on apply abort', async () => {
    const payload = { kind: 'table', name: 'ABORTAPP_Cascade', app: 'abortapp', model: 'Main', fields: [{ name: 'title', type: 'string' }] };
    expect((await app.inject({ method: 'PUT', url: '/api/designer/artifacts/table/ABORTAPP_Cascade', headers: admin, payload })).statusCode).toBe(200);
    vi.spyOn(kernel, 'applyWebArtifacts').mockReturnValue(aborted);
    const response = await app.inject({ method: 'DELETE', url: '/api/designer/artifacts/app/abortapp', headers: admin });
    expect(response.statusCode).toBe(422);
    expect(kernel.designerContext().select('FW_WebArtifact').whereEq({ name: 'abortapp' }).firstOnly()).toBeTruthy();
    expect(kernel.designerContext().select('FW_WebArtifact').whereEq({ name: 'ABORTAPP_Cascade' }).firstOnly()).toBeTruthy();
  });

  it('rolls back model PUT on apply abort', async () => {
    vi.spyOn(kernel, 'applyWebArtifacts').mockReturnValue(aborted);
    const response = await app.inject({ method: 'PUT', url: '/api/designer/artifacts/model/abortapp/Added', headers: admin, payload: { layer: 'CUS' } });
    expect(response.statusCode).toBe(422);
    const manifest = JSON.parse(kernel.designerContext().select('FW_WebArtifact').whereEq({ name: 'abortapp' }).firstOnly()!.f.json as string);
    expect(manifest.models.some((model: { name: string }) => model.name === 'Added')).toBe(false);
  });

  it('rolls back model DELETE on apply abort', async () => {
    const payload = { kind: 'table', name: 'ABORTAPP_ModelArtifact', app: 'abortapp', model: 'Main', fields: [{ name: 'title', type: 'string' }] };
    expect((await app.inject({ method: 'PUT', url: '/api/designer/artifacts/table/ABORTAPP_ModelArtifact', headers: admin, payload })).statusCode).toBe(200);
    vi.spyOn(kernel, 'applyWebArtifacts').mockReturnValue(aborted);
    const response = await app.inject({ method: 'DELETE', url: '/api/designer/artifacts/model/abortapp/Main', headers: admin });
    expect(response.statusCode).toBe(422);
    expect(kernel.designerContext().select('FW_WebArtifact').whereEq({ name: 'ABORTAPP_ModelArtifact' }).firstOnly()).toBeTruthy();
    const manifest = JSON.parse(kernel.designerContext().select('FW_WebArtifact').whereEq({ name: 'abortapp' }).firstOnly()!.f.json as string);
    expect(manifest.models.some((model: { name: string }) => model.name === 'Main')).toBe(true);
  });

  it('commits a model when an unrelated diagnostic does not abort the apply', async () => {
    const apply = kernel.applyWebArtifacts.bind(kernel);
    const diagnostic = { kind: 'form', name: 'WEB_Unrelated', error: 'Missing table' };
    vi.spyOn(kernel, 'applyWebArtifacts').mockImplementationOnce((artifacts) => [...apply(artifacts), diagnostic]);
    const response = await app.inject({
      method: 'PUT', url: '/api/designer/artifacts/model/abortapp/Added', headers: admin, payload: { layer: 'CUS' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, errors: [diagnostic] });
    const row = kernel.designerContext().select('FW_WebArtifact').whereEq({ name: 'abortapp' }).firstOnly()!;
    expect(JSON.parse(String(row.f.json)).models).toContainEqual(expect.objectContaining({ name: 'Added' }));
  });
});
