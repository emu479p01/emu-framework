import { afterEach, describe, expect, it } from 'vitest';
import { httpRequest, isBlockedAddress, setHttpHooksForTest, type HttpTransport } from '../src/integrationServices.js';

afterEach(() => setHttpHooksForTest());

const request = (url: string) => httpRequest({ url, timeoutMs: 2000 });
const redirectTo = (location: string): HttpTransport => async () => new Response(null, { status: 302, headers: { location } });

describe('PU 1.4.5 integration URL checks (M1)', () => {
  it.each(['127.0.0.1', '10.2.3.4', '169.254.169.254', '172.16.0.1', '192.168.1.1', '0.0.0.0', '100.64.0.1', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1'])('blocks %s', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });
  it.each(['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111'])('allows %s', (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });

  it.each(['http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data', 'http://10.0.0.5:8080/x', 'http://[::1]/', 'http://0x7f.1/', 'http://2130706433/'])('refuses %s', async (url) => {
    let connected = false;
    setHttpHooksForTest({ transport: async () => { connected = true; return new Response('x'); } });
    await expect(request(url)).rejects.toThrow(/private, loopback or link-local/);
    expect(connected).toBe(false);
  });

  it('refuses a public name that resolves to a private address', async () => {
    setHttpHooksForTest({ resolve: async () => ['93.184.216.34', '10.0.0.9'], transport: async () => new Response('x') });
    await expect(request('https://rebind.example.test/')).rejects.toThrow(/private, loopback or link-local/);
  });

  it('checks every redirect hop', async () => {
    for (const target of ['http://127.0.0.1/admin', 'http://169.254.169.254/', 'http://10.0.0.1/']) {
      setHttpHooksForTest({ resolve: async (host) => [host === 'public.example.test' ? '93.184.216.34' : host], transport: redirectTo(target) });
      await expect(request('https://public.example.test/start')).rejects.toThrow(/private, loopback or link-local/);
    }
    // A redirect to a hostname that resolves privately is also refused.
    setHttpHooksForTest({ resolve: async (host) => [host === 'public.example.test' ? '93.184.216.34' : '10.0.0.1'], transport: redirectTo('https://internal.example.test/') });
    await expect(request('https://public.example.test/start')).rejects.toThrow(/private, loopback or link-local/);
  });

  it('follows a public redirect, connects to the validated address, and limits hops', async () => {
    const seen: string[] = [];
    setHttpHooksForTest({
      resolve: async () => ['93.184.216.34'],
      transport: async (url, init) => { seen.push(`${url.href}@${init.address}`); return url.pathname === '/final' ? new Response('done', { status: 200 }) : new Response(null, { status: 301, headers: { location: '/final' } }); },
    });
    const response = await request('https://public.example.test/start');
    expect(response.text).toBe('done');
    expect(seen).toEqual(['https://public.example.test/start@93.184.216.34', 'https://public.example.test/final@93.184.216.34']);
    setHttpHooksForTest({ resolve: async () => ['93.184.216.34'], transport: redirectTo('/again') });
    await expect(request('https://public.example.test/loop')).rejects.toThrow(/redirects/);
  });
});
