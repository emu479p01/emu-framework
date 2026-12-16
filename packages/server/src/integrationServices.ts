import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { Readable, pipeline } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import nodemailer from 'nodemailer';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { EmailSendInput, FunctionServices, HttpRequestInput, HttpResponseOutput, Kernel } from '@emu/core';

const SETTINGS_TABLE = 'FW_SystemSetting';
const SMTP_SETTING = 'smtp';
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 1024 * 1024;
const MAX_RECIPIENTS = 50;
const MAX_REDIRECTS = 5;

interface SmtpSettings {
  host: string;
  port: number;
  secure: boolean;
  username?: string;
  encryptedPassword?: string;
  fromAddress: string;
  fromName?: string;
}

export interface PublicSmtpSettings {
  configured: boolean;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  passwordConfigured: boolean;
  fromAddress: string;
  fromName: string;
}

function ensureSettingsTable(kernel: Kernel): void {
  kernel.designerDb.exec(`
    CREATE TABLE IF NOT EXISTS "${SETTINGS_TABLE}" (
      name TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      modifiedAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

async function boundedBody(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > MAX_RESPONSE_BYTES) { await response.body?.cancel(); throw new Error(`HTTP response exceeds ${MAX_RESPONSE_BYTES} bytes`); }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error(`HTTP response exceeds ${MAX_RESPONSE_BYTES} bytes`);
    }
    chunks.push(value);
  }
  const result = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(result);
}

/** Expands an IPv6 address to its eight 16-bit groups, or null when it is not valid IPv6. */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  const tail = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const octets = tail[2]!.split('.').map(Number);
    if (octets.some((octet) => octet > 255)) return null;
    text = `${tail[1]}${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array(fill).fill('0'), ...rest].map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
  return groups.length === 8 && groups.every(Number.isFinite) ? groups : null;
}

function blockedIPv4(a: number, b: number, c: number): boolean {
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && c === 0)
    || (a === 198 && (b === 18 || b === 19));
}

/** True for loopback, private, link-local, unspecified, multicast and other non-public addresses. Unparseable input is blocked. */
export function isBlockedAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return blockedIPv4(a!, b!, c!);
  }
  if (version === 6) {
    const g = ipv6Groups(address);
    if (!g) return true;
    const v4 = (high: number, low: number) => blockedIPv4(high >> 8, high & 255, low >> 8);
    if (g.slice(0, 5).every((group) => group === 0) && (g[5] === 0xffff || g[5] === 0)) return v4(g[6]!, g[7]!); // ::ffff:a.b.c.d, ::a.b.c.d, ::, ::1
    if (g[0] === 0x64 && g[1] === 0xff9b) return v4(g[6]!, g[7]!); // NAT64
    if (g[0] === 0x2002) return v4(g[1]!, g[2]!); // 6to4
    return (g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xff00) === 0xff00;
  }
  return true;
}

export type HostResolver = (hostname: string) => Promise<string[]>;
export type HttpTransport = (url: URL, init: { method: string; headers: Headers; body?: string; signal: AbortSignal; address: string; addresses: string[] }) => Promise<Response>;

const defaultResolver: HostResolver = async (hostname) => (await dnsLookup(hostname, { all: true })).map((entry) => entry.address);

/** Connects to the already-validated address only, so a second DNS answer cannot redirect the connection. */
const pinnedTransport: HttpTransport = (url, init) => new Promise((resolve, reject) => {
  const client = url.protocol === 'https:' ? https : http;
  const family = isIP(init.address);
  const requestHeaders: Record<string, string> = {};
  init.headers.forEach((value, name) => { requestHeaders[name] = value; });
  const req = client.request(url, {
    method: init.method,
    headers: requestHeaders,
    signal: init.signal,
    lookup: (_host, options, callback) => {
      if ((options as { all?: boolean }).all) (callback as unknown as (error: null, list: { address: string; family: number }[]) => void)(null, init.addresses.map((address) => ({ address, family: isIP(address) })));
      else callback(null, init.address, family);
    },
  }, (res) => {
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item);
      const status = res.statusCode ?? 502;
      if ([204, 205, 304].includes(status)) { res.resume(); resolve(new Response(null, { status, headers })); return; }
      const encoding = headers.get('content-encoding')?.toLowerCase();
      const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'br' ? createBrotliDecompress() : encoding === 'deflate' ? createInflate() : null;
      if (decoder) pipeline(res, decoder, (error) => { if (error) reject(error); });
      resolve(new Response(Readable.toWeb(decoder ?? res) as ReadableStream<Uint8Array>, { status, headers }));
    } catch (error) {
      res.destroy();
      reject(error);
    }
  });
  req.on('error', reject);
  req.end(init.body);
});

