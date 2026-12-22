import { CodingProcessTimeout, UnconfirmedProcessExit } from './managed-process.js';

interface JobDeadline<T> {
  timeoutMs: number;
  stopGraceMs: number;
  work(signal: AbortSignal): Promise<T>;
  onTimeout(reason: string): void;
  onSlowStop(): void;
  recoverWorkspace(): Promise<void>;
}

export async function runWithJobDeadline<T>({
  timeoutMs, stopGraceMs, work, onTimeout, onSlowStop, recoverWorkspace,
}: JobDeadline<T>): Promise<{ timedOut: false; result: T } | { timedOut: true }> {
  const controller = new AbortController();
  const pending = Promise.resolve().then(() => work(controller.signal)).then(
    (result) => ({ kind: 'result', result } as const),
    (error: unknown) => ({ kind: 'error', error } as const),
  );
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  const first = await Promise.race([pending, deadline]).finally(() => clearTimeout(timer));
  let reason = 'Job timed out.';
  if (first !== 'timeout') {
    if (first.kind === 'result') return { timedOut: false, result: first.result };
    if (!(first.error instanceof CodingProcessTimeout)) throw first.error;
    reason = first.error.message;
  }
  controller.abort(new Error(reason));
  const slowStop = setTimeout(onSlowStop, stopGraceMs);
  try {
    // Always wait for the work to stop and recover the workspace, even if onTimeout throws.
    // Stop/recovery failures take precedence over an onTimeout error.
    let timeoutHandlerError: { error: unknown } | undefined;
    try {
      onTimeout(reason);
    } catch (error) {
      timeoutHandlerError = { error };
    }
    const stopped = await pending;
    if (stopped.kind === 'error' && stopped.error instanceof UnconfirmedProcessExit) throw stopped.error;
    try {
      await recoverWorkspace();
    } catch (err) {
      throw new UnconfirmedProcessExit('Could not restore the timed-out workspace.', { cause: err });
    }
    if (timeoutHandlerError) throw timeoutHandlerError.error;
    return { timedOut: true };
  } finally {
    clearTimeout(slowStop);
  }
}
