import { CodingProcessTimeout, startManagedProcess } from '../managed-process.js';

const IDLE_TIMEOUT = 5 * 60 * 1000;
const MAX_TIMEOUT = 30 * 60 * 1000;

export function startAgentProcess(
  name: string,
  args: string[],
  options: Parameters<typeof startManagedProcess>[2],
) {
  let idleTimer: NodeJS.Timeout;
  // Assigned after the process starts but read by onStop, which may run first.
  const timers: { max?: NodeJS.Timeout } = {};
  let stopping = false;
  const resetIdle = () => {
    if (stopping) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => child.stop(new CodingProcessTimeout(`${name} timed out (no output for 5 minutes).`)), IDLE_TIMEOUT);
  };
  const child = startManagedProcess(process.execPath, args, {
    ...options,
    onStdout(chunk) {
      resetIdle();
      options.onStdout?.(chunk);
    },
    onStderr(chunk) {
      resetIdle();
      options.onStderr?.(chunk);
    },
    onStop() {
      stopping = true;
      clearTimeout(idleTimer);
      clearTimeout(timers.max);
      options.onStop?.();
    },
  });
  resetIdle();
  timers.max = setTimeout(() => child.stop(new CodingProcessTimeout(`${name} timed out (30 minute maximum exceeded).`)), MAX_TIMEOUT);
  return { completion: child.completion, resetIdle };
}
