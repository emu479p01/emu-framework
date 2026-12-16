import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { defineComponent } from 'vue';
import { NConfigProvider, NDialogProvider, NMessageProvider } from 'naive-ui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ListPage from '../src/views/ListPage.vue';
import { api, exportPreflight } from '../src/api';
import { useMeta, type Metadata } from '../src/stores/meta';

const jsonResponse = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

describe('PU 1.4.6 export preflight (#43)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('asks the export URL for its cap with preflight=1, adding it to an existing query', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ truncated: true, cap: 50000 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(exportPreflight('/api/data/TEST_Item/export?format=csv')).resolves.toEqual({ truncated: true, cap: 50000 });
    await expect(exportPreflight('/api/data-entities/TEST/export')).resolves.toEqual({ truncated: true, cap: 50000 });
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/api/data/TEST_Item/export?format=csv&preflight=1',
      '/api/data-entities/TEST/export?preflight=1',
    ]);
  });

  it('returns null when the server gives no usable JSON, so the plain download still runs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('a,b\n1,2', { headers: { 'content-type': 'text/csv' } })));
    await expect(exportPreflight('/api/data/TEST_Item/export?format=csv')).resolves.toBeNull();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('denied', { status: 403 })));
    await expect(exportPreflight('/api/data/TEST_Item/export?format=csv')).resolves.toBeNull();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network down'); }));
    await expect(exportPreflight('/api/data/TEST_Item/export?format=csv')).resolves.toBeNull();
  });

  it('shows the cap dialog for a capped export and downloads only after Continue', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    useMeta().meta = {
      branding: { title: 'Test' }, capabilities: { designer: false, maintenance: false, tableBrowser: false },
      tables: [{ kind: 'table', name: 'TEST_Item', fields: [{ name: 'name', type: 'string', label: 'Name' }] }],
      enums: [], forms: [{ kind: 'form', name: 'TEST_ItemForm', table: 'TEST_Item', listFields: ['name'] }], reports: [],
      privileges: [], duties: [], roles: [], actions: [], frameworkMenus: [], apps: [],
    } as Metadata;
    vi.spyOn(api, 'list').mockResolvedValue({ data: [{ id: 1, name: 'Item 1' }], total: 1 });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ truncated: true, cap: 50000 })));
    const clicked: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked.push(this.getAttribute('href') ?? ''); });

    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] });
    const Host = defineComponent({
      components: { ListPage, NConfigProvider, NDialogProvider, NMessageProvider },
      template: '<n-config-provider><n-dialog-provider><n-message-provider><ListPage form-name="TEST_ItemForm" ref="page" /></n-message-provider></n-dialog-provider></n-config-provider>',
    });
    const wrapper = mount(Host, {
      global: {
        plugins: [pinia, router],
        stubs: { BusinessDataTable: { props: ['data'], template: '<div class="business-table-stub" />' }, ImportDialog: true, ActionDialog: true },
      },
    });
    await flushPromises();
    const page = wrapper.findComponent(ListPage).vm as unknown as { exportData: (format: string) => void };
    page.exportData('csv');
    await flushPromises();

    expect(document.body.textContent).toContain('Only the first 50,000 rows will be exported. Add a filter or continue');
    expect(clicked).toEqual([]);
    const continueButton = [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Continue');
    expect(continueButton).toBeDefined();
    continueButton!.click();
    await flushPromises();
    expect(clicked).toEqual(['/api/data/TEST_Item/export?format=csv']);
  });
});
