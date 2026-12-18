import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Kernel, MetadataArtifact } from '@emu/core';
import { buildServer } from '../src/server.js';
import { hashPassword } from '../src/auth.js';
import { createMetadataPackage, type MetadataPackage } from '../src/metadataPackage.js';
import { completeTestSetup, TEST_SETUP_CODE } from './setupHelper.js';

type Auth = { cookie: string };
type Draft = { kind: string; name: string; [key: string]: unknown };

const placed = { app: 'web', model: 'ClientCustom', layer: 'CUS' };
const base = { app: 'web', model: 'Base', layer: 'DEV' };
const fn = { kind: 'function', name: 'WEB_Fn', ...base, label: 'Fn', code: 'return { ok: true };' };
const script = { kind: 'script', name: 'WEB_Script', ...base, code: '// base' };
const fnExt = { kind: 'functionExtension', name: 'WEB_ClientCustom_WEB_Fn_Extension', ...placed, function: 'WEB_Fn', code: 'return next(args);' };
const scriptExt = { kind: 'scriptExtension', name: 'WEB_ClientCustom_WEB_Script_Extension', ...placed, script: 'WEB_Script', code: '// ext' };
const executables = [fn, script, fnExt, scriptExt];
const form = { kind: 'table', name: 'WEB_Plain', ...placed, label: 'Plain', fields: [{ name: 'name', type: 'string' }] };

