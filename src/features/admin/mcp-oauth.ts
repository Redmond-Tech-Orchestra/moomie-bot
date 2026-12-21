import crypto from 'node:crypto';
import express from 'express';
import type { Express, Request, Response } from 'express';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { InvalidGrantError, InsufficientScopeError, ServerError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { GITHUB_APP_CLIENT_ID, GITHUB_OWNER } from '../../config.js';
import { createLogger } from '../../logger.js';
import { appClientAuthHeader, type GitHubTokenVerifier } from './mcp-auth.js';

/**
 * OAuth 2.1 authorization server for MCP clients, proxying sign-in to GitHub
 * via the moomie GitHub App. GitHub has no dynamic client registration, so
 * moomie registers MCP clients itself (in memory), shows a consent page, sends
 * the user through GitHub, and hands the resulting GitHub App user token
 * (`ghu_`) back to the client. Tokens are never stored by moomie.
 */

const log = createLogger('MCPOAuth');

export const OAUTH_CALLBACK_PATH = '/oauth/callback';
const CONSENT_PATH = '/oauth/consent';
const CONSENT_COOKIE = 'moomie_mcp_consent';
// Binds the GitHub leg to the browser that approved consent, so a captured
// github.com authorize link can't be completed by someone else's browser.
const CALLBACK_COOKIE = 'moomie_mcp_callback';
const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 200;
const MAX_CLIENTS = 200;

const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';

class BoundedStore<V> {
  private readonly items = new Map<string, V & { expiresAt?: number }>();
  constructor(private readonly max: number) {}

  set(key: string, value: V & { expiresAt?: number }): void {
    const now = Date.now();
    for (const [k, v] of this.items) {
      if (v.expiresAt !== undefined && v.expiresAt <= now) this.items.delete(k);
    }
    if (this.items.size >= this.max) {
      const oldest = this.items.keys().next().value;
      if (oldest !== undefined) this.items.delete(oldest);
    }
    this.items.set(key, value);
  }

  get(key: string): (V & { expiresAt?: number }) | undefined {
    const value = this.items.get(key);
    if (value?.expiresAt !== undefined && value.expiresAt <= Date.now()) {
      this.items.delete(key);
      return undefined;
    }
    return value;
  }

  take(key: string): (V & { expiresAt?: number }) | undefined {
    const value = this.get(key);
    this.items.delete(key);
    return value;
  }
}

class InMemoryClientsStore implements OAuthRegisteredClientsStore {
  private readonly clients = new BoundedStore<OAuthClientInformationFull>(MAX_CLIENTS);

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    return this.clients.get(clientId);
  }

  registerClient(client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>): OAuthClientInformationFull {
    // The SDK's registration handler has already generated client_id.
    const full = client as OAuthClientInformationFull;
    this.clients.set(full.client_id, full);
    log.info(`Registered MCP OAuth client "${full.client_name ?? full.client_id}" (${(full.redirect_uris ?? []).join(', ')})`);
    return full;
  }
}

interface PendingAuthorization {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  consentNonce: string;
  browserNonce?: string;
}

interface IssuedCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  tokens: OAuthTokens;
}

interface GitHubTokenResponse {
  access_token?: string;
  token_type?: string;
  expires_in?: number;
  refresh_token?: string;
  error?: string;
  error_description?: string;
}

const randomId = () => crypto.randomBytes(32).toString('base64url');

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

