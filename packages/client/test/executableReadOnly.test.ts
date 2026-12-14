import { defineComponent } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { NConfigProvider, NDialogProvider, NDropdown, NMessageProvider } from 'naive-ui';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AiProposalsPage from '../src/views/designer/AiProposalsPage.vue';
import DesignerEditPage from '../src/views/designer/DesignerEditPage.vue';
import DesignerPage from '../src/views/designer/DesignerPage.vue';
import { useDesigner } from '../src/stores/designer';
import { api } from '../src/api';

const entry = (kind: string, name: string) => ({ kind, name, artifact: { kind, name, app: 'web', model: 'Main', layer: 'CUS', code: 'return 1;' } });

function seedDesigner(canChangeExecutables: boolean) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const designer = useDesigner();
  designer.apps = [{ name: 'web', label: 'Web', models: [{ name: 'Main', layer: 'CUS' }] }];
  designer.artifacts = [entry('function', 'WEB_Fn'), entry('form', 'WEB_Form')];
  designer.canChangeExecutables = canChangeExecutables;
  designer.loaded = true;
  vi.spyOn(designer, 'load').mockResolvedValue();
  return pinia;
}

async function mountPage(page: object, path: string, props: Record<string, unknown>, pinia = createPinia()) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/designer/app/:appName/model/:modelName', component: { template: '<div />' } }, { path: '/:pathMatch(.*)*', component: { template: '<div />' } }] });
  await router.push(path);
  await router.isReady();
  const Host = defineComponent({
    components: { NConfigProvider, NDialogProvider, NMessageProvider, Page: page },
    setup: () => ({ props }),
    template: '<n-config-provider><n-dialog-provider><n-message-provider><Page v-bind="props" /></n-message-provider></n-dialog-provider></n-config-provider>',
  });
  const wrapper = mount(Host, { global: { plugins: [pinia, router] } });
  await flushPromises();
  return wrapper;
}

describe('executable code is read-only without FW_SystemAdminRole', () => {
  beforeEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ''; });

  it('loads the capability from the server and defaults to read-only', async () => {
    setActivePinia(createPinia());
    const designer = useDesigner();
    expect(designer.canChangeExecutables).toBe(false);
    vi.spyOn(api, 'get').mockImplementation(async (url) => (url === '/api/designer/capabilities'
      ? { executableChanges: true }
      : { artifacts: [], apps: [] }) as never);
    await designer.load();
    expect(designer.canChangeExecutables).toBe(true);
  });

  for (const allowed of [false, true]) {
    it(`${allowed ? 'allows' : 'blocks'} editing a function in the editor`, async () => {
      const wrapper = await mountPage(DesignerEditPage, '/designer/function/WEB_Fn', { kind: 'function', name: 'WEB_Fn' }, seedDesigner(allowed));
      expect(wrapper.find('[data-testid="designer-save"]').attributes('disabled') !== undefined).toBe(!allowed);
      expect(wrapper.find('[data-testid="artifact-code"] textarea').attributes('disabled') !== undefined).toBe(!allowed);
      expect(wrapper.text().includes('FW_SystemAdminRole')).toBe(!allowed);
    });

    it(`${allowed ? 'offers' : 'hides'} executable create and delete actions in the list`, async () => {
      const wrapper = await mountPage(DesignerPage, '/designer/app/web/model/Main?mode=advanced', {}, seedDesigner(allowed));
      const newKinds = wrapper.findAllComponents(NDropdown).map((dropdown) => (dropdown.props('options') as { key: string }[]).map((option) => option.key)).find((keys) => keys.includes('table'))!;
      for (const kind of ['script', 'scriptExtension', 'function', 'functionExtension']) expect(newKinds.includes(kind)).toBe(allowed);
      expect(wrapper.find('[data-testid="artifact-WEB_Fn"] [title="Delete"]').exists()).toBe(allowed);
      expect(wrapper.find('[data-testid="artifact-WEB_Form"] [title="Delete"]').exists()).toBe(true);
    });

    it(`shows the code diff and ${allowed ? 'enables' : 'disables'} AI approval`, async () => {
      vi.spyOn(api, 'get').mockResolvedValue({ data: [{
        id: 'p1', tokenName: 'Builder', status: 'pending', createdAt: '2026-09-03', changeSet: {},
        preview: { baseRevision: 'a', nextRevision: 'b', diff: [{ op: 'update', kind: 'function', name: 'WEB_Fn', highRisk: true }], schemaEffects: [] },
        canApprove: allowed,
        executableChanges: [{ op: 'update', kind: 'function', name: 'WEB_Fn', before: { code: 'return 1;', executionMode: 'transactional', layer: 'CUS' }, after: { code: 'return 2;', executionMode: 'async', layer: 'CUS' } }],
      }] });
      const wrapper = await mountPage(AiProposalsPage, '/designer/ai-proposals', {});
      expect(wrapper.find('[data-testid="code-before-WEB_Fn"]').text()).toContain('return 1;');
      expect(wrapper.find('[data-testid="code-after-WEB_Fn"]').text()).toContain('return 2;');
      expect(wrapper.find('[data-testid="code-after-WEB_Fn"]').text()).toContain('async');
      const approve = wrapper.findAll('button').find((button) => button.text() === 'Approve')!;
      expect(approve.attributes('disabled') !== undefined).toBe(!allowed);
    });
  }
});
