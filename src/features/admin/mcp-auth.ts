import crypto from 'node:crypto';
import type { RequestHandler } from 'express';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import {
  InsufficientScopeError,
  InvalidTokenError,
  ServerError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { getOctokit } from '../coding/github-client.js';
import { GITHUB_APP_CLIENT_ID, GITHUB_OWNER } from '../../config.js';
import { createLogger } from '../../logger.js';
import { isDirectLoopbackRequest } from './request-origin.js';
import { isMoomieAccessToken, type MoomieTokenIssuer } from './mcp-tokens.js';

/**
 * MCP authorization. A bearer token for /mcp is accepted if it is either
 *  - a moomie access token (`mcp_at.`) from the MCP OAuth flow, which moomie
 *    signs itself after GitHub sign-in confirmed an org admin (mcp-tokens.ts), or
 *  - a personal access token (`github_pat_` / `ghp_`) for headless agents,
 *    whose GitHub user is an active admin of the org.
 * GitHub App user tokens (`ghu_`) are rejected: they carry the app's repo
 * permissions and must never be handed to or accepted from MCP clients.
 * Nothing is persisted; PAT results are cached in memory keyed by a hash.
 */

const log = createLogger('MCPAuth');

const POSITIVE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_TTL_MS = 60 * 1000;
const MAX_CACHE_ENTRIES = 1000;
// Upper bound on uncached GitHub lookups, so junk tokens can't burn the app's
// API quota.
const MAX_LOOKUPS_PER_MINUTE = 60;

export type TokenKind = 'oauth' | 'pat';

export interface GitHubIdentity {
  login: string;
  kind: TokenKind;
}

export interface GitHubAuthDeps {
  /** Resolve a token to its GitHub user, or null if GitHub rejects it. */
  resolveIdentity(token: string, kind: TokenKind): Promise<GitHubIdentity | null>;
  isOrgAdmin(login: string): Promise<boolean>;
  now?: () => number;
}

export function classifyToken(token: string): TokenKind | null {
  if (/^ghu_[A-Za-z0-9]+$/.test(token)) return 'oauth';
  if (/^(github_pat_[A-Za-z0-9_]+|ghp_[A-Za-z0-9]+)$/.test(token)) return 'pat';
  return null;
}

type CacheEntry = { expiresAt: number; auth?: AuthInfo; error?: InvalidTokenError | InsufficientScopeError };

export interface GitHubTokenVerifier extends OAuthTokenVerifier {
  forget(token: string): void;
}

export function createGitHubTokenVerifier(deps: GitHubAuthDeps): GitHubTokenVerifier {
  const now = deps.now ?? Date.now;
  const cache = new Map<string, CacheEntry>();
  let windowStart = 0;
  let lookupsInWindow = 0;

  const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

  const remember = (key: string, entry: CacheEntry) => {
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, entry);
  };

  const takeLookupBudget = (): boolean => {
    const t = now();
    if (t - windowStart >= 60_000) {
      windowStart = t;
      lookupsInWindow = 0;
    }
    return ++lookupsInWindow <= MAX_LOOKUPS_PER_MINUTE;
  };

  return {
    forget(token: string) {
      cache.delete(hash(token));
    },

    async verifyAccessToken(token: string): Promise<AuthInfo> {
      const key = hash(token);
      const cached = cache.get(key);
      if (cached && cached.expiresAt > now()) {
        if (cached.error) throw cached.error;
        return cached.auth!;
      }
      cache.delete(key);

      const kind = classifyToken(token);
      if (!kind) throw new InvalidTokenError('Expected a moomie MCP token or a GitHub personal access token');
      if (kind !== 'pat') throw new InvalidTokenError('GitHub App user tokens are not accepted; sign in through the MCP OAuth flow');
      if (!takeLookupBudget()) throw new InvalidTokenError('Too many token verifications; retry shortly');

      let identity: GitHubIdentity | null;
      let admin = false;
      try {
        identity = await deps.resolveIdentity(token, kind);
        if (identity) admin = await deps.isOrgAdmin(identity.login);
      } catch (err) {
        log.error('GitHub token verification failed:', err);
        throw new ServerError('Could not verify token with GitHub');
      }

      if (!identity) {
        const error = new InvalidTokenError('GitHub rejected the token');
        remember(key, { expiresAt: now() + NEGATIVE_TTL_MS, error });
        throw error;
      }
      if (!admin) {
        log.warn(`Denied MCP access for ${identity.login} (${kind}): not an active ${GITHUB_OWNER} org admin`);
        const error = new InsufficientScopeError(`${identity.login} is not an admin of ${GITHUB_OWNER}`);
        remember(key, { expiresAt: now() + NEGATIVE_TTL_MS, error });
        throw error;
      }

      const expiresAtMs = now() + POSITIVE_TTL_MS;
      const auth: AuthInfo = {
        token,
        clientId: 'github-pat',
        scopes: [],
        expiresAt: Math.floor(expiresAtMs / 1000),
        extra: { login: identity.login, kind },
      };
      remember(key, { expiresAt: expiresAtMs, auth });
      log.info(`Authorized MCP client ${identity.login} (${kind})`);
      return auth;
    },
  };
}

