/** Thin fetch wrapper for the framework REST API. */

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  if (!res.ok) {
    let message = res.statusText;
    try {
      const payload = (await res.json()) as { error?: string; diagnostics?: { path?: string; message?: string }[]; errors?: { name?: string; error?: string }[] };
      message = payload.error ?? message;
      const details = payload.diagnostics?.map((d) => `${d.path ?? '/'}: ${d.message ?? 'Invalid value'}`) ?? payload.errors?.map((d) => `${d.name ?? 'artifact'}: ${d.error ?? 'Invalid'}`);
      if (details?.length) message += `\n${details.join('\n')}`;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, message);
  }
  return (await res.json()) as T;
}

export type Row = { id: number; [field: string]: unknown };

/**
 * Asks an export route whether it would cap its rows (`?preflight=1` returns JSON, no file).
 * Returns null when the answer is not usable, so the caller can fall back to the plain download.
 */
export async function exportPreflight(url: string): Promise<{ truncated: boolean; cap: number } | null> {
  try {
    const res = await fetch(`${url}${url.includes('?') ? '&' : '?'}preflight=1`, { credentials: 'same-origin' });
    if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) return null;
    const payload = (await res.json()) as { truncated?: unknown; cap?: unknown };
    return typeof payload.truncated === 'boolean' && typeof payload.cap === 'number' ? { truncated: payload.truncated, cap: payload.cap } : null;
  } catch {
    return null;
  }
}

export async function requestForm<T>(url: string, form: FormData): Promise<T> {
  const res = await fetch(url, { method: 'POST', body: form, credentials: 'same-origin' });
  if (!res.ok) {
    let message = res.statusText;
    try {
      const payload = await res.json() as { error?: string; diagnostics?: { path: string; message: string }[]; registryErrors?: { name: string; error: string }[] };
      message = payload.error ?? 'Package validation failed';
      const details = [...(payload.diagnostics ?? []).map(d => `${d.path}: ${d.message}`), ...(payload.registryErrors ?? []).map(d => `${d.name}: ${d.error}`)];
      if (details.length) message += `\n${details.join('\n')}`;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, message);
  }
  return (await res.json()) as T;
}

export interface ImportPreview {
  columns: string[];
  suggestedMapping: { column: string; field: string | null }[];
  rowCount: number;
  sampleRows: Record<string, unknown>[];
}

export interface ImportResult {
  inserted: number;
  updated: number;
  skipped: number;
  failed: { row: number; error: string }[];
}

export interface MetadataPackagePreview {
  preservedModels?: { name: string }[];
  schemaEffects?: { type: string; target: string }[];
  previewId: string;
  expiresAt: string;
  valid: boolean;
  destructive: boolean;
  diff: { op: 'create' | 'update' | 'delete'; kind: string; name: string; highRisk?: boolean; before?: { app?: string; model?: string }; after?: { app?: string; model?: string } }[];
  diagnostics: { path: string; code: string; message: string }[];
  warnings?: { path: string; code: string; message: string }[];
  package: {
    scope: { type: 'app'; app: string } | { type: 'model'; app: string; model: string } | { type: 'models'; app: string; mode: string; models: { name: string; layer: string }[] };
    frameworkVersion: string;
    exportedAt: string;
    artifactCount: number;
  };
}

export interface AppDataOverview {
  apps: { name: string; label: string; tables: { name: string; label: string; rows: number }[]; totalRows: number; lastOperation: { createdAt: string; action: string } | null }[];
}

export interface AppDataPreview {
  previewId: string; expiresAt: string; app: string; frameworkVersion: string; exportedAt: string;
  tables: { name: string; currentRows: number; incomingRows: number }[]; warnings: string[];
}

export interface BackupPreview {
  previewId: string; expiresAt: string;
  manifest: { frameworkVersion: string; createdAt: string; components: ('data'|'designer'|'fonts'|'files'|'archive')[]; files: { name: string; bytes: number }[] };
  components: ('data'|'designer'|'fonts'|'files'|'archive')[]; warnings: string[];
}

export const api = {
  get: <T>(url: string) => request<T>('GET', url),
  post: <T>(url: string, body?: unknown) => request<T>('POST', url, body),
  put: <T>(url: string, body?: unknown) => request<T>('PUT', url, body),
  patch: <T>(url: string, body?: unknown) => request<T>('PATCH', url, body),
  delete: <T>(url: string, body?: unknown) => request<T>('DELETE', url, body),

  list: (table: string, params: Record<string, string | number> = {}) => {
    const qs = new URLSearchParams(
      Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
    ).toString();
    return request<{ data: Row[]; total: number }>('GET', `/api/data/${table}${qs ? `?${qs}` : ''}`);
  },

  /** Triggers a browser download of the table's data (current sort/filter can be passed via params). */
  exportUrl: (table: string, format: 'csv' | 'xlsx', params: Record<string, string> = {}) => {
    const qs = new URLSearchParams({ format, ...params }).toString();
    return `/api/data/${table}/export?${qs}`;
  },

  importPreview: (table: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return requestForm<ImportPreview>(`/api/data/${table}/import/preview`, form);
  },

  importCommit: (table: string, file: File, mapping: Record<string, string>, mode: 'insert' | 'upsert', keyField?: string) => {
    const form = new FormData();
    form.append('mapping', JSON.stringify(mapping));
    form.append('mode', mode);
    if (keyField) form.append('keyField', keyField);
    form.append('file', file);
    return requestForm<ImportResult>(`/api/data/${table}/import/commit`, form);
  },

  metadataPackagePreview: (file: File) => {
    const form = new FormData();
    form.append('file', file);
    return requestForm<MetadataPackagePreview>('/api/designer/packages/import/preview', form);
  },

  validateSystemBackup: (file: File) => {
    const form = new FormData();
    form.append('file', file);
    return requestForm<{ ok: boolean; manifest: { frameworkVersion: string; createdAt: string; files: { name: string; bytes: number }[] } }>(
      '/api/system/backup/validate', form,
    );
  },
  appDataPreview: (app: string, file: File) => {
    const form = new FormData(); form.append('file', file);
    return requestForm<AppDataPreview>(`/api/system/app-data/${encodeURIComponent(app)}/import/preview`, form);
  },
  backupRestorePreview: (file: File) => {
    const form = new FormData(); form.append('file', file);
    return requestForm<BackupPreview>('/api/system/backup/restore/preview', form);
  },
};
