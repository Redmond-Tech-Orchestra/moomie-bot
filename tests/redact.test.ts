import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moomie-redact-test-'));
process.env.DB_PATH = path.join(tmp, 'test.db');

const { redactSecrets, REDACTED } = await import('../src/redact.js');

// Built at runtime so no credential-shaped literal lives in the repo.
const fake = (prefix: string, length = 36) => `${prefix}${'a1B2c3D4'.repeat(8).slice(0, length)}`;

test.after(async () => {
  (await import('../src/db.js')).getDb().close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('redacts GitHub tokens of every prefix', () => {
  for (const prefix of ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_']) {
    const token = fake(prefix);
    assert.equal(redactSecrets(`token=${token} end`), `token=${REDACTED} end`, prefix);
  }
  assert.equal(redactSecrets(`pat ${fake('github_pat_', 60)}`), `pat ${REDACTED}`);
  assert.equal(redactSecrets('mcp token mcp_at.eyJ0eXAiOiJhY2Nlc3MifQ.c2lnbmF0dXJl end'), `mcp token ${REDACTED} end`);
});

test('redacts credentials in git remote URLs', () => {
  const msg = `fatal: unable to access 'https://x-access-token:${fake('ghs_')}@github.com/o/r.git/'`;
  const out = redactSecrets(msg);
  assert.ok(!out.includes('ghs_'));
  assert.ok(out.includes(`https://${REDACTED}@github.com/o/r.git/`));
});

test('redacts OpenAI, Google, Discord, bearer, JWT and PEM secrets', () => {
  const cases = [
    fake('sk-proj-', 48),
    fake('AIza', 35),
    `${fake('M', 24)}.${fake('', 6)}.${fake('', 30)}`,
    `eyJ${fake('', 20)}.eyJ${fake('', 20)}.${fake('', 20)}`,
    `-----BEGIN RSA PRIVATE KEY-----\n${fake('', 40)}\n-----END RSA PRIVATE KEY-----`,
  ];
  for (const secret of cases) {
    assert.equal(redactSecrets(`x ${secret} y`), `x ${REDACTED} y`, secret.slice(0, 12));
  }
  assert.equal(redactSecrets(`Authorization: Bearer ${fake('', 30)}`), `Authorization: Bearer ${REDACTED}`);
});

test('redacts exact values of secret-named env vars', () => {
  process.env.SOME_SERVICE_API_KEY = 'plain-looking-value-123';
  try {
    assert.equal(redactSecrets('key is plain-looking-value-123!'), `key is ${REDACTED}!`);
  } finally {
    delete process.env.SOME_SERVICE_API_KEY;
  }
});

test('leaves ordinary text alone', () => {
  const text = 'Pushed 3f9c2a1b4d to moomie/fix-ghost_notes; task-sk-1 done; see https://github.com/o/r/pull/12';
  assert.equal(redactSecrets(text), text);
});

test('logger scrubs secrets before persisting, and scrubStoredSecrets fixes old rows', async () => {
  const { getDb } = await import('../src/db.js');
  // Enter the logger <-> audit-store cycle from audit-store (see mcp-auth.test.ts).
  await import('../src/features/admin/audit-store.js');
  const { createLogger, getRecentLogs, scrubStoredSecrets } = await import('../src/logger.js');
  const token = fake('ghs_');

  createLogger('Test').error('Warmup failed:', new Error(`git remote https://x-access-token:${token}@github.com/o/r.git`));
  assert.ok(!getRecentLogs({ tag: 'Test' })[0].message.includes(token));

  getDb().prepare(`INSERT INTO logs (level, tag, message) VALUES ('error', 'Legacy', ?)`).run(`leak ${token}`);
  assert.equal(scrubStoredSecrets(), 1);
  assert.equal(getRecentLogs({ tag: 'Legacy' })[0].message, `leak ${REDACTED}`);
  assert.equal(scrubStoredSecrets(), 0);
});