function sameValue(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function redirectWithParams(res: Response, target: string, params: Record<string, string | undefined>): void {
  const url = new URL(target);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  res.redirect(302, url.href);
}

function noFraming(res: Response): void {
  res.set('X-Frame-Options', 'DENY');
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
}

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}
code{word-break:break-all}button{font-size:1rem;padding:.5rem 1rem;margin-right:.5rem}</style></head>
<body>${body}</body></html>`;
}

export class GitHubOAuthProxy implements OAuthServerProvider {
  readonly clientsStore = new InMemoryClientsStore();
  private readonly pending = new BoundedStore<PendingAuthorization>(MAX_PENDING);
  private readonly githubStates = new BoundedStore<PendingAuthorization>(MAX_PENDING);
  private readonly codes = new BoundedStore<IssuedCode>(MAX_PENDING);

  constructor(
    private readonly verifier: GitHubTokenVerifier,
    private readonly publicBaseUrl: string,
  ) {}

  private get callbackUrl(): string {
    return `${this.publicBaseUrl}${OAUTH_CALLBACK_PATH}`;
  }

  // SameSite=Lax so the cookie rides along on GitHub's top-level redirect back.
  private cookieOptions() {
    return {
      httpOnly: true,
      secure: this.publicBaseUrl.startsWith('https://'),
      sameSite: 'lax' as const,
      path: '/oauth',
      maxAge: PENDING_TTL_MS,
    };
  }

  /** Step 1: show moomie's own consent page before involving GitHub. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const pendingId = randomId();
    const consentNonce = randomId();
    const clientName = client.client_name || client.client_id;
    this.pending.set(pendingId, {
      clientId: client.client_id,
      clientName,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      consentNonce,
      expiresAt: Date.now() + PENDING_TTL_MS,
    });

    noFraming(res);
    res.cookie(CONSENT_COOKIE, consentNonce, this.cookieOptions());
    res.status(200).type('html').send(page('Authorize MCP client', `
