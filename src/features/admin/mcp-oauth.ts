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
import { AccessDeniedError, InvalidGrantError, InvalidTargetError, ServerError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { GITHUB_APP_CLIENT_ID, GITHUB_OWNER } from '../../config.js';
import { createLogger } from '../../logger.js';
import { appClientAuthHeader, type GitHubAuthDeps } from './mcp-auth.js';
import { ACCESS_TOKEN_TTL_S, sameResource, type MoomieTokenClaims, type MoomieTokenIssuer } from './mcp-tokens.js';

/**
 * OAuth 2.1 authorization server for MCP clients, using GitHub sign-in (via
 * the moomie GitHub App) only to learn who the user is. GitHub has no dynamic
 * client registration, so moomie registers MCP clients itself (in memory),
 * shows a consent page, and sends the user through GitHub. The resulting
 * GitHub user token is used once to confirm an active org admin, then revoked;
 * it is never stored or returned. Clients get moomie-signed tokens that only
 * work against /mcp (see mcp-tokens.ts).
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
  login: string;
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
    private readonly github: GitHubAuthDeps,
    private readonly tokens: MoomieTokenIssuer,
    private readonly mcpVerifier: OAuthTokenVerifier,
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
    if (params.resource && !sameResource(params.resource, this.tokens.audience)) {
      redirectWithParams(res, params.redirectUri, { error: 'invalid_target', error_description: 'Unknown resource', state: params.state });
      return;
    }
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

    let login: string;
    try {
      login = await this.identifyAdmin(req.query.code);
    } catch (err) {
      if (err instanceof AccessDeniedError) {
        redirectWithParams(res, pending.redirectUri, { error: 'access_denied', error_description: err.message, state: pending.state });
      } else {
        log.error('GitHub sign-in failed:', err);
        redirectWithParams(res, pending.redirectUri, { error: 'server_error', error_description: 'GitHub sign-in failed', state: pending.state });
      }
      return;
    }

    const code = randomId();
    this.codes.set(code, {
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      login,
      expiresAt: Date.now() + PENDING_TTL_MS,
    });
    log.info(`Issued MCP authorization code to "${pending.clientName}" for ${login}`);
    redirectWithParams(res, pending.redirectUri, { code, state: pending.state });
  }

  /**
   * Exchange GitHub's code, confirm the token belongs to this GitHub App and
   * an active org admin, then revoke it. Returns the GitHub login.
   */
  private async identifyAdmin(githubCode: string): Promise<string> {
    const githubToken = await this.githubCodeExchange(githubCode);
    try {
      const identity = await this.github.resolveIdentity(githubToken, 'oauth');
      if (!identity) throw new AccessDeniedError('Could not verify GitHub identity');
      if (!(await this.github.isOrgAdmin(identity.login))) {
        log.warn(`Denied MCP sign-in for ${identity.login}: not an active ${GITHUB_OWNER} org admin`);
        throw new AccessDeniedError(`${identity.login} is not an admin of ${GITHUB_OWNER}`);
      }
      return identity.login;
    } finally {
      void this.revokeGitHubToken(githubToken);
    }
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
    resource?: URL,
  ): Promise<OAuthTokens> {
    const issued = this.codes.take(authorizationCode);
    if (!issued || issued.clientId !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    if (redirectUri && redirectUri !== issued.redirectUri) throw new InvalidGrantError('redirect_uri mismatch');
    this.checkResource(resource);
    return this.issueTokens(issued.login, client.client_id);
  }

  /** Rotates the refresh token and re-checks that the user is still an org admin. */
  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, _scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    this.checkResource(resource);
    const claims = this.tokens.verify(refreshToken, 'refresh');
    if (!claims || claims.cid !== client.client_id) throw new InvalidGrantError('Invalid refresh token');

    // Mark spent before awaiting GitHub so a concurrent replay can't also succeed.
    if (!this.tokens.consumeRefresh(claims)) {
      log.warn(`MCP refresh token reuse for ${claims.sub}; revoked that sign-in's tokens`);
      throw new InvalidGrantError('Refresh token already used');
    }
    let admin: boolean;
    try {
      admin = await this.github.isOrgAdmin(claims.sub);
    } catch (err) {
      this.tokens.unconsumeRefresh(claims);
      log.error('Org admin re-check failed during MCP token refresh:', err);
      throw new ServerError('Could not verify org membership with GitHub');
    }
    if (!admin) {
      log.warn(`Refused MCP token refresh for ${claims.sub}: no longer an active ${GITHUB_OWNER} org admin`);
      this.tokens.revokeFamily(claims);
      throw new InvalidGrantError(`${claims.sub} is no longer an admin of ${GITHUB_OWNER}`);
    }
    return this.issueTokens(claims.sub, client.client_id, claims.fam);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    return this.mcpVerifier.verifyAccessToken(token);
  }

  /**
   * Revokes moomie tokens issued to this client; revoking a refresh token ends
   * the whole sign-in. Other tokens are ignored (RFC 7009).
   */
  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const access = this.tokens.verify(request.token, 'access');
    if (access) {
      if (access.cid === client.client_id) this.tokens.revoke(access);
      return;
    }
    const refresh: MoomieTokenClaims | null = this.tokens.verify(request.token, 'refresh');
    if (refresh && refresh.cid === client.client_id) this.tokens.revokeFamily(refresh);
  }

  private issueTokens(login: string, clientId: string, family?: string): OAuthTokens {
    const refresh = this.tokens.issue('refresh', login, clientId, family);
    return {
      access_token: this.tokens.issue('access', login, clientId, refresh.claims.fam).token,
      token_type: 'bearer',
      expires_in: ACCESS_TOKEN_TTL_S,
      refresh_token: refresh.token,
    };
  }

  private checkResource(resource: URL | undefined): void {
    if (resource && !sameResource(resource, this.tokens.audience)) throw new InvalidTargetError('Unknown resource');
  }

  private async githubCodeExchange(code: string): Promise<string> {
    const res = await fetch(GITHUB_TOKEN_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'moomie-bot' },
      body: new URLSearchParams({
        client_id: GITHUB_APP_CLIENT_ID,
        client_secret: process.env.GITHUB_APP_CLIENT_SECRET ?? '',
        code,
        redirect_uri: this.callbackUrl,
      }),
    });
    if (!res.ok) throw new Error(`GitHub token endpoint returned ${res.status}`);
    const data = await res.json() as GitHubTokenResponse;
    if (data.error || !data.access_token) throw new Error(`GitHub token endpoint error: ${data.error ?? 'no access_token'}`);
    return data.access_token;
  }

  private async revokeGitHubToken(token: string): Promise<void> {
    const basic = appClientAuthHeader();
    if (!basic) return;
    try {
      const res = await fetch(`https://api.github.com/applications/${GITHUB_APP_CLIENT_ID}/token`, {
        method: 'DELETE',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: basic,
          'Content-Type': 'application/json',
          'User-Agent': 'moomie-bot',
        },
        body: JSON.stringify({ access_token: token }),
      });
      if (!res.ok && res.status !== 404) log.warn(`GitHub token revocation returned ${res.status}`);
    } catch (err) {
      log.warn('GitHub token revocation failed:', err);
    }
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
