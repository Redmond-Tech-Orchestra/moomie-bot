import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { authenticatedGitArgs, authenticatedGitEnv } from '../src/features/coding/git-auth.js';

test('credential helper supplies the token from env, never from argv', () => {
  const token = `ghs_${'x'.repeat(36)}`;
  const args = authenticatedGitArgs(['credential', 'fill']);
  assert.ok(!args.some((a) => a.includes(token)));

  const out = execFileSync('git', args, {
    input: 'protocol=https\nhost=github.com\n\n',
    encoding: 'utf-8',
    env: authenticatedGitEnv(token),
  });
  assert.match(out, /^username=x-access-token$/m);
  assert.match(out, new RegExp(`^password=${token}$`, 'm'));
});
