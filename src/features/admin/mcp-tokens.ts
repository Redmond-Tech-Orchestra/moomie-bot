import crypto from 'node:crypto';

/**
 * moomie's own MCP OAuth tokens. After GitHub sign-in proves who the user is,
 * moomie discards the GitHub token and issues these instead, so MCP clients
 * never hold a credential that works against GitHub (no token passthrough).
 *
 * Format: `<prefix>.<base64url JSON claims>.<base64url HMAC-SHA256>`. Tokens
 * are stateless; revoked and already-used refresh tokens are tracked in
 * memory until they expire, so a restart forgets revocations (access tokens
 * expire within the hour; refresh tokens re-check org-admin status anyway).
 */

export type MoomieTokenType = 'access' | 'refresh';

export interface MoomieTokenClaims {
  typ: MoomieTokenType;
  /** GitHub login the token was issued to. */
  sub: string;
  /** OAuth client_id the token was issued to. */
  cid: string;
  /** Resource (the /mcp URL) the token is valid for. */
  aud: string;
  iat: number;
  exp: number;
  jti: string;
}

export const ACCESS_TOKEN_TTL_S = 60 * 60;
export const REFRESH_TOKEN_TTL_S = 30 * 24 * 60 * 60;
const PREFIX: Record<MoomieTokenType, string> = { access: 'mcp_at', refresh: 'mcp_rt' };
const MAX_REVOKED = 10_000;

export const isMoomieAccessToken = (token: string) => token.startsWith(`${PREFIX.access}.`);

/** Signing key from a server secret; HKDF keeps it distinct from other uses of that secret. */
export function deriveTokenKey(secret: string): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', secret, 'moomie-mcp', 'mcp-token-signing-v1', 32));
}

/** Compare resource identifiers, ignoring a fragment and a trailing slash. */
export function sameResource(a: string | URL, b: string | URL): boolean {
  const norm = (u: string | URL) => {
    const url = new URL(u.toString());
    url.hash = '';
    return url.href.replace(/\/+$/, '');
  };
  try {
    return norm(a) === norm(b);
  } catch {
    return false;
  }
}

export class MoomieTokenIssuer {
  private readonly revoked = new Map<string, number>();

  constructor(
    private readonly key: Buffer,
    readonly audience: string,
    private readonly now: () => number = Date.now,
  ) {}

  issue(typ: MoomieTokenType, sub: string, cid: string): { token: string; claims: MoomieTokenClaims } {
    const iat = Math.floor(this.now() / 1000);
    const claims: MoomieTokenClaims = {
      typ,
      sub,
      cid,
      aud: this.audience,
      iat,
      exp: iat + (typ === 'access' ? ACCESS_TOKEN_TTL_S : REFRESH_TOKEN_TTL_S),
      jti: crypto.randomBytes(16).toString('base64url'),
    };
    const body = `${PREFIX[typ]}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
    return { token: `${body}.${this.sign(body)}`, claims };
  }

  /** Claims for a valid, unexpired, unrevoked token of the given type, else null. */
  verify(token: string, typ: MoomieTokenType): MoomieTokenClaims | null {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== PREFIX[typ]) return null;
    const body = `${parts[0]}.${parts[1]}`;
    const expected = Buffer.from(this.sign(body));
    const actual = Buffer.from(parts[2]);
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;

    let claims: MoomieTokenClaims;
    try {
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (claims.typ !== typ || typeof claims.sub !== 'string' || typeof claims.cid !== 'string') return null;
    if (claims.aud !== this.audience) return null;
    if (typeof claims.exp !== 'number' || claims.exp <= Math.floor(this.now() / 1000)) return null;
    if (this.isRevoked(claims.jti)) return null;
    return claims;
  }

  revoke(claims: Pick<MoomieTokenClaims, 'jti' | 'exp'>): void {
    const nowS = Math.floor(this.now() / 1000);
    for (const [jti, exp] of this.revoked) if (exp <= nowS) this.revoked.delete(jti);
    if (this.revoked.size >= MAX_REVOKED) {
      const oldest = this.revoked.keys().next().value;
      if (oldest !== undefined) this.revoked.delete(oldest);
    }
    this.revoked.set(claims.jti, claims.exp);
  }

  unrevoke(jti: string): void {
    this.revoked.delete(jti);
  }

  private isRevoked(jti: string): boolean {
    return this.revoked.has(jti);
  }

  private sign(body: string): string {
    return crypto.createHmac('sha256', this.key).update(body).digest('base64url');
  }
}