const hooks: { resolve: HostResolver; transport: HttpTransport } = { resolve: defaultResolver, transport: pinnedTransport };

/** Test seam: replaces DNS resolution and the network transport. Call with no argument to restore the defaults. */
export function setHttpHooksForTest(next?: Partial<typeof hooks>): void {
  hooks.resolve = next?.resolve ?? defaultResolver;
  hooks.transport = next?.transport ?? pinnedTransport;
}

/** Resolves the host once and returns the address to connect to, refusing hosts that are or resolve to non-public addresses. */
async function publicAddresses(url: URL): Promise<string[]> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [host] : await hooks.resolve(host);
  if (addresses.length === 0) throw new Error(`Could not resolve ${host}`);
  if (addresses.some(isBlockedAddress)) throw new Error('Requests to private, loopback or link-local addresses are not allowed');
  return addresses;
}

export async function httpRequest(input: HttpRequestInput): Promise<HttpResponseOutput> {
  let url = new URL(input.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only HTTP and HTTPS URLs are supported');
  if (input.json !== undefined && input.text !== undefined) throw new Error('Specify either json or text, not both');
  const timeoutMs = Math.max(1, Math.min(Number(input.timeoutMs ?? DEFAULT_TIMEOUT_MS), MAX_TIMEOUT_MS));
  const signal = AbortSignal.timeout(timeoutMs);
  let headers = new Headers(input.headers ?? {});
  let body: string | undefined;
  if (input.json !== undefined) {
    headers.set('content-type', headers.get('content-type') ?? 'application/json');
    body = JSON.stringify(input.json);
  } else if (input.text !== undefined) body = input.text;
  let method = String(input.method ?? (body === undefined ? 'GET' : 'POST')).toUpperCase();
  let response: Response;
  for (let hop = 0; ; hop += 1) {
    const addresses = await publicAddresses(url);
    response = await hooks.transport(url, { method, headers, body, signal, address: addresses[0]!, addresses });
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
    await response.body?.cancel();
    if (hop >= MAX_REDIRECTS) throw new Error(`HTTP request exceeded ${MAX_REDIRECTS} redirects`);
    const next = new URL(location, url);
    if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new Error('Only HTTP and HTTPS URLs are supported');
    if (next.origin !== url.origin) {
      headers = new Headers(headers);
      for (const name of ['authorization', 'cookie', 'proxy-authorization']) headers.delete(name);
    }
    // A HEAD request keeps its method across 303, so only other methods switch to GET.
    if ((response.status === 303 && method !== 'HEAD') || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET'; body = undefined;
      headers = new Headers(headers); headers.delete('content-type'); headers.delete('content-length');
    }
    url = next; // the next loop iteration validates and pins this hop's address before connecting
  }
  const text = await boundedBody(response);
  let json: unknown | null = null;
  if (text) { try { json = JSON.parse(text); } catch { /* non-JSON body */ } }
  const outputHeaders: Record<string, string> = {};
  response.headers.forEach((value, name) => { outputHeaders[name] = value; });
  return { status: response.status, ok: response.ok, headers: outputHeaders, text, json };
}

function addresses(value: string | string[] | undefined): string[] {
  if (!value) return [];
  return (Array.isArray(value) ? value : [value]).map((entry) => entry.trim()).filter(Boolean);
}

export function createIntegrationManager(kernel: Kernel, designerDbPath?: string) {
  void designerDbPath;
  ensureSettingsTable(kernel);
  const readSettings = (): SmtpSettings | null => {
    const row = kernel.designerDb.prepare(`SELECT value FROM "${SETTINGS_TABLE}" WHERE name = ?`).get(SMTP_SETTING) as { value: string } | undefined;
    if (!row) return null;
    try { return JSON.parse(row.value) as SmtpSettings; } catch { return null; }
  };
  const publicSettings = (): PublicSmtpSettings => {
    const value = readSettings();
    return {
      configured: Boolean(value?.host && value.fromAddress), host: value?.host ?? '', port: value?.port ?? 587,
      secure: value?.secure ?? false, username: value?.username ?? '', passwordConfigured: Boolean(value?.encryptedPassword),
      fromAddress: value?.fromAddress ?? '', fromName: value?.fromName ?? '',
    };
  };
  const saveSettings = (input: { host?: string; port?: number; secure?: boolean; username?: string; password?: string; fromAddress?: string; fromName?: string }): PublicSmtpSettings => {
    const existing = readSettings();
    const host = String(input.host ?? '').trim();
    const port = Number(input.port ?? 587);
    const fromAddress = String(input.fromAddress ?? '').trim();
    if (!host || !fromAddress) throw Object.assign(new Error('SMTP host and sender address are required'), { statusCode: 422 });
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Object.assign(new Error('SMTP port must be between 1 and 65535'), { statusCode: 422 });
    const settings: SmtpSettings = {
      host, port, secure: Boolean(input.secure), username: String(input.username ?? '').trim() || undefined,
      encryptedPassword: input.password ? kernel.fieldEncryption.encrypt(input.password) : existing?.encryptedPassword,
      fromAddress, fromName: String(input.fromName ?? '').trim() || undefined,
    };
    kernel.designerDb.prepare(`INSERT INTO "${SETTINGS_TABLE}"(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value, modifiedAt=CURRENT_TIMESTAMP`).run(SMTP_SETTING, JSON.stringify(settings));
    return publicSettings();
  };
  const transport = () => {
    const settings = readSettings();
    if (!settings?.host || !settings.fromAddress) throw Object.assign(new Error('SMTP is not configured'), { statusCode: 503 });
    const password = settings.encryptedPassword ? kernel.fieldEncryption.decrypt(settings.encryptedPassword) : undefined;
    return {
      settings,
      client: nodemailer.createTransport({
        host: settings.host, port: settings.port, secure: settings.secure,
        auth: settings.username ? { user: settings.username, pass: password ?? '' } : undefined,
        connectionTimeout: DEFAULT_TIMEOUT_MS, greetingTimeout: DEFAULT_TIMEOUT_MS, socketTimeout: DEFAULT_TIMEOUT_MS,
        tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
      }),
    };
  };
  const send = async (input: EmailSendInput) => {
    const to = addresses(input.to); const cc = addresses(input.cc); const bcc = addresses(input.bcc);
    if (to.length === 0) throw new Error('At least one To recipient is required');
    if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) throw new Error(`Email is limited to ${MAX_RECIPIENTS} recipients`);
    if (!input.subject?.trim()) throw new Error('Email subject is required');
    if (!input.text && !input.html) throw new Error('Email text or html body is required');
    if (Buffer.byteLength(`${input.subject}${input.text ?? ''}${input.html ?? ''}`, 'utf8') > MAX_MESSAGE_BYTES) throw new Error(`Email content exceeds ${MAX_MESSAGE_BYTES} bytes`);
    const { settings, client } = transport();
    const from = settings.fromName ? { name: settings.fromName, address: settings.fromAddress } : settings.fromAddress;
    const info = await client.sendMail({ from, to, cc, bcc, replyTo: input.replyTo, subject: input.subject, text: input.text, html: input.html });
    return { messageId: info.messageId, accepted: (info.accepted ?? []).map(String), rejected: (info.rejected ?? []).map(String) };
  };
  const services: FunctionServices = { http: { request: httpRequest }, email: { send } };
  return { services, publicSettings, saveSettings, verify: async () => { const { client } = transport(); return client.verify(); }, send };
}

export function registerIntegrationRoutes(
  app: FastifyInstance,
  manager: ReturnType<typeof createIntegrationManager>,
  requireAdmin: (req: FastifyRequest) => string,
): void {
  app.get('/api/system/integrations/smtp', (req) => { requireAdmin(req); return manager.publicSettings(); });
  app.put<{ Body: Parameters<typeof manager.saveSettings>[0] }>('/api/system/integrations/smtp', (req) => { requireAdmin(req); return manager.saveSettings(req.body ?? {}); });
  app.post('/api/system/integrations/smtp/verify', async (req) => { requireAdmin(req); await manager.verify(); return { ok: true }; });
  app.post<{ Body: { to?: string } }>('/api/system/integrations/smtp/test', async (req) => {
    requireAdmin(req);
    const to = String(req.body?.to ?? '').trim();
    if (!to) throw Object.assign(new Error('Test recipient is required'), { statusCode: 422 });
    return manager.send({ to, subject: 'EmuFramework SMTP test', text: 'SMTP configuration is working.', html: '<p>SMTP configuration is working.</p>' });
  });
}
