import crypto from 'node:crypto';
import type { DocumentsConfig } from './config.js';

/**
 * Minimal Microsoft Graph client for app-only, read-only calls. Tokens are
 * cached in memory only. `fetchImpl` is injectable so tests can mock HTTP.
 */

export const GRAPH_ROOT = 'https://graph.microsoft.com/v1.0';
const LOGIN_ROOT = 'https://login.microsoftonline.com';
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RETRY_AFTER_MS = 5_000;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class GraphError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = 'GraphError';
  }
}

export interface GraphClient {
  /** GET a Graph path (`/drives/...`) or an `@odata.nextLink` URL on graph.microsoft.com. */
  getJson<T>(pathOrUrl: string): Promise<T>;
  /** Download an item's bytes via `{itemPath}/content`, refusing anything over `maxBytes`. */
  download(itemPath: string, maxBytes: number): Promise<Uint8Array>;
}

export function createGraphClient(
  config: DocumentsConfig,
  fetchImpl: FetchLike = fetch,
  now: () => number = Date.now,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): GraphClient {
  let cached: { token: string; expiresAt: number } | null = null;
  let pending: Promise<string> | null = null;

  async function fetchToken(): Promise<string> {
    const tokenUrl = `${LOGIN_ROOT}/${encodeURIComponent(config.tenantId)}/oauth2/v2.0/token`;
    const form = new URLSearchParams({
      client_id: config.clientId,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    });
    if (config.credential.kind === 'secret') {
      form.set('client_secret', config.credential.clientSecret);
    } else {
      form.set('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
      form.set('client_assertion', buildClientAssertion(config, tokenUrl, now()));
    }
    const res = await fetchWithNetworkRetry(fetchImpl, tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    }, sleep);
    const body = await res.json().catch(() => ({})) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!res.ok || !body.access_token) {
      // error_description carries AADSTS codes that explain bad secrets, missing consent, etc.
      const detail = body.error_description?.split('\n')[0] ?? body.error ?? `HTTP ${res.status}`;
      throw new GraphError(`Microsoft sign-in failed: ${detail}`, res.status, body.error);
    }
    const lifetimeMs = Math.max(60, Number(body.expires_in) || 3600) * 1000;
    cached = { token: body.access_token, expiresAt: now() + lifetimeMs - 120_000 };
    return body.access_token;
  }

  async function getToken(): Promise<string> {
    if (cached && cached.expiresAt > now()) return cached.token;
    pending ??= fetchToken().finally(() => { pending = null; });
    return pending;
  }

  function resolveUrl(pathOrUrl: string): string {
    if (pathOrUrl.startsWith('/')) return `${GRAPH_ROOT}${pathOrUrl}`;
    // Only ever send the bearer token to Graph itself.
    if (pathOrUrl.startsWith(`${GRAPH_ROOT}/`)) return pathOrUrl;
    throw new Error('refusing to call a non-Graph URL with Graph credentials');
  }

  async function graphFetch(pathOrUrl: string, init: RequestInit = {}): Promise<Response> {
    const url = resolveUrl(pathOrUrl);
    for (let attempt = 0; ; attempt++) {
      const token = await getToken();
      const res = await fetchWithNetworkRetry(fetchImpl, url, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` },
      }, sleep);
      if (res.status === 401 && attempt === 0) {
        cached = null;
        continue;
      }
      if ((res.status === 429 || res.status === 503 || res.status === 504) && attempt === 0) {
        const retryAfter = Number(res.headers.get('retry-after'));
        await sleep(Math.min(MAX_RETRY_AFTER_MS, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000));
        continue;
      }
      return res;
    }
  }

  async function failure(res: Response): Promise<GraphError> {
    const body = await res.json().catch(() => ({})) as { error?: { code?: string; message?: string } };
    const code = body.error?.code;
    const message = body.error?.message;
    if (res.status === 401) return new GraphError('Graph rejected Moomie\'s credentials', 401, code);
    if (res.status === 403) {
      return new GraphError('Moomie does not have access to that (the app needs a read grant on this site or library)', 403, code);
    }
    if (res.status === 404) return new GraphError('not found in the document library', 404, code);
    return new GraphError(`Graph request failed (HTTP ${res.status}${message ? `: ${message}` : ''})`, res.status, code);
  }

  return {
    async getJson<T>(pathOrUrl: string): Promise<T> {
      const res = await graphFetch(pathOrUrl, { headers: { Accept: 'application/json' } });
      if (!res.ok) throw await failure(res);
      return await res.json() as T;
    },

    async download(itemPath: string, maxBytes: number): Promise<Uint8Array> {
      // Graph answers /content with a 302 to a short-lived pre-authenticated
      // URL. Follow it ourselves so the bearer token never leaves Graph.
      let res = await graphFetch(`${itemPath}/content`, { redirect: 'manual' });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location || !location.startsWith('https://')) throw new GraphError('download redirect was missing or not HTTPS', res.status);
        res = await fetchWithNetworkRetry(fetchImpl, location, {}, sleep);
      }
      if (!res.ok) throw await failure(res);
      return readLimited(res, maxBytes);
    },
  };
}

/**
 * Retry network-level failures (e.g. ECONNRESET, which SharePoint sends for a
 * few seconds when it pushes back on a busy app) with backoff. Timeouts are
 * not retried. All calls are idempotent GETs or the token POST.
 */
async function fetchWithNetworkRetry(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  sleep: (ms: number) => Promise<void>,
): Promise<Response> {
  const backoffMs = [500, 1500, 3000];
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      if (timedOut || attempt >= backoffMs.length) throw err;
      await sleep(backoffMs[attempt]);
    }
  }
}

export async function readLimited(res: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new GraphError(`file is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB read limit`, 413);
  }
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new GraphError(`file is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB read limit`, 413);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Signed JWT client assertion for certificate auth (PS256 with an `x5t#S256` header). */
export function buildClientAssertion(config: DocumentsConfig, audience: string, nowMs: number): string {
  if (config.credential.kind !== 'certificate') throw new Error('certificate credential required');
  const issuedAt = Math.floor(nowMs / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'PS256', typ: 'JWT', 'x5t#S256': config.credential.thumbprintSha256 });
  const payload = encode({
    aud: audience,
    iss: config.clientId,
    sub: config.clientId,
    jti: crypto.randomUUID(),
    nbf: issuedAt,
    iat: issuedAt,
    exp: issuedAt + 600,
  });
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${payload}`), {
    key: config.credential.privateKey,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
  }).toString('base64url');
  return `${header}.${payload}.${signature}`;
}
