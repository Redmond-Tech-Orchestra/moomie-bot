import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moomie-mcp-auth-test-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.PUBLIC_BASE_URL = 'http://localhost';
process.env.GITHUB_APP_CLIENT_ID = 'Iv1.testclient';
process.env.GITHUB_APP_CLIENT_SECRET = 'test-client-secret-value';

// Enter the logger <-> audit-store import cycle from audit-store; entering via
// logger first trips tsx's __name helper before it's initialized.
await import('../src/features/admin/audit-store.js');
const { createGitHubTokenVerifier } = await import('../src/features/admin/mcp-auth.js');
const { mountMcp } = await import('../src/features/admin/mcp-server.js');
const { ACCESS_TOKEN_TTL_S, deriveTokenKey, MoomieTokenIssuer } = await import('../src/features/admin/mcp-tokens.js');
const { InsufficientScopeError, InvalidTokenError } = await import('@modelcontextprotocol/sdk/server/auth/errors.js');

const pat = (name: string) => `github_pat_${name.padEnd(30, '0')}`;

test.after(async () => {
  (await import('../src/db.js')).getDb().close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('verifier accepts org admins, rejects others, and caches results', async () => {
  const calls: string[] = [];
  const verifier = createGitHubTokenVerifier({
    async resolveIdentity(token) {
      calls.push(token);
      if (token === pat('admin')) return { login: 'admin', kind: 'pat' };
      if (token === pat('member')) return { login: 'member', kind: 'pat' };
      return null;
    },
    async isOrgAdmin(login) {
      return login === 'admin';
    },
  });

  const auth = await verifier.verifyAccessToken(pat('admin'));
  assert.equal(auth.extra?.login, 'admin');
  await verifier.verifyAccessToken(pat('admin'));
  assert.equal(calls.filter((t) => t === pat('admin')).length, 1);

  await assert.rejects(verifier.verifyAccessToken(pat('member')), InsufficientScopeError);
  await assert.rejects(verifier.verifyAccessToken(pat('revoked')), InvalidTokenError);
  await assert.rejects(verifier.verifyAccessToken('not-a-github-token'), InvalidTokenError);
  assert.ok(!calls.includes('not-a-github-token'));
  // GitHub App user tokens carry repo permissions; /mcp never accepts them.
  const ghu = `ghu_${'a'.repeat(36)}`;
  await assert.rejects(verifier.verifyAccessToken(ghu), InvalidTokenError);
  assert.ok(!calls.includes(ghu));
});

test('moomie tokens reject tampering, expiry, wrong audience, wrong type and revocation', () => {
  let now = Date.UTC(2026, 0, 1);
  const key = deriveTokenKey('secret-one');
  const issuer = new MoomieTokenIssuer(key, 'http://localhost/mcp', () => now);
  const { token, claims } = issuer.issue('access', 'admin', 'client-1');
  assert.equal(issuer.verify(token, 'access')?.sub, 'admin');
  assert.equal(issuer.verify(token, 'refresh'), null);

  const [prefix, body, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...claims, sub: 'attacker' })).toString('base64url');
  assert.equal(issuer.verify(`${prefix}.${forged}.${sig}`, 'access'), null);
  assert.equal(issuer.verify(`${prefix}.${body}.${sig.slice(0, -2)}AA`, 'access'), null);
  assert.equal(new MoomieTokenIssuer(deriveTokenKey('secret-two'), 'http://localhost/mcp', () => now).verify(token, 'access'), null);
  assert.equal(new MoomieTokenIssuer(key, 'http://localhost/other', () => now).verify(token, 'access'), null);

  issuer.revoke(claims);
  assert.equal(issuer.verify(token, 'access'), null);

  const fresh = issuer.issue('access', 'admin', 'client-1').token;
  now += (ACCESS_TOKEN_TTL_S + 1) * 1000;
  assert.equal(issuer.verify(fresh, 'access'), null);
});

