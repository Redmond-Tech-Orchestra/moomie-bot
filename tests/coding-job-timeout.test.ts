import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runWithJobDeadline } from '../src/features/coding/job-deadline.js';
import { startAgentProcess } from '../src/features/coding/agents/agent-process.js';
import { CodingProcessTimeout, runManagedProcess, UnconfirmedProcessExit } from '../src/features/coding/managed-process.js';

const noDeadline = {
  timeoutMs: 100,
  stopGraceMs: 50,
  onTimeout: () => assert.fail('Unexpected deadline'),
  onSlowStop: () => assert.fail('Unexpected pause'),
  recoverWorkspace: async () => assert.fail('Unexpected workspace recovery'),
};

test('completed and rejected jobs do not fire their old deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const result of [{ success: true }, { success: false }]) {
    assert.deepEqual(await runWithJobDeadline({ ...noDeadline, work: async () => result }), { timedOut: false, result });
  }
  await assert.rejects(runWithJobDeadline({
    ...noDeadline,
    work: async () => { throw new Error('setup failed'); },
  }), /setup failed/);
  t.mock.timers.tick(1000);
});

test('deadline reports once but preserves checkout ownership until work and recovery finish', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers<AbortSignal>();
  const lateWork = Promise.withResolvers<string>();
  const timeout = Promise.withResolvers<void>();
  const recovering = Promise.withResolvers<void>();
  const recovered = Promise.withResolvers<void>();
  let reports = 0;
  let paused = false;
  let released = false;
  const job = runWithJobDeadline({
    ...noDeadline,
    work: (signal) => { started.resolve(signal); return lateWork.promise; },
    onTimeout: () => { reports++; timeout.resolve(); },
    onSlowStop: () => { paused = true; },
    recoverWorkspace: () => { recovering.resolve(); return recovered.promise; },
  }).then((result) => { released = true; return result; });

  const signal = await started.promise;
  t.mock.timers.tick(100);
  await timeout.promise;
  assert.equal(signal.aborted, true);
  t.mock.timers.tick(50);
  assert.equal(paused, true);
  assert.equal(released, false);

  lateWork.resolve('late success');
  await recovering.promise;
  assert.equal(released, false);
  recovered.resolve();
  assert.deepEqual(await job, { timedOut: true });
  assert.equal(reports, 1);
});

test('do not reset when shutdown is unconfirmed; surface failed recovery as an unsafe workspace', async () => {
  const unsafeExit = new UnconfirmedProcessExit('Process tree not reaped');
  await assert.rejects(runWithJobDeadline({
    ...noDeadline,
    timeoutMs: 1,
    onTimeout() {},
    work: (signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(unsafeExit), { once: true });
    }),
  }), (err) => err === unsafeExit);
  await assert.rejects(runWithJobDeadline({
    ...noDeadline,
    work: async () => { throw new CodingProcessTimeout('Agent idle timeout'); },
    onTimeout: (reason) => assert.equal(reason, 'Agent idle timeout'),
    recoverWorkspace: async () => { throw new Error('checkout failed'); },
  }), (err) => err instanceof UnconfirmedProcessExit && /restore/.test(err.message));
});

test('managed commands preserve stdin, stdout and exit status', { skip: process.platform !== 'linux' }, async () => {
  let output = '';
  const code = await runManagedProcess(process.execPath, ['-e', 'process.stdin.pipe(process.stdout); process.exitCode = 7;'], {
    input: 'fixture input',
    onStdout: (data) => { output += data; },
  });
  assert.equal(code, 7);
  assert.equal(output, 'fixture input');
});

test('agent cancellation reaps detached tools that ignore SIGTERM before settling', {
  skip: process.platform !== 'linux', timeout: 15_000,
}, async () => {
  const tool = `
    process.on('SIGTERM', () => {});
    console.log(process.pid);
    setInterval(() => {}, 1_000);
  `;
  const agent = `
    const { spawn } = require('node:child_process');
    spawn(process.execPath, ['-e', ${JSON.stringify(tool)}], { detached: true, stdio: 'inherit' }).unref();
    setInterval(() => {}, 1_000);
  `;
  const controller = new AbortController();
  const reason = new Error('fixture cancelled');
  let pid: number | undefined;
  const child = startAgentProcess('Fixture CLI', ['-e', agent], {
    signal: controller.signal,
    onStdout: (data) => {
      pid = Number(data.trim());
      controller.abort(reason);
    },
  });
  await assert.rejects(child.completion, (err) => err === reason);
  assert.ok(pid && Number.isInteger(pid));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
