import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Readable, Writable } from 'node:stream';

const supervisor = fileURLToPath(new URL('../../../scripts/coding-process.py', import.meta.url));

export class UnconfirmedProcessExit extends Error {}
export class CodingProcessTimeout extends Error {}

interface ProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onStop?: () => void;
}

export function startManagedProcess(command: string, args: string[], opts: ProcessOptions) {
  opts.signal?.throwIfAborted();
  const supervised = process.platform === 'linux';
  const child = spawn(supervised ? 'python3' : command, supervised ? ['-I', supervisor, command, ...args] : args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ['pipe', 'pipe', 'pipe', supervised ? 'pipe' : 'ignore', supervised ? 'pipe' : 'ignore'],
    windowsHide: true,
  });
  let stopReason: Error | undefined;
  let error: Error | undefined;
  let receipt = '';
  let escalation: NodeJS.Timeout | undefined;
  const control = child.stdio[4];
  if (control instanceof Writable) control.on('error', (err) => { error = err; });

  let stoppedIO = false;
  const stopIO = () => {
    if (stoppedIO) return;
    stoppedIO = true;
    opts.onStop?.();
  };
  const stop = (reason: Error) => {
    if (stopReason) return;
    stopReason = reason;
    stopIO();
    // On Linux the supervisor escalates against descendants itself. Killing
    // the supervisor would lose both the reaper and our shutdown confirmation.
    if (control instanceof Writable) {
      control.end('stop\n');
    } else {
      child.kill('SIGTERM');
      escalation = setTimeout(() => child.kill('SIGKILL'), 5000);
    }
  };
  const abort = () => {
    const reason: unknown = opts.signal?.reason;
    stop(reason instanceof Error ? reason : new Error('Coding command cancelled.'));
  };
  opts.signal?.addEventListener('abort', abort, { once: true });

  const status = child.stdio[3];
  if (status instanceof Readable) {
    status.setEncoding('utf8').on('data', (chunk: string) => { receipt += chunk; });
  }
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    if (!stopReason) opts.onStdout?.(chunk);
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    if (!stopReason) opts.onStderr?.(chunk);
  });
  child.on('error', (err) => { error = err; });
  child.stdin?.on('error', (err) => {
    if ((err as NodeJS.ErrnoException).code !== 'EPIPE') error = err;
  });
  child.stdin?.end(opts.input);

  const completion = new Promise<number | null>((resolve, reject) => {
    child.once('close', (code) => {
      clearTimeout(escalation);
      opts.signal?.removeEventListener('abort', abort);
      stopIO();
      if (child.pid && ((supervised && receipt !== 'reaped\n') || (!supervised && stopReason))) {
        reject(new UnconfirmedProcessExit(`Could not confirm process-tree shutdown for ${command}.`));
      } else if (stopReason || error) {
        reject(stopReason ?? error);
      } else {
        resolve(code);
      }
    });
  });
  return { completion, stop };
}

export function runManagedProcess(command: string, args: string[], opts: ProcessOptions) {
  return startManagedProcess(command, args, opts).completion;
}