describe('executable metadata requires FW_SystemAdminRole', () => {
  let app: FastifyInstance;
  let admin: Auth;
  let developer: Auth;
  let outsider: Auth;

  const kernel = () => (app as unknown as { kernel: Kernel }).kernel;

  async function customizer(username: string, appName: string): Promise<Auth> {
    const ctx = kernel().context();
    const user = ctx.newRecord('FW_User').setMany({ username, passwordHash: hashPassword('Customizer-password-1'), enabled: true });
    user.insert();
    ctx.newRecord('FW_AppAccess').setMany({ userId: user.id, appName, canOpen: true, canCustomize: true }).insert();
    const login = await app.inject({ method: 'POST', url: '/api/login', payload: { username, password: 'Customizer-password-1' } });
    expect(login.statusCode).toBe(200);
    return { cookie: (login.headers['set-cookie'] as string).split(';')[0] };
  }

  const put = (headers: Auth, artifact: Draft) => app.inject({
    method: 'PUT', url: `/api/designer/artifacts/${artifact.kind}/${artifact.name}`, headers, payload: artifact,
  });
  const snapshot = async (headers: Auth = admin) => (await app.inject({ method: 'GET', url: '/api/designer/snapshot', headers })).json() as { revision: string; artifacts: MetadataArtifact[] };
  const stored = async (name: string) => (await snapshot()).artifacts.find((artifact) => artifact.name === name) as Record<string, unknown> | undefined;
  const validate = async (headers: Auth, operations: unknown[]) => app.inject({
    method: 'POST', url: '/api/designer/change-sets/validate', headers,
    payload: { version: 1, baseRevision: (await snapshot()).revision, source: 'designer', operations },
  });
  const upsert = (artifact: Draft) => ({ op: 'upsert', kind: artifact.kind, name: artifact.name, artifact });
  const importPackage = (headers: Auth, pkg: MetadataPackage) => {
    const boundary = 'emuExecutable';
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="p.json"\r\nContent-Type: application/json\r\n\r\n`),
      Buffer.from(JSON.stringify(pkg)),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return app.inject({ method: 'POST', url: '/api/designer/packages/import/preview', headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
  };
  const exportApp = async () => (await app.inject({ method: 'GET', url: '/api/designer/packages/app/web/export', headers: admin })).json() as MetadataPackage;
  const expectDenied = (response: { statusCode: number; body: string }) => {
    expect(response.statusCode, response.body).toBe(403);
    expect(response.body).toContain('FW_SystemAdminRole');
  };

  beforeAll(async () => {
    app = buildServer({ setupCode: TEST_SETUP_CODE });
    await app.ready();
    admin = await completeTestSetup(app);
    for (const [name, models] of [['web', [{ name: 'Base', layer: 'DEV' }, { name: 'ClientCustom', layer: 'CUS' }, { name: 'Extra', layer: 'CUS' }]], ['other', [{ name: 'Core', layer: 'CUS' }]]] as const) {
      expect((await put(admin, { kind: 'app', name, models })).statusCode).toBe(200);
    }
    for (const artifact of [...executables, form]) {
      const response = await put(admin, artifact);
      expect(response.statusCode, response.body).toBe(200);
    }
    developer = await customizer('developer', 'web');
    outsider = await customizer('outsider', 'other');
  });

  it('shares the three-preview limit across import and validate while isolating actors', async () => {
    const apply = (headers: Auth, previewId: string) => app.inject({
      method: 'POST', url: '/api/designer/change-sets/apply', headers, payload: { previewId, confirmation: true },
    });
    const first = await importPackage(admin, await exportApp());
    expect(first.statusCode).toBe(200);
    const other = await validate(developer, [upsert(form)]);
    expect(other.statusCode).toBe(200);
    for (let i = 0; i < 3; i++) {
      expect((await validate(admin, [upsert(form)])).statusCode).toBe(200);
    }
    expect((await apply(admin, first.json().previewId)).statusCode).toBe(410);
    expect((await apply(admin, other.json().previewId)).statusCode).toBe(403);
    expect((await apply(developer, other.json().previewId)).statusCode).toBe(200);
  });

  it('expires unused previews even when the user stays signed in', async () => {
    const preview = await validate(admin, [upsert(form)]);
    expect(preview.statusCode).toBe(200);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 601_000);
    try {
      const response = await app.inject({ method: 'POST', url: '/api/designer/change-sets/apply', headers: admin,
        payload: { previewId: preview.json().previewId, confirmation: true } });
      expect(response.statusCode).toBe(410);
    } finally {
      clock.mockRestore();
    }
  });

  it('reports whether the user may change executable metadata', async () => {
    const capability = async (headers: Auth) => (await app.inject({ method: 'GET', url: '/api/designer/capabilities', headers })).json().executableChanges;
    expect(await capability(admin)).toBe(true);
    expect(await capability(developer)).toBe(false);
  });

  it('denies a non-admin adding executables through PUT and POST', async () => {
    for (const artifact of executables) {
      const added = { ...artifact, name: `${artifact.name}New` };
      expectDenied(await put(developer, added));
      expectDenied(await app.inject({ method: 'POST', url: '/api/designer/artifacts', headers: developer, payload: added }));
      expect(await stored(added.name)).toBeUndefined();
    }
  });

  it('denies a non-admin editing code, execution mode or target', async () => {
    for (const artifact of executables) expectDenied(await put(developer, { ...artifact, code: `${artifact.code} // edited` }));
    expectDenied(await put(developer, { ...fn, executionMode: 'async' }));
    expectDenied(await put(developer, { ...fn, privileges: ['Run'] }));
    expectDenied(await put(developer, { ...fn, imageInput: { table: 'WEB_Plain', recordIdArgument: 'id' } }));
    expectDenied(await put(developer, { ...fn, model: 'Extra' }));
    expect((await stored('WEB_Fn'))?.model).toBe('Base');
    expect((await stored('WEB_Fn'))?.code).toBe(fn.code);
    expect((await stored('WEB_Fn'))?.executionMode).toBeUndefined();
  });

  it('denies a non-admin deleting executables, even under another kind in the URL', async () => {
    for (const artifact of executables) {
      expectDenied(await app.inject({ method: 'DELETE', url: `/api/designer/artifacts/${artifact.kind}/${artifact.name}`, headers: developer }));
      expectDenied(await app.inject({ method: 'DELETE', url: `/api/designer/artifacts/table/${artifact.name}`, headers: developer }));
      expect(await stored(artifact.name)).toBeDefined();
    }
  });

  it('lets a non-admin keep executables unchanged and edit other metadata', async () => {
    expect((await put(developer, { ...fn, executionMode: 'transactional' })).statusCode).toBe(200);
    expect((await put(developer, { ...fn, label: 'Renamed label' })).statusCode).toBe(200);
    expect((await put(developer, { ...form, label: 'Edited' })).statusCode).toBe(200);
    const formArtifact = { kind: 'form', name: 'WEB_PlainForm', ...placed, table: 'WEB_Plain' };
    expect((await put(developer, formArtifact)).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: '/api/designer/artifacts/form/WEB_PlainForm', headers: developer })).statusCode).toBe(200);
  });

  it('guards change sets', async () => {
    expectDenied(await validate(developer, [upsert({ ...fn, code: 'return 1;' })]));
    expectDenied(await validate(developer, [upsert({ ...script, name: 'WEB_Other' })]));
    expectDenied(await validate(developer, [{ op: 'delete', kind: 'function', name: 'WEB_Fn' }]));
    expectDenied(await validate(developer, [{ op: 'delete', kind: 'table', name: 'WEB_Script' }]));
    const allowed = await validate(developer, [upsert({ ...form, label: 'Change set' }), upsert((await stored('WEB_Fn')) as Draft)]);
    expect(allowed.statusCode, allowed.body).toBe(200);
    const applied = await app.inject({ method: 'POST', url: '/api/designer/change-sets/apply', headers: developer, payload: { previewId: allowed.json().previewId, confirmation: true, confirmHighRisk: true } });
    expect(applied.statusCode, applied.body).toBe(200);
  });

  it('guards app package import', async () => {
    const pkg = await exportApp();
    const unchanged = await importPackage(developer, pkg);
    expect(unchanged.statusCode, unchanged.body).toBe(200);
    const edited = pkg.artifacts.map((artifact) => artifact.name === 'WEB_Script' ? { ...artifact, code: '// imported' } : artifact) as MetadataArtifact[];
    expectDenied(await importPackage(developer, createMetadataPackage(pkg.frameworkVersion, pkg.scope, edited)));
    expect((await importPackage(admin, createMetadataPackage(pkg.frameworkVersion, pkg.scope, edited))).statusCode).toBe(200);
  });

  it('guards selected-model deployment that would delete executables', async () => {
    const app_ = await exportApp();
    const manifest = app_.artifacts.find((artifact) => artifact.kind === 'app') as Extract<MetadataArtifact, { kind: 'app' }>;
    const models = manifest.models!.filter((model) => model.name === 'ClientCustom');
    const pkg = createMetadataPackage(app_.frameworkVersion, { type: 'models', app: 'web', mode: 'promotion', models }, [{ ...manifest, models }]);
    expectDenied(await importPackage(developer, pkg));
  });

  it('guards model and app removal or layer changes that affect executables', async () => {
    expectDenied(await app.inject({ method: 'DELETE', url: '/api/designer/artifacts/model/web/ClientCustom', headers: developer }));
    expectDenied(await app.inject({ method: 'PUT', url: '/api/designer/artifacts/model/web/ClientCustom', headers: developer, payload: { layer: 'DEV' } }));
    expectDenied(await app.inject({ method: 'DELETE', url: '/api/designer/artifacts/app/web', headers: developer }));
    for (const artifact of executables) expect((await stored(artifact.name))?.layer).toBe(artifact.layer);
    expect((await app.inject({ method: 'PUT', url: '/api/designer/artifacts/model/web/ClientCustom', headers: developer, payload: { layer: 'CUS', label: 'Custom' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: '/api/designer/artifacts/model/web/Extra', headers: developer })).statusCode).toBe(200);
  });

  it('requires AI scope for both the original and proposed app', async () => {
    const token = await app.inject({ method: 'POST', url: '/api/system/ai-tokens', headers: admin, payload: { name: 'Other', apps: ['other'], scopes: ['propose'] } });
    const response = await app.inject({ method: 'POST', url: '/api/v1/ai/proposals', headers: { authorization: `Bearer ${token.json().token}` }, payload: {
      version: 1, baseRevision: (await snapshot()).revision, source: 'ai',
      operations: [upsert({ ...fn, app: 'other', model: 'Core' })],
    } });
    expect(response.statusCode).toBe(403);
  });

  it('retains the original app scope after a pending deletion becomes stale', async () => {
    const token = await app.inject({ method: 'POST', url: '/api/system/ai-tokens', headers: admin, payload: { name: 'Delete', apps: ['web'], scopes: ['propose'] } });
    const proposed = await app.inject({ method: 'POST', url: '/api/v1/ai/proposals', headers: { authorization: `Bearer ${token.json().token}` }, payload: {
      version: 1, baseRevision: (await snapshot()).revision, source: 'ai',
      operations: [{ op: 'delete', kind: form.kind, name: form.name }],
    } });
    expect(proposed.statusCode, proposed.body).toBe(201);
    const id = proposed.json().id;
    expect((await app.inject({ method: 'DELETE', url: '/api/designer/artifacts/table/WEB_Plain', headers: admin })).statusCode).toBe(200);
    const url = `/api/designer/ai-proposals/${id}/reject`;
    expect((await app.inject({ method: 'POST', url, headers: outsider })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers: developer })).statusCode).toBe(200);
  });

  it('shows the code diff before AI approval and restricts approval and rejection', async () => {
    const token = await app.inject({ method: 'POST', url: '/api/system/ai-tokens', headers: admin, payload: { name: 'Builder', apps: ['web'], scopes: ['inspect', 'propose'] } });
    const authorization = `Bearer ${token.json().token}`;
    const proposed = await app.inject({ method: 'POST', url: '/api/v1/ai/proposals', headers: { authorization }, payload: {
      version: 1, baseRevision: (await snapshot()).revision, source: 'ai',
      operations: [upsert({ ...fn, label: 'Renamed label', code: 'return { ai: true };' })],
    } });
    expect(proposed.statusCode, proposed.body).toBe(201);
    const id = proposed.json().id;
    const inbox = async (headers: Auth) => ((await app.inject({ method: 'GET', url: '/api/designer/ai-proposals', headers })).json().data as any[]).find((item) => item.id === id);

    expect(await inbox(developer)).toMatchObject({ canApprove: false, executableChanges: [{
      op: 'update', kind: 'function', name: 'WEB_Fn',
      before: { code: fn.code, executionMode: 'transactional' },
      after: { code: 'return { ai: true };', executionMode: 'transactional' },
    }] });
    expect((await inbox(admin)).canApprove).toBe(true);
    expect(await inbox(outsider)).toBeUndefined();

    const review = (headers: Auth, action: string) => app.inject({ method: 'POST', url: `/api/designer/ai-proposals/${id}/${action}`, headers });
    expectDenied(await review(developer, 'approve'));
    expect((await review(outsider, 'reject')).statusCode).toBe(403);
    expect((await review(outsider, 'approve')).statusCode).toBe(403);
    expect((await inbox(admin)).status).toBe('pending');
    expect((await stored('WEB_Fn'))?.code).toBe(fn.code);
    expect((await review(admin, 'approve')).statusCode).toBe(200);
    expect((await stored('WEB_Fn'))?.code).toBe('return { ai: true };');
  });
});