<h1>Authorize MCP client</h1>
<p><strong>${escapeHtml(clientName)}</strong> wants to access the moomie MCP server.</p>
<p>After you sign in with GitHub, you will be sent back to:<br><code>${escapeHtml(params.redirectUri)}</code></p>
<p>Only approve if you just started this sign-in yourself. Access is limited to ${escapeHtml(GITHUB_OWNER)} org admins.</p>
<form method="post" action="${CONSENT_PATH}">
<input type="hidden" name="pending" value="${escapeHtml(pendingId)}">
<input type="hidden" name="nonce" value="${escapeHtml(consentNonce)}">
<button type="submit" name="action" value="approve">Continue with GitHub</button>
<button type="submit" name="action" value="deny">Cancel</button>
</form>`));
  }

  /** Step 2: consent form POST. The nonce must match this browser's cookie. */
  handleConsent(req: Request, res: Response): void {
    noFraming(res);
    const pendingId = typeof req.body?.pending === 'string' ? req.body.pending : '';
    const nonce = typeof req.body?.nonce === 'string' ? req.body.nonce : '';
    const pending = this.pending.take(pendingId);
    if (!pending || !sameValue(nonce, pending.consentNonce) || !sameValue(readCookie(req, CONSENT_COOKIE), pending.consentNonce)) {
      res.status(400).type('html').send(page('Sign-in expired', '<h1>Sign-in request expired or invalid</h1><p>Start the sign-in again from your MCP client.</p>'));
      return;
    }
    res.clearCookie(CONSENT_COOKIE, { path: '/oauth' });

    if (req.body?.action !== 'approve') {
      redirectWithParams(res, pending.redirectUri, { error: 'access_denied', state: pending.state });
      return;
    }

    const githubState = randomId();
    const browserNonce = randomId();
    this.githubStates.set(githubState, { ...pending, browserNonce, expiresAt: Date.now() + PENDING_TTL_MS });
    res.cookie(CALLBACK_COOKIE, browserNonce, this.cookieOptions());
    redirectWithParams(res, GITHUB_AUTHORIZE_URL, {
      client_id: GITHUB_APP_CLIENT_ID,
      redirect_uri: this.callbackUrl,
      state: githubState,
    });
  }

  /** Step 3: GitHub redirects back; exchange its code, check admin, issue our code. */
  async handleCallback(req: Request, res: Response): Promise<void> {
    noFraming(res);
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const pending = this.githubStates.take(state);
    if (!pending || !sameValue(readCookie(req, CALLBACK_COOKIE), pending.browserNonce)) {
      res.status(400).type('html').send(page('Sign-in expired', '<h1>Sign-in request expired or invalid</h1><p>Start the sign-in again from your MCP client.</p>'));
      return;
    }
    res.clearCookie(CALLBACK_COOKIE, { path: '/oauth' });
    if (typeof req.query.error === 'string' || typeof req.query.code !== 'string') {
      redirectWithParams(res, pending.redirectUri, { error: 'access_denied', state: pending.state });
      return;
    }

    let tokens: OAuthTokens;
    try {
      tokens = await this.githubTokenRequest({ code: req.query.code, redirect_uri: this.callbackUrl });
    } catch (err) {
      log.error('GitHub code exchange failed:', err);
      redirectWithParams(res, pending.redirectUri, { error: 'server_error', error_description: 'GitHub sign-in failed', state: pending.state });
      return;
    }

    let auth: AuthInfo;
    try {
      auth = await this.verifier.verifyAccessToken(tokens.access_token);
    } catch (err) {
      const description = err instanceof InsufficientScopeError ? err.message : 'Could not verify GitHub identity';
      redirectWithParams(res, pending.redirectUri, { error: 'access_denied', error_description: description, state: pending.state });
      return;
    }

    const code = randomId();
    this.codes.set(code, {
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      tokens,
      expiresAt: Date.now() + PENDING_TTL_MS,
    });
    log.info(`Issued MCP authorization code to "${pending.clientName}" for ${String(auth.extra?.login)}`);
    redirectWithParams(res, pending.redirectUri, { code, state: pending.state });
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const issued = this.codes.get(authorizationCode);
    if (!issued || issued.clientId !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    return issued.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const issued = this.codes.take(authorizationCode);
    if (!issued || issued.clientId !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    if (redirectUri && redirectUri !== issued.redirectUri) throw new InvalidGrantError('redirect_uri mismatch');
    return issued.tokens;
  }

  async exchangeRefreshToken(_client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    try {
      return await this.githubTokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
    } catch (err) {
      if (err instanceof InvalidGrantError) throw err;
      log.error('GitHub token refresh failed:', err);
      throw new ServerError('GitHub token refresh failed');
    }
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    return this.verifier.verifyAccessToken(token);
  }

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    this.verifier.forget(request.token);
    const basic = appClientAuthHeader();
    if (!basic || !request.token.startsWith('ghu_')) return;
    await fetch(`https://api.github.com/applications/${GITHUB_APP_CLIENT_ID}/token`, {
      method: 'DELETE',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: basic,
        'Content-Type': 'application/json',
        'User-Agent': 'moomie-bot',
      },
      body: JSON.stringify({ access_token: request.token }),
    }).catch((err) => log.warn('GitHub token revocation failed:', err));
  }

  private async githubTokenRequest(params: Record<string, string>): Promise<OAuthTokens> {
    const res = await fetch(GITHUB_TOKEN_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'moomie-bot' },
      body: new URLSearchParams({
        client_id: GITHUB_APP_CLIENT_ID,
        client_secret: process.env.GITHUB_APP_CLIENT_SECRET ?? '',
        ...params,
      }),
    });
    if (!res.ok) throw new Error(`GitHub token endpoint returned ${res.status}`);
    const data = await res.json() as GitHubTokenResponse;
    if (data.error === 'bad_verification_code' || data.error === 'bad_refresh_token') {
      throw new InvalidGrantError(data.error_description || data.error);
    }
    if (data.error || !data.access_token) throw new Error(`GitHub token endpoint error: ${data.error ?? 'no access_token'}`);
    return {
      access_token: data.access_token,
      token_type: 'bearer',
      expires_in: data.expires_in,
      refresh_token: data.refresh_token,
    };
  }
}

/** Mount the consent and GitHub callback routes for the proxy. */
export function mountOAuthProxyRoutes(app: Express, provider: GitHubOAuthProxy): void {
  app.post(CONSENT_PATH, express.urlencoded({ extended: false, limit: '8kb' }), (req, res) => provider.handleConsent(req, res));
  app.get(OAUTH_CALLBACK_PATH, (req, res) => {
    provider.handleCallback(req, res).catch((err) => {
      log.error('OAuth callback failed:', err);
      if (!res.headersSent) res.status(500).send('Sign-in failed');
    });
  });
}