const GH_TOKEN = `ghu_${'g'.repeat(36)}`;
const PKCE = { challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' };
const REDIRECT = 'http://127.0.0.1:9999/cb';

test('/mcp OAuth: consent, GitHub sign-in, moomie-only tokens, refresh re-checks admin', async (t) => {
  const admins = new Set(['admin']);
  const githubCalls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input.toString();
    if (url === 'https://github.com/login/oauth/access_token') {
      githubCalls.push('exchange');
      return Response.json({ access_token: GH_TOKEN, token_type: 'bearer', refresh_token: `ghr_${'r'.repeat(36)}` });
    }
    if (url.startsWith('https://api.github.com/applications/') && init?.method === 'DELETE') {
      githubCalls.push(`revoke:${JSON.parse(String(init.body)).access_token}`);
      return new Response(null, { status: 204 });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const app = express();
  app.use(express.json());
  mountMcp(app, {
    async resolveIdentity(token, kind) {
      if (kind === 'oauth' && token === GH_TOKEN) return { login: 'admin', kind };
      if (kind === 'pat' && token === pat('admin')) return { login: 'admin', kind };
      return null;
    },
    async isOrgAdmin(login) {
      return admins.has(login);
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const callMcp = (token?: string) => fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'X-Forwarded-For': '203.0.113.7',
      'X-Real-IP': '203.0.113.7',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: rpc,
  });

  const local = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: rpc });
  assert.equal(local.status, 200);

  const anonymous = await callMcp();
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get('www-authenticate') ?? '', /resource_metadata="http:\/\/localhost\/\.well-known\/oauth-protected-resource\/mcp"/);
  assert.equal((await callMcp(pat('admin'))).status, 200);
  assert.equal((await callMcp(GH_TOKEN)).status, 401);

  const registered = await (await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test Client', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
  })).json() as { client_id: string };
  const other = await (await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Other', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
  })).json() as { client_id: string };

  const authorizeUrl = new URL(`${base}/authorize`);
  authorizeUrl.search = new URLSearchParams({
    client_id: registered.client_id,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: PKCE.challenge,
    code_challenge_method: 'S256',
    state: 'client-state',
  }).toString();

  /** Consent page -> approve -> GitHub authorize redirect. */
  const approve = async (withCookie = true) => {
    const consent = await fetch(authorizeUrl, { redirect: 'manual' });
    assert.equal(consent.status, 200);
    const html = await consent.text();
    assert.match(html, /Test Client/);
    const res = await fetch(`${base}/oauth/consent`, {
      method: 'POST',
      headers: withCookie ? { Cookie: (consent.headers.get('set-cookie') ?? '').split(';')[0] } : {},
      body: new URLSearchParams({
        pending: /name="pending" value="([^"]+)"/.exec(html)![1],
        nonce: /name="nonce" value="([^"]+)"/.exec(html)![1],
        action: 'approve',
      }),
      redirect: 'manual',
    });
    return res;
  };

  // A cross-site auto-submit (no consent cookie) is rejected.
  assert.equal((await approve(false)).status, 400);

  // A captured github.com link completed in another browser (no callback cookie) is rejected.
  const first = await approve();
  const firstState = new URL(first.headers.get('location')!).searchParams.get('state');
  assert.equal((await fetch(`${base}/oauth/callback?code=gh-code&state=${firstState}`, { redirect: 'manual' })).status, 400);

  const approved = await approve();
  assert.equal(approved.status, 302);
  const github = new URL(approved.headers.get('location')!);
  assert.equal(github.origin + github.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(github.searchParams.get('client_id'), 'Iv1.testclient');
  assert.equal(github.searchParams.get('redirect_uri'), 'http://localhost/oauth/callback');
  const callbackCookie = /moomie_mcp_callback=[^;,]+/.exec(approved.headers.get('set-cookie') ?? '')![0];

  const callback = await fetch(`${base}/oauth/callback?code=gh-code&state=${github.searchParams.get('state')}`, {
    headers: { Cookie: callbackCookie },
    redirect: 'manual',
  });
  assert.equal(callback.status, 302);
  const back = new URL(callback.headers.get('location')!);
  assert.equal(back.origin + back.pathname, REDIRECT);
  assert.equal(back.searchParams.get('state'), 'client-state');
  assert.ok(!back.href.includes(GH_TOKEN));
  // The GitHub token was used once and revoked.
  assert.deepEqual(githubCalls, ['exchange', `revoke:${GH_TOKEN}`]);

  const token = (params: Record<string, string>) => fetch(`${base}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  /** Consent -> GitHub -> callback; returns where moomie sent the browser back to. */
  const approveAndCallback = async () => {
    const res = await approve();
    const gh = new URL(res.headers.get('location')!);
    const cb = await fetch(`${base}/oauth/callback?code=gh-code&state=${gh.searchParams.get('state')}`, {
      headers: { Cookie: /moomie_mcp_callback=[^;,]+/.exec(res.headers.get('set-cookie') ?? '')![0] },
      redirect: 'manual',
    });
    return new URL(cb.headers.get('location')!);
  };
  const signIn = async () => {
    const res = await token({
      grant_type: 'authorization_code',
      code: (await approveAndCallback()).searchParams.get('code')!,
      code_verifier: PKCE.verifier,
      client_id: registered.client_id,
      redirect_uri: REDIRECT,
    });
    assert.equal(res.status, 200);
    return await res.json() as { access_token: string; refresh_token: string };
  };
  const issuedRes = await token({
    grant_type: 'authorization_code',
    code: back.searchParams.get('code')!,
    code_verifier: PKCE.verifier,
    client_id: registered.client_id,
    redirect_uri: REDIRECT,
  });
  assert.equal(issuedRes.status, 200);
  const issuedText = await issuedRes.text();
  assert.ok(!issuedText.includes('ghu_') && !issuedText.includes('ghr_'), 'GitHub tokens must never reach the client');
  const issued = JSON.parse(issuedText) as { access_token: string; refresh_token: string; expires_in: number };
  assert.match(issued.access_token, /^mcp_at\./);
  assert.match(issued.refresh_token, /^mcp_rt\./);
  assert.equal(issued.expires_in, ACCESS_TOKEN_TTL_S);

  assert.equal((await callMcp(issued.access_token)).status, 200);
  assert.equal((await callMcp(issued.refresh_token)).status, 401);
  const tampered = issued.access_token.slice(0, -4) + (issued.access_token.endsWith('AAAA') ? 'BBBB' : 'AAAA');
  assert.equal((await callMcp(tampered)).status, 401);

  // Refresh tokens are bound to their client.
  const stolen = await token({ grant_type: 'refresh_token', refresh_token: issued.refresh_token, client_id: other.client_id });
  assert.equal(stolen.status, 400);

  // Refresh re-checks admin status and rotates the refresh token.
  const refreshed = await token({ grant_type: 'refresh_token', refresh_token: issued.refresh_token, client_id: registered.client_id });
  assert.equal(refreshed.status, 200);
  const rotated = await refreshed.json() as { access_token: string; refresh_token: string };
  assert.equal((await callMcp(rotated.access_token)).status, 200);

  // Revoking an access token kills it immediately; its refresh token still works.
  const revoke = await fetch(`${base}/revoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: rotated.access_token, client_id: registered.client_id }),
  });
  assert.equal(revoke.status, 200);
  assert.equal((await callMcp(rotated.access_token)).status, 401);
  const rotated2 = await (await token({ grant_type: 'refresh_token', refresh_token: rotated.refresh_token, client_id: registered.client_id })).json() as { access_token: string; refresh_token: string };
  assert.equal((await callMcp(rotated2.access_token)).status, 200);

  // Replaying a spent refresh token revokes every token from that sign-in.
  const replay = await token({ grant_type: 'refresh_token', refresh_token: issued.refresh_token, client_id: registered.client_id });
  assert.equal(replay.status, 400);
  assert.equal((await callMcp(rotated2.access_token)).status, 401);
  assert.equal((await token({ grant_type: 'refresh_token', refresh_token: rotated2.refresh_token, client_id: registered.client_id })).status, 400);

  // A fresh sign-in is unaffected; losing admin blocks its next refresh.
  const second = await signIn();
  assert.equal((await callMcp(second.access_token)).status, 200);
  admins.delete('admin');
  const demoted = await token({ grant_type: 'refresh_token', refresh_token: second.refresh_token, client_id: registered.client_id });
  assert.equal(demoted.status, 400);
  assert.equal((await demoted.json() as { error: string }).error, 'invalid_grant');
  assert.equal((await callMcp(second.access_token)).status, 401);
  assert.equal((await approveAndCallback()).searchParams.get('error'), 'access_denied');
});

