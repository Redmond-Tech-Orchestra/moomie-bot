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
});

test('/mcp: loopback passes, proxied requests need a token, OAuth flow requires consent', async (t) => {
  const app = express();
  app.use(express.json());
  mountMcp(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
  const mcpHeaders = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

  const local = await fetch(`${base}/mcp`, { method: 'POST', headers: mcpHeaders, body: JSON.stringify(rpc) });
  assert.equal(local.status, 200);
  assert.match(await local.text(), /query_logs/);

  const proxied = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { ...mcpHeaders, 'X-Forwarded-For': '203.0.113.7', 'X-Real-IP': '203.0.113.7' },
    body: JSON.stringify(rpc),
  });
  assert.equal(proxied.status, 401);
  assert.match(proxied.headers.get('www-authenticate') ?? '', /resource_metadata="http:\/\/localhost\/\.well-known\/oauth-protected-resource\/mcp"/);

  const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json() as { authorization_servers: string[] };
  assert.deepEqual(prm.authorization_servers, ['http://localhost/']);

  const registered = await (await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test Client', redirect_uris: ['http://127.0.0.1:9999/cb'], token_endpoint_auth_method: 'none' }),
  })).json() as { client_id: string };

  const authorizeUrl = new URL(`${base}/authorize`);
  authorizeUrl.search = new URLSearchParams({
    client_id: registered.client_id,
    redirect_uri: 'http://127.0.0.1:9999/cb',
    response_type: 'code',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    code_challenge_method: 'S256',
    state: 'client-state',
  }).toString();
  const consent = await fetch(authorizeUrl, { redirect: 'manual' });
  assert.equal(consent.status, 200);
  const html = await consent.text();
  assert.match(html, /Test Client/);
  const cookie = (consent.headers.get('set-cookie') ?? '').split(';')[0];
  const pending = /name="pending" value="([^"]+)"/.exec(html)![1];
  const nonce = /name="nonce" value="([^"]+)"/.exec(html)![1];
  const form = (extra: Record<string, string>) => new URLSearchParams({ pending, nonce, action: 'approve', ...extra });

  // A cross-site auto-submit (no consent cookie) is rejected and burns the request.
  const forged = await fetch(`${base}/oauth/consent`, { method: 'POST', body: form({}), redirect: 'manual' });
  assert.equal(forged.status, 400);

  const consent2 = await fetch(authorizeUrl, { redirect: 'manual' });
  const html2 = await consent2.text();
  const approved = await fetch(`${base}/oauth/consent`, {
    method: 'POST',
    headers: { Cookie: (consent2.headers.get('set-cookie') ?? '').split(';')[0] },
    body: new URLSearchParams({
      pending: /name="pending" value="([^"]+)"/.exec(html2)![1],
      nonce: /name="nonce" value="([^"]+)"/.exec(html2)![1],
      action: 'approve',
    }),
    redirect: 'manual',
  });
  assert.equal(approved.status, 302);
  const github = new URL(approved.headers.get('location')!);
  assert.equal(github.origin + github.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(github.searchParams.get('client_id'), 'Iv1.testclient');
  assert.equal(github.searchParams.get('redirect_uri'), 'http://localhost/oauth/callback');
  assert.ok(cookie.startsWith('moomie_mcp_consent='));
  assert.match(approved.headers.get('set-cookie') ?? '', /moomie_mcp_callback=/);

  // A captured github.com link completed in another browser (no callback cookie) is rejected.
  const hijacked = await fetch(`${base}/oauth/callback?code=admin-code&state=${github.searchParams.get('state')}`, { redirect: 'manual' });
  assert.equal(hijacked.status, 400);
});