/** /mcp verifier: moomie access tokens (when OAuth is enabled) or GitHub PATs. */
export function createMcpTokenVerifier(issuer: MoomieTokenIssuer | null, patVerifier: OAuthTokenVerifier): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      if (!isMoomieAccessToken(token)) return patVerifier.verifyAccessToken(token);
      const claims = issuer?.verify(token, 'access');
      if (!claims) throw new InvalidTokenError('Invalid or expired MCP access token');
      return {
        token,
        clientId: claims.cid,
        scopes: [],
        expiresAt: claims.exp,
        resource: new URL(claims.aud),
        extra: { login: claims.sub, kind: 'oauth' },
      };
    },
  };
}

// ─── GitHub-backed deps ──────────────────────────────────────────────────────

const GITHUB_API = 'https://api.github.com';

function githubHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'moomie-bot',
    ...extra,
  };
}

/** Basic auth header for GitHub App OAuth endpoints, or null if unconfigured. */
export function appClientAuthHeader(): string | null {
  const secret = process.env.GITHUB_APP_CLIENT_SECRET;
  if (!GITHUB_APP_CLIENT_ID || !secret) return null;
  return `Basic ${Buffer.from(`${GITHUB_APP_CLIENT_ID}:${secret}`).toString('base64')}`;
}

async function resolveGitHubIdentity(token: string, kind: TokenKind): Promise<GitHubIdentity | null> {
  if (kind === 'oauth') {
    // Confirms the token was issued to *this* GitHub App (audience check),
    // not merely that it's a valid GitHub token.
    const basic = appClientAuthHeader();
    if (!basic) return null;
    const res = await fetch(`${GITHUB_API}/applications/${GITHUB_APP_CLIENT_ID}/token`, {
      method: 'POST',
      headers: githubHeaders({ Authorization: basic, 'Content-Type': 'application/json' }),
      body: JSON.stringify({ access_token: token }),
    });
    if (res.status === 404 || res.status === 422) return null;
    if (!res.ok) throw new Error(`GitHub check-token returned ${res.status}`);
    const data = await res.json() as { user?: { login?: string } };
    return data.user?.login ? { login: data.user.login, kind } : null;
  }

  const res = await fetch(`${GITHUB_API}/user`, {
    headers: githubHeaders({ Authorization: `Bearer ${token}` }),
  });
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error(`GitHub /user returned ${res.status}`);
  const data = await res.json() as { login?: string };
  return data.login ? { login: data.login, kind } : null;
}

async function isGitHubOrgAdmin(login: string): Promise<boolean> {
  try {
    const { data } = await getOctokit().orgs.getMembershipForUser({ org: GITHUB_OWNER, username: login });
    return data.role === 'admin' && data.state === 'active';
  } catch (err) {
    if ((err as { status?: number }).status === 404) return false;
    throw err;
  }
}

export const githubAuthDeps: GitHubAuthDeps = {
  resolveIdentity: resolveGitHubIdentity,
  isOrgAdmin: isGitHubOrgAdmin,
};

// ─── Middleware ──────────────────────────────────────────────────────────────

/**
 * Gate `/mcp`: direct loopback calls (the in-container self-patch agent) pass;
 * everything else needs a moomie access token or an org admin's PAT. 401 responses
 * point clients at the protected resource metadata so they can start OAuth.
 */
export function requireMcpAuth(verifier: OAuthTokenVerifier, resourceMetadataUrl: string): RequestHandler {
  const bearer = requireBearerAuth({ verifier, resourceMetadataUrl });
  return (req, res, next) => {
    if (isDirectLoopbackRequest(req)) return next();
    return bearer(req, res, next);
  };
}
