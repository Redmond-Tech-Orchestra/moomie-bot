import crypto from 'node:crypto';

/**
 * moomie's own MCP OAuth tokens. After GitHub sign-in proves who the user is,
 * moomie discards the GitHub token and issues these instead, so MCP clients
 * never hold a credential that works against GitHub (no token passthrough).
 *
 * Format: `<prefix>.<base64url JSON claims>.<base64url HMAC-SHA256>`. Tokens
 * are stateless. Revoked tokens, revoked families and spent refresh tokens
 * are tracked in memory until they expire, so a restart forgets them (access
 * tokens expire within the hour; refresh tokens re-check org-admin status).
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
  /** Token family: every token descended from one sign-in. */
  fam: string;
}

export const ACCESS_TOKEN_TTL_S = 60 * 60;
export const REFRESH_TOKEN_TTL_S = 30 * 24 * 60 * 60;
const PREFIX: Record<MoomieTokenType, string> = { access: 'mcp_at', refresh: 'mcp_rt' };
const MAX_TRACKED = 10_000;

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

/** Bounded jti/family -> expiry map; entries are dropped once they expire. */
class ExpiringSet {
  private readonly items = new Map<string, number>();
  constructor(private readonly nowS: () => number) {}

  add(key: string, exp: number): void {
    const now = this.nowS();
    for (const [k, e] of this.items) if (e <= now) this.items.delete(k);
    if (this.items.size >= MAX_TRACKED) {
      const oldest = this.items.keys().next().value;
      if (oldest !== undefined) this.items.delete(oldest);
    }
    this.items.set(key, Math.max(exp, this.items.get(key) ?? 0));
  }

  has(key: string): boolean {
    return this.items.has(key);
  }

  delete(key: string): void {
    this.items.delete(key);
  }
}

export class MoomieTokenIssuer {
  private readonly revokedTokens: ExpiringSet;
  private readonly revokedFamilies: ExpiringSet;
  private readonly usedRefreshTokens: ExpiringSet;

  constructor(
    private readonly key: Buffer,
    readonly audience: string,
    private readonly now: () => number = Date.now,
  ) {
    const nowS = () => Math.floor(this.now() / 1000);
    this.revokedTokens = new ExpiringSet(nowS);
    this.revokedFamilies = new ExpiringSet(nowS);
    this.usedRefreshTokens = new ExpiringSet(nowS);
  }

  /** `fam` links every token descended from one sign-in; omit it to start a new family. */
  issue(typ: MoomieTokenType, sub: string, cid: string, fam?: string): { token: string; claims: MoomieTokenClaims } {
    const iat = Math.floor(this.now() / 1000);
    const claims: MoomieTokenClaims = {
      typ,
      sub,
      cid,
      aud: this.audience,
      iat,
      exp: iat + (typ === 'access' ? ACCESS_TOKEN_TTL_S : REFRESH_TOKEN_TTL_S),
      jti: crypto.randomBytes(16).toString('base64url'),
      fam: fam ?? crypto.randomBytes(16).toString('base64url'),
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
    if (typeof claims.jti !== 'string' || typeof claims.fam !== 'string') return null;
    if (claims.aud !== this.audience) return null;
    if (typeof claims.exp !== 'number' || claims.exp <= Math.floor(this.now() / 1000)) return null;
    if (this.revokedTokens.has(claims.jti) || this.revokedFamilies.has(claims.fam)) return null;
    return claims;
  }

  /**
   * Mark a verified refresh token as spent. Returns false if it was already
   * spent: that means it was replayed (likely stolen), so the whole family is
   * revoked, cutting off both the thief and the legitimate client.
   */
  consumeRefresh(claims: MoomieTokenClaims): boolean {
    if (this.usedRefreshTokens.has(claims.jti)) {
      this.revokeFamily(claims);
      return false;
    }
    this.usedRefreshTokens.add(claims.jti, claims.exp);
    return true;
  }

  /** Undo consumeRefresh when the refresh failed for a transient reason. */
  unconsumeRefresh(claims: MoomieTokenClaims): void {
    this.usedRefreshTokens.delete(claims.jti);
  }

  revoke(claims: Pick<MoomieTokenClaims, 'jti' | 'exp'>): void {
    this.revokedTokens.add(claims.jti, claims.exp);
  }

  /** Revoke every token from the same sign-in. Refresh tokens outlive access tokens, so their TTL bounds it. */
  revokeFamily(claims: Pick<MoomieTokenClaims, 'fam' | 'iat'>): void {
    this.revokedFamilies.add(claims.fam, Math.floor(this.now() / 1000) + REFRESH_TOKEN_TTL_S);
  }

  private sign(body: string): string {
    return crypto.createHmac('sha256', this.key).update(body).digest('base64url');
  }
}