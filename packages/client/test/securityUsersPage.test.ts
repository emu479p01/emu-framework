import { defineComponent } from 'vue';
import { createPinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { NConfigProvider, NDialogProvider, NMessageProvider } from 'naive-ui';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SecurityUsersPage from '../src/views/SecurityUsersPage.vue';
import { api } from '../src/api';

const users = [
  { id: 7, username: 'legacy-fw', displayName: 'Legacy', enabled: true, roles: ['FW_FrameworkUser'], appAccess: [{ appName: 'erp', canOpen: true, canCustomize: false }] },
  { id: 8, username: 'regranted', displayName: '', enabled: true, roles: [], appAccess: [{ appName: 'erp', canOpen: false, canCustomize: true }] },
];
const revocations = [
  { id: 1, userId: 7, username: 'legacy-fw', appName: 'erp', revokedAt: '2026-12-14 10:00:00' },
  { id: 2, userId: 8, username: 'regranted', appName: 'erp', revokedAt: '2026-12-14 10:00:00' },
];

function mockApi() {
  vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
    if (url === '/api/system/security/catalog') return { roles: [{ name: 'FW_FrameworkUser', label: 'Framework user', legacy: true }], apps: [{ name: 'erp', label: 'Mini ERP' }] };
    if (url === '/api/system/security/users') return { data: users };
    if (url === '/api/system/security/access-revocations') return { data: revocations };
    return { data: [] };
  });
}

function mountPage() {
  const Host = defineComponent({
    components: { SecurityUsersPage, NConfigProvider, NDialogProvider, NMessageProvider },
    template: '<n-config-provider><n-dialog-provider><n-message-provider><SecurityUsersPage /></n-message-provider></n-dialog-provider></n-config-provider>',
  });
  return mount(Host, { attachTo: document.body, global: { plugins: [createPinia()] } });
}

describe('Users & Security: Customize removed during upgrade', () => {
  beforeEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ''; });

  it('lists removed Customize grants with their current status and opens the user editor to regrant', async () => {
    mockApi();
    const wrapper = mountPage();
    await flushPromises();

    expect(api.get).toHaveBeenCalledWith('/api/system/security/access-revocations');
    expect(wrapper.text()).toContain('Customize removed during upgrade');
    const revocationRows = wrapper.findAll('.n-alert tbody tr');
    const legacyRow = revocationRows.find((row) => row.text().startsWith('legacy-fw'))!;
    expect(legacyRow.text()).toContain('Customize removed');
    const regrantedRow = revocationRows.find((row) => row.text().startsWith('regranted'))!;
    expect(regrantedRow.text()).toContain('Customize regranted');

    await legacyRow.findAll('button').find((button) => button.text() === 'Edit access')!.trigger('click');
    await flushPromises();
    expect(document.body.textContent).toContain('Edit user');
    // The existing editor starts from the user's current grants: Customize stays unchecked until regranted.
    const modalRow = [...document.body.querySelectorAll('.n-modal tbody tr')].find((row) => row.textContent?.includes('erp'))!;
    const [openBox, customizeBox] = [...modalRow.querySelectorAll('[role="checkbox"]')];
    expect(openBox.getAttribute('aria-checked')).toBe('true');
    expect(customizeBox.getAttribute('aria-checked')).toBe('false');
  });

  it('hides the removed-grants list when there is nothing to review', async () => {
    vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
      if (url === '/api/system/security/catalog') return { roles: [], apps: [] };
      if (url === '/api/system/security/users') return { data: [] };
      if (url === '/api/system/security/access-revocations') return { data: [] };
      return { data: [] };
    });
    const wrapper = mountPage();
    await flushPromises();
    expect(wrapper.text()).not.toContain('Customize removed during upgrade');
  });
});
