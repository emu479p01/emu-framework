import { afterEach, describe, expect, it } from 'vitest';
import { httpRequest, setHttpHooksForTest, type HttpTransport } from '../src/integrationServices.js';

afterEach(() => setHttpHooksForTest());

const publicResolve = async () => ['93.184.216.34'];

interface Hop { method: string; path: string; origin: string; body?: string; authorization: string | null; cookie: string | null }

/** Records every hop. The first hop answers with the given redirect status; the next one answers 200. */
function recordHops(status: number, location: string): { hops: Hop[]; transport: HttpTransport } {
  const hops: Hop[] = [];
  const transport: HttpTransport = async (url, init) => {
    hops.push({ method: init.method, path: url.pathname, origin: url.origin, body: init.body, authorization: init.headers.get('authorization'), cookie: init.headers.get('cookie') });
    return hops.length === 1
      ? new Response(null, { status, headers: { location } })
      : new Response(null, { status: 200 });
  };
  return { hops, transport };
}

describe('PU 1.4.6 integration redirect methods (#56)', () => {
  it('keeps HEAD as HEAD across a 303 redirect', async () => {
    const { hops, transport } = recordHops(303, '/final');
    setHttpHooksForTest({ resolve: publicResolve, transport });
    const response = await httpRequest({ url: 'https://public.example.test/start', method: 'HEAD', timeoutMs: 2000 });
    expect(response.status).toBe(200);
    expect(hops.map((hop) => [hop.method, hop.path])).toEqual([['HEAD', '/start'], ['HEAD', '/final']]);
  });

  it('turns POST into GET across a 303 redirect and drops the body', async () => {
    const { hops, transport } = recordHops(303, '/final');
    setHttpHooksForTest({ resolve: publicResolve, transport });
    await httpRequest({ url: 'https://public.example.test/start', method: 'POST', text: 'payload', timeoutMs: 2000 });
    expect(hops.map((hop) => [hop.method, hop.path, hop.body])).toEqual([['POST', '/start', 'payload'], ['GET', '/final', undefined]]);
  });

  it('keeps the existing 302 behaviour: POST becomes GET, HEAD stays HEAD', async () => {
    const posted = recordHops(302, '/final');
    setHttpHooksForTest({ resolve: publicResolve, transport: posted.transport });
    await httpRequest({ url: 'https://public.example.test/start', method: 'POST', text: 'x', timeoutMs: 2000 });
    expect(posted.hops.map((hop) => hop.method)).toEqual(['POST', 'GET']);

    const headed = recordHops(302, '/final');
    setHttpHooksForTest({ resolve: publicResolve, transport: headed.transport });
    await httpRequest({ url: 'https://public.example.test/start', method: 'HEAD', timeoutMs: 2000 });
    expect(headed.hops.map((hop) => hop.method)).toEqual(['HEAD', 'HEAD']);
  });

  it('drops credentials on a cross-origin 303 hop and keeps them on a same-origin one', async () => {
    const cross = recordHops(303, 'https://other.example.test/final');
    setHttpHooksForTest({ resolve: publicResolve, transport: cross.transport });
    await httpRequest({ url: 'https://public.example.test/start', method: 'HEAD', headers: { authorization: 'Bearer secret', cookie: 'session=1' }, timeoutMs: 2000 });
    expect(cross.hops[0]).toEqual(expect.objectContaining({ authorization: 'Bearer secret', cookie: 'session=1' }));
    expect(cross.hops[1]).toEqual(expect.objectContaining({ origin: 'https://other.example.test', authorization: null, cookie: null }));

    const same = recordHops(303, '/final');
    setHttpHooksForTest({ resolve: publicResolve, transport: same.transport });
    await httpRequest({ url: 'https://public.example.test/start', method: 'HEAD', headers: { authorization: 'Bearer secret', cookie: 'session=1' }, timeoutMs: 2000 });
    expect(same.hops[1]).toEqual(expect.objectContaining({ origin: 'https://public.example.test', authorization: 'Bearer secret', cookie: 'session=1' }));
  });
});
