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

/** Mounts the list page for TEST_Item with one data entity rooted in it, and records each download link clicked. */
async function mountListPage() {
  const pinia = createPinia();
  setActivePinia(pinia);
  useMeta().meta = {
    branding: { title: 'Test' }, capabilities: { designer: false, maintenance: false, tableBrowser: false },
    tables: [{ kind: 'table', name: 'TEST_Item', fields: [{ name: 'name', type: 'string', label: 'Name' }] }],
    enums: [], forms: [{ kind: 'form', name: 'TEST_ItemForm', table: 'TEST_Item', listFields: ['name'] }], reports: [],
    dataEntities: [{ name: 'TEST_Entity', rootTable: 'TEST_Item' }],
    privileges: [], duties: [], roles: [], actions: [], frameworkMenus: [], apps: [],
  } as unknown as Metadata;
  vi.spyOn(api, 'list').mockResolvedValue({ data: [{ id: 1, name: 'Item 1' }], total: 1 });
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
      stubs: {
        BusinessDataTable: { props: ['data'], template: '<div class="business-table-stub" />' },
        ImportDialog: true, ActionDialog: true, DataEntityImportDialog: true,
      },
    },
  });
  await flushPromises();
  const page = wrapper.findComponent(ListPage).vm as unknown as {
    exportData: (format: string) => void;
    exportEntity: (format: 'csv' | 'xlsx') => void;
  };
  return { wrapper, page, clicked };
}

const buttonNamed = (label: string) => [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === label);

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
    const fetchMock = vi.fn(async () => jsonResponse({ truncated: true, cap: 50000 }));
    vi.stubGlobal('fetch', fetchMock);
    const { page, clicked } = await mountListPage();
    page.exportData('csv');
    await flushPromises();

    expect(document.body.textContent).toContain('Only the first 50,000 rows will be exported. Add a filter or continue');
    expect(clicked).toEqual([]);
    const continueButton = buttonNamed('Continue');
    expect(continueButton).toBeDefined();
    continueButton!.click();
    await flushPromises();
    expect(clicked).toEqual(['/api/data/TEST_Item/export?format=csv&sort=id%3Adesc']);
  });

  it('passes the applied search and sort to both the preflight and the download', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ truncated: false, cap: 50000 }));
    vi.stubGlobal('fetch', fetchMock);
    const { wrapper, page, clicked } = await mountListPage();
    await wrapper.find('[data-testid="list-search"] input').setValue('Ali');
    wrapper.findAll('button').find((button) => button.text() === 'Search')!.trigger('click');
    await flushPromises();

    page.exportData('xlsx');
    await flushPromises();

    const expectedQuery = 'format=xlsx&sort=id%3Adesc&search=Ali';
    expect(fetchMock.mock.calls.map((call) => call[0])).toContain(`/api/data/TEST_Item/export?${expectedQuery}&preflight=1`);
    expect(clicked).toEqual([`/api/data/TEST_Item/export?${expectedQuery}`]);
  });

  it('uses the same field-filter parameter as the list when a filter field is applied', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ truncated: false, cap: 50000 })));
    const { wrapper, page, clicked } = await mountListPage();
    (wrapper.findComponent(ListPage).vm as unknown as { filterField: string | null }).filterField = 'name';
    await wrapper.find('[data-testid="list-search"] input').setValue('Ali');
    wrapper.findAll('button').find((button) => button.text() === 'Search')!.trigger('click');
    await flushPromises();

    page.exportData('csv');
    await flushPromises();

    expect(clicked).toEqual(['/api/data/TEST_Item/export?format=csv&sort=id%3Adesc&filter.name.contains=Ali']);
  });

  it('describes a capped entity export without offering a filter, since an entity export has none', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ truncated: true, cap: 50000 }));
    vi.stubGlobal('fetch', fetchMock);
    const { page, clicked } = await mountListPage();
    page.exportEntity('csv');
    await flushPromises();

    expect(document.body.textContent).toContain('Only the first 50,000 rows will be exported. Continue?');
    expect(document.body.textContent).not.toContain('Add a filter');
    expect(buttonNamed('Add a filter')).toBeUndefined();
    expect(buttonNamed('Cancel')).toBeDefined();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/data-entities/TEST_Entity/export?format=csv&preflight=1');
    expect(clicked).toEqual([]);
    buttonNamed('Continue')!.click();
    await flushPromises();
    expect(clicked).toEqual(['/api/data-entities/TEST_Entity/export?format=csv']);
  });
});
