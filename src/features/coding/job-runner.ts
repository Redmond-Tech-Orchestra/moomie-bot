import fs from 'node:fs';
import path from 'node:path';
import { getOctokit, getInstallationToken, getPullRequest } from './github-client.js';
import { getAgent } from './agents/index.js';
import type { AgentResult } from './agents/index.js';
import { copyToWorkspace, deleteUploads } from '../website/attachment-store.js';
import {
  insertJob,
  markRunning,
  markDone,
  markFailed,
  requeueInterrupted,
  getResumableJobs,
  pruneFinishedJobs,
} from './job-store.js';
import { getTrackedIssue, untrackIssue, getTrackedPR, untrackPR } from './issue-tracker.js';
import { notifyOnRevisionComplete } from './revision-notifier.js';
import { resolveActivity } from '../../adapters/index.js';
import type { ActivitySession, ActivityTarget } from '../../adapters/index.js';
import { AGENT_WORKSPACE, GITHUB_OWNER, GITHUB_REPO } from '../../config.js';
import { createLogger } from '../../logger.js';
import { holdActiveWorkspace } from './storage-maintenance.js';
import { runWithJobDeadline } from './job-deadline.js';
import { CodingProcessTimeout, runManagedProcess, UnconfirmedProcessExit } from './managed-process.js';

const log = createLogger('JobRunner');

const WORKSPACE_DIR = path.resolve(AGENT_WORKSPACE);
const MAX_QUEUE_SIZE = 5;
const JOB_TIMEOUT_MS = 35 * 60 * 1000; // 35 min (slightly above the coding agent's 30 min hard cap)
const WORKSPACE_RECOVERY_MS = 60 * 1000;
const JOB_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour — discard queued jobs older than this
const MAX_ATTEMPTS = 3; // give up resuming a job after this many interrupted runs

interface OrchestratorResult {
  success: boolean;
  prUrl?: string;
  prNumber?: number;
  issueNumber?: number;
  error?: string;
  summary?: string;
  /**
   * True when a live Discord surface already showed the user the terminal
   * result, so downstream webhook/notifier fallbacks should stay silent.
   */
  deliveredToUser?: boolean;
}

/** Resolve the live Discord surface for a tracked issue/PR, if any. */
function issueTarget(issueNumber: number | undefined, repo: string): ActivityTarget | undefined {
  if (!issueNumber) return undefined;
  const tracked = getTrackedIssue(issueNumber, repo);
  if (!tracked) return undefined;
  return { platform: tracked.platform, channelId: tracked.channelId, userId: tracked.userId, conversationRef: tracked.conversationRef, label: `Issue #${issueNumber}` };
}

function prTarget(prNumber: number, repo: string): ActivityTarget | undefined {
  const tracked = getTrackedPR(prNumber, repo);
  if (!tracked) return undefined;
  return { platform: tracked.platform, channelId: tracked.channelId, userId: tracked.userId, conversationRef: tracked.conversationRef, label: `PR #${prNumber} revision` };
}

// ─── Job Queue ────────────────────────────────────────────────────────────────

interface NewTaskJob {
  kind: 'new';
  options: CodingTaskOptions;
  resolve: (result: OrchestratorResult) => void;
  reject: (err: Error) => void;
  enqueuedAt: number;
  /** Row id in the coding_jobs table (for restart recovery). */
  dbId: number;
}

interface RevisionTaskJob {
  kind: 'revision';
  options: RevisionTaskOptions;
  resolve: (result: OrchestratorResult) => void;
  reject: (err: Error) => void;
  enqueuedAt: number;
  /** Row id in the coding_jobs table (for restart recovery). */
  dbId: number;
}

type QueuedJob = NewTaskJob | RevisionTaskJob;

const queue: QueuedJob[] = [];
let running = false;
let currentJobStart: number | null = null;
let pauseReason: string | null = null;
let warmupDone = false;
let warmupPromise: Promise<void> | null = null;

// Drain mode: when true, `processQueue` finishes the in-flight job but does NOT
// pick up the next one. A deploy flips this on, waits for the running job to
// settle, then swaps the container. Queued jobs persist (coding_jobs table) and
// resume on the next startup, so they're safe to leave behind.
let draining = false;

export function setDraining(value: boolean): void {
  if (draining !== value) log.info(value ? 'Entering drain mode — no new jobs will start.' : 'Exiting drain mode.');
  draining = value;
  if (!value) processQueue();
}

export function isDraining(): boolean {
  return draining;
}

function jobLabel(job: QueuedJob): string {
  if (job.kind === 'new') return `new#${job.options.issueNumber || '?'}`;
  return `rev#${job.options.repo}/PR${job.options.prNumber}`;
}

function jobAttachments(job: QueuedJob): string[] | undefined {
  return job.kind === 'new' ? job.options.attachments : undefined;
}

function jobRepo(job: QueuedJob): string {
  return job.kind === 'new' ? (job.options.repo || GITHUB_REPO) : job.options.repo;
}

async function processQueue(): Promise<void> {
  if (running || pauseReason || queue.length === 0) return;
  // Drain mode: leave queued jobs in place; they'll resume after the next start.
  if (draining) return;
  // Wait for warmup to finish before processing jobs
  if (!warmupDone && warmupPromise) await warmupPromise;
  if (running || pauseReason || draining) return;

  // Discard stale jobs that have been waiting too long
  while (queue.length > 0 && Date.now() - queue[0].enqueuedAt > JOB_MAX_AGE_MS) {
    const stale = queue.shift()!;
    log.warn(`Discarding stale job ${jobLabel(stale)} (queued ${Math.round((Date.now() - stale.enqueuedAt) / 60000)}min ago)`);
    markFailed(stale.dbId, { error: 'expired in queue' });
    stale.resolve({ success: false, error: 'Job expired — it waited too long in the queue.' });
    const atts = jobAttachments(stale);
    if (atts?.length) deleteUploads(atts);
  }

  if (queue.length === 0) return;
  running = true;
  currentJobStart = Date.now();

  const job = queue.shift()!;
  const repoDir = getRepoDir(jobRepo(job));
  const releaseWorkspace = holdActiveWorkspace(repoDir);
  const activity: JobActivity = { terminalStarted: false };
  let timedOut = false;
  let blocked = false;
  const label = `${jobLabel(job)} (job ID ${job.dbId})`;

  try {
    markRunning(job.dbId);
    const outcome = await runWithJobDeadline({
      timeoutMs: JOB_TIMEOUT_MS,
      stopGraceMs: WORKSPACE_RECOVERY_MS,
      work: (signal) => job.kind === 'new'
        ? executeTask(job.options, signal, activity)
        : executeRevision(job.options, signal, activity),
      onTimeout(reason) {
        timedOut = true;
        pauseReason = `Waiting for ${label} to stop and its workspace to be restored.`;
        log.error(`${label}: ${reason}`);
        const error = `${reason} Any changes already pushed may still exist.`;
        markFailed(job.dbId, { error });
        const deliveredToUser = reportFailure(activity, error);
        job.resolve({ success: false, error, deliveredToUser });
      },
      onSlowStop() {
        log.error(`Queue paused: ${pauseReason}`);
      },
      recoverWorkspace: () => restoreWorkspace(repoDir),
    });
    if (outcome.timedOut) {
      log.info(`Workspace restored after timeout for ${label}.`);
      return;
    }
    const { result } = outcome;
    if (result.success) markDone(job.dbId, result);
    else markFailed(job.dbId, result);
    job.resolve(result);
  } catch (err) {
    if (err instanceof UnconfirmedProcessExit) {
      blocked = true;
      pauseReason = `Workspace safety could not be verified for ${label}. Operator recovery required.`;
      log.error(`Queue paused: ${pauseReason}`, err);
      if (!timedOut) {
        const error = 'Could not verify coding process shutdown. The queue is paused for recovery.';
        markFailed(job.dbId, { error });
        job.resolve({ success: false, error, deliveredToUser: reportFailure(activity, error) });
        return;
      }
    } else if (timedOut) {
      log.error(`Failed to finish recording timeout for ${label}:`, err);
    }
    if (!timedOut) markFailed(job.dbId, { error: String(err) });
    // Nothing happens if the timeout already resolved the caller's promise.
    job.reject(err instanceof Error ? err : new Error(String(err)));
  } finally {
    const atts = jobAttachments(job);
    if (atts?.length) deleteUploads(atts);
    if (!blocked) {
      releaseWorkspace();
      running = false;
      currentJobStart = null;
      pauseReason = null;
      void processQueue();
    }
  }
}

interface JobActivity {
  session?: ActivitySession;
  terminalStarted: boolean;
}

function jobActivity(target: ActivityTarget | undefined, signal: AbortSignal, activity: JobActivity): ActivitySession {
  const session = resolveActivity(target);
  activity.session = session;
  return {
    get delivered() { return session.delivered; },
    ack: () => session.ack(signal),
    work: (progress) => { if (!signal.aborted) session.work(progress); },
    done: (result) => {
      signal.throwIfAborted();
      activity.terminalStarted = true;
      return session.done(result);
    },
    fail: (reason) => {
      signal.throwIfAborted();
      activity.terminalStarted = true;
      return session.fail(reason);
    },
  };
}

function reportFailure(activity: JobActivity, reason: string): boolean {
  const session = activity.session;
  if (!session) return false;
  if (activity.terminalStarted) return true;
  if (!session.delivered) return false;
  void session.fail(reason).catch((err) => log.error('Could not update the failed job status:', err));
  return true;
}

// ─── Git Helpers ──────────────────────────────────────────────────────────────

async function git(args: string[], cwd: string | undefined, signal: AbortSignal, options?: { input?: string; env?: NodeJS.ProcessEnv }): Promise<string> {
  let stdout = '';
  const code = await runManagedProcess('git', args, {
    cwd, signal, ...options,
    onStdout: (data) => { stdout += data; },
  });
  if (code !== 0) throw new Error(`git ${args[0]} failed (exit ${code}).`);
  return stdout.trim();
}

function rethrowIfStopping(err: unknown, signal: AbortSignal): void {
  if (err instanceof UnconfirmedProcessExit || err instanceof CodingProcessTimeout) throw err;
  signal.throwIfAborted();
}

async function restoreWorkspace(repoDir: string): Promise<void> {
  if (!fs.existsSync(repoDir)) return;
  const signal = AbortSignal.timeout(WORKSPACE_RECOVERY_MS);
  excludeMaintenanceMarker(repoDir);
  await git(['checkout', '-f', '-B', 'main', 'origin/main'], repoDir, signal);
  await git(['clean', '-fd'], repoDir, signal);
  fs.rmSync(path.join(repoDir, '.github', 'issue-assets'), { recursive: true, force: true });
  if (await git(['status', '--porcelain'], repoDir, signal)) {
    throw new Error('The active checkout remains dirty after timeout cleanup.');
  }
}

function getRepoDir(repo?: string): string {
  const repoSlug = repo || GITHUB_REPO;
  return path.join(WORKSPACE_DIR, `${GITHUB_OWNER}--${repoSlug}`);
}

async function cloneOrPull(repo: string | undefined, signal: AbortSignal): Promise<string> {
  const repoSlug = repo || GITHUB_REPO;
  const repoDir = getRepoDir(repoSlug);
  const token = await getInstallationToken(signal);
  signal.throwIfAborted();

  if (!fs.existsSync(repoDir)) {
    fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
    const cloneUrl = `https://github.com/${GITHUB_OWNER}/${repoSlug}.git`;
    await git(['clone', cloneUrl, repoDir], undefined, signal, {
      env: {
        ...process.env,
        GIT_ASKPASS: 'echo',
        GIT_USERNAME: 'x-access-token',
        GIT_PASSWORD: token,
        GIT_TERMINAL_PROMPT: '0',
      },
    });
    // Configure credential for future operations on this repo
    await git(['config', 'credential.helper', ''], repoDir, signal);
    await git(['remote', 'set-url', 'origin', cloneUrl], repoDir, signal);
    excludeMaintenanceMarker(repoDir);
  } else {
    excludeMaintenanceMarker(repoDir);
    // Set fresh token for pull
    await setGitToken(repoDir, token, signal, repoSlug);
    await git(['checkout', 'main'], repoDir, signal);
    await git(['fetch', 'origin', 'main'], repoDir, signal);
    await git(['reset', '--hard', 'origin/main'], repoDir, signal);
  }

  // Pre-install npm deps so the agent doesn't burn its idle-timeout on a cold
  // `npx tsc` install. Only runs when the repo has a package.json and there's
  // no node_modules yet — once populated, the agent can manage incremental
  // installs itself. Failures here are non-fatal: the agent can retry.
  await ensureNodeModules(repoDir, signal);

  return repoDir;
}

/**
 * The usage marker is deliberately stored in the checkout so maintenance can
 * use its timestamp, but it must not participate in repository operations.
 */
function excludeMaintenanceMarker(repoDir: string): void {
  const excludePath = path.join(repoDir, '.git', 'info', 'exclude');
  const marker = '.moomie-last-used';
  try {
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    if (existing.split(/\r?\n/).some((line) => line.trim() === marker)) return;
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(excludePath, `${prefix}${marker}\n`);
  } catch (err) {
    log.warn(`Could not configure local Git excludes in ${path.basename(repoDir)}:`, err);
  }
}

async function ensureNodeModules(repoDir: string, signal: AbortSignal): Promise<void> {
  if (!fs.existsSync(path.join(repoDir, 'package.json'))) return;
  if (fs.existsSync(path.join(repoDir, 'node_modules'))) return;

  const hasLockfile = fs.existsSync(path.join(repoDir, 'package-lock.json'));
  const npmArgs = hasLockfile
    ? ['ci', '--prefer-offline', '--no-audit', '--no-fund']
    : ['install', '--prefer-offline', '--no-audit', '--no-fund'];

  log.info(`Installing npm deps in ${path.basename(repoDir)} (npm ${npmArgs[0]})…`);
  const start = Date.now();
  try {
    const code = await runManagedProcess('npm', npmArgs, {
      cwd: repoDir,
      signal,
      env: { ...process.env, npm_config_progress: 'false' },
    });
    if (code !== 0) throw new Error(`npm ${npmArgs[0]} exited with code ${code}.`);
    log.info(`npm ${npmArgs[0]} done in ${Math.round((Date.now() - start) / 1000)}s`);
  } catch (err) {
    if (signal.aborted && !(err instanceof UnconfirmedProcessExit)) {
      try {
        await fs.promises.rm(path.join(repoDir, 'node_modules'), { recursive: true, force: true });
      } catch (cleanupErr) {
        throw new UnconfirmedProcessExit('Could not remove the interrupted dependency install.', { cause: cleanupErr });
      }
    }
    rethrowIfStopping(err, signal);
    log.warn(`npm ${npmArgs[0]} failed in ${path.basename(repoDir)} (agent will retry if needed):`, err);
  }
}

/** Configure git credential for the repo so push/pull uses the given token. */
async function setGitToken(repoDir: string, token: string, signal: AbortSignal, repo?: string): Promise<void> {
  const repoSlug = repo || GITHUB_REPO;
  const url = `https://x-access-token:${token}@github.com/${GITHUB_OWNER}/${repoSlug}.git`;
  await git(['remote', 'set-url', 'origin', url], repoDir, signal);
}

async function cleanupLocalBranches(repoDir: string, signal: AbortSignal): Promise<void> {
  try {
    // Delete all local moomie/* branches except the current one
    const branches = await git(['branch', '--list', 'moomie/*'], repoDir, signal);
    for (const branch of branches.split('\n')) {
      const name = branch.replace(/^\*?\s*/, '').trim();
      if (name) {
        try { await git(['branch', '-D', name], repoDir, signal); } catch (err) { rethrowIfStopping(err, signal); }
      }
    }
    // Prune remote tracking refs
    await git(['remote', 'prune', 'origin'], repoDir, signal);
  } catch (err) {
    rethrowIfStopping(err, signal);
  }
}

// ─── Pre-clone on import ──────────────────────────────────────────────────────

export function warmupRepo(): void {
  warmupPromise = (async () => {
    const repoDir = getRepoDir();
    const releaseWorkspace = holdActiveWorkspace(repoDir);
    const signal = AbortSignal.timeout(JOB_TIMEOUT_MS);
    const onTimeout = () => { pauseReason = 'Waiting for interrupted workspace warmup to stop.'; };
    signal.addEventListener('abort', onTimeout, { once: true });
    let blocked = false;
    try {
      await cloneOrPull(undefined, signal);
      await cleanupLocalBranches(repoDir, signal);
      log.info(`Repo ready at ${repoDir}`);
    } catch (err) {
      try {
        if (err instanceof UnconfirmedProcessExit) throw err;
        if (signal.aborted) await restoreWorkspace(repoDir);
        log.error('Warmup failed (will retry on first job):', err);
      } catch (recoveryErr) {
        blocked = true;
        pauseReason = 'Workspace safety could not be verified after warmup. Operator recovery required.';
        log.error(`Queue paused: ${pauseReason}`, recoveryErr);
      }
    } finally {
      signal.removeEventListener('abort', onTimeout);
      if (!blocked) {
        pauseReason = null;
        releaseWorkspace();
      }
      warmupDone = true;
    }
  })();
}

// ─── Public API ───────────────────────────────────────────────────────────────

interface CodingTaskOptions {
  task: string;
  title?: string;
  issueNumber?: number;
  requestedBy: string;
  /** Filenames in the uploads/ directory to copy into the workspace */
  attachments?: string[];
  /** Target repo slug (defaults to GITHUB_REPO). Use GITHUB_BOT_REPO for self-patching. */
  repo?: string;
}

export function getQueueStatus(): { running: boolean; queued: number; runningForMs: number | null; draining: boolean; pauseReason: string | null } {
  return {
    running,
    queued: queue.length,
    runningForMs: currentJobStart ? Date.now() - currentJobStart : null,
    draining,
    pauseReason,
  };
}

/**
 * Drain waiting jobs without unlocking a checkout used by an in-flight job.
 */
export function forceResetQueue(): { drained: number; pauseReason: string | null } {
  if (pauseReason) return { drained: 0, pauseReason };
  const drained = queue.length;
  for (const job of queue) {
    markFailed(job.dbId, { error: 'force-reset by admin' });
    job.resolve({ success: false, error: 'Queue was force-reset by admin.' });
    const atts = jobAttachments(job);
    if (atts?.length) deleteUploads(atts);
  }
  queue.length = 0;
  log.warn(`Queue force-reset. Drained ${drained} queued jobs.`);
  return { drained, pauseReason: null };
}

export function runCodingTask(options: CodingTaskOptions): Promise<OrchestratorResult> {
  if (queue.length >= MAX_QUEUE_SIZE) {
    return Promise.resolve({
      success: false,
      error: `Queue is full (${MAX_QUEUE_SIZE} jobs waiting). Try again later.`,
    });
  }

  log.info(`Queued new#${options.issueNumber || '?'} (${queue.length + 1} in queue, ${running ? 'one running' : 'idle'})`);

  const dbId = insertJob('new', options);
  return new Promise((resolve, reject) => {
    queue.push({ kind: 'new', options, resolve, reject, enqueuedAt: Date.now(), dbId });
    processQueue();
  });
}

export interface RevisionTaskOptions {
  repo: string;
  prNumber: number;
  feedback: string;
  requestedBy: string;
}

/**
 * Enqueue a revision job that re-checks-out an existing PR branch and applies
 * additional changes from user feedback. Result-comment posting is the caller's
 * responsibility — `executeRevision` only handles git/agent and posts a status
 * comment on the PR itself.
 */
export function runRevisionTask(options: RevisionTaskOptions): Promise<OrchestratorResult> {
  if (queue.length >= MAX_QUEUE_SIZE) {
    return Promise.resolve({
      success: false,
      error: `Queue is full (${MAX_QUEUE_SIZE} jobs waiting). Try again later.`,
    });
  }

  log.info(`Queued rev#${options.repo}/PR${options.prNumber} (${queue.length + 1} in queue, ${running ? 'one running' : 'idle'})`);

  const dbId = insertJob('revision', options);
  return new Promise((resolve, reject) => {
    queue.push({ kind: 'revision', options, resolve, reject, enqueuedAt: Date.now(), dbId });
    processQueue();
  });
}

/**
 * Re-enqueue jobs that were queued or running when the process last stopped
 * (deploy, crash, OOM). Called once on startup. A job caught mid-run can't be
 * resumed in place — an LLM agent run isn't checkpointable — so it's retried
 * from scratch; `executeTask` guards against duplicate PRs for the same branch.
 *
 * Recovered jobs have no live caller to await them, so notifications are
 * re-attached here: recovered *revisions* are wired back through
 * `notifyOnRevisionComplete` (the `tracked_prs` row persists), and recovered
 * *new* jobs are notified by the GitHub `pull_request.opened` webhook (which
 * looks up the still-tracked issue) — so those only need a status update.
 */
export function recoverJobs(): void {
  pruneFinishedJobs();
  const rows = getResumableJobs();
  if (rows.length === 0) return;

  let resumed = 0;
  for (const row of rows) {
    const interrupted = row.status === 'running';
    const ageMs = Date.now() - row.enqueued_at * 1000;

    if (ageMs > JOB_MAX_AGE_MS) {
      markFailed(row.id, { error: 'expired before recovery' });
      log.warn(`Skipping stale ${row.kind} job #${row.id} (queued ${Math.round(ageMs / 60000)}min ago).`);
      continue;
    }
    if (interrupted && row.attempts + 1 >= MAX_ATTEMPTS) {
      markFailed(row.id, { error: `gave up after ${row.attempts + 1} interrupted attempts` });
      log.warn(`Giving up on ${row.kind} job #${row.id} after ${row.attempts + 1} attempts.`);
      continue;
    }

    let options: CodingTaskOptions | RevisionTaskOptions;
    try {
      options = JSON.parse(row.payload);
    } catch (err) {
      markFailed(row.id, { error: `unparseable payload: ${err}` });
      continue;
    }

    if (interrupted) requeueInterrupted(row.id);
    const enqueuedAt = row.enqueued_at * 1000;
    if (row.kind === 'new') {
      const noop = () => {};
      queue.push({ kind: 'new', options: options as CodingTaskOptions, resolve: noop, reject: noop, enqueuedAt, dbId: row.id });
    } else {
      // Re-attach the completion ping: build a real promise around the queued
      // job so the originating channel (still in tracked_prs) gets notified.
      const opts = options as RevisionTaskOptions;
      const p = new Promise<OrchestratorResult>((resolve, reject) => {
        queue.push({ kind: 'revision', options: opts, resolve, reject, enqueuedAt, dbId: row.id });
      });
      notifyOnRevisionComplete(opts.repo, opts.prNumber, p);
    }
    resumed++;
  }

  if (resumed > 0) {
    log.info(`Recovered ${resumed} coding job(s) from the previous run.`);
    processQueue();
  }
}

// ─── Task Execution ───────────────────────────────────────────────────────────

async function executeTask(options: CodingTaskOptions, signal: AbortSignal, activity: JobActivity): Promise<OrchestratorResult> {
  const { task, title, issueNumber, requestedBy, attachments, repo } = options;
  const targetRepo = repo || GITHUB_REPO;
  const prTitle = title || task.split('\n')[0].slice(0, 80);
  const agent = getAgent();

  log.info(`Starting task with ${agent.name} on ${targetRepo}: "${prTitle}"`);

  // 1. Ensure repo is up to date
  let repoDir: string;
  try {
    repoDir = await cloneOrPull(targetRepo, signal);
  } catch (err) {
    rethrowIfStopping(err, signal);
    return { success: false, error: `Failed to set up repo: ${err}` };
  }

  // 2. Create a feature branch
  const branchName = `moomie/${issueNumber || Date.now()}-${prTitle.slice(0, 30).replace(/[^a-z0-9]/gi, '-').toLowerCase()}`;
  try {
    await git(['checkout', '-b', branchName], repoDir, signal);
  } catch (err) {
    rethrowIfStopping(err, signal);
    await git(['checkout', branchName], repoDir, signal);
    await git(['reset', '--hard', 'main'], repoDir, signal);
  }

  // 2.5 Copy attachments into the workspace
  signal.throwIfAborted();
  if (attachments && attachments.length > 0) {
    const destDir = path.join(repoDir, '.github', 'issue-assets');
    for (const fileName of attachments) {
      try {
        copyToWorkspace(fileName, destDir);
      } catch (err) {
        log.warn(`Failed to copy attachment ${fileName}:`, err);
      }
    }
  }

  // 3. Run the coding agent. If the originating issue is tracked back to a
  //    Discord channel, stream the agent's thinking into a single live message
  //    there (ack → work → done/fail). Untracked / non-Discord jobs get a no-op
  //    session and fall back to the webhook's completion notification.
  const session = jobActivity(issueTarget(issueNumber, targetRepo), signal, activity);
  await session.ack();
  signal.throwIfAborted();
  // Once a live surface delivered the result, untrack so the webhook fallbacks
  // (`pull_request.opened`, label `.then`) don't post a duplicate completion.
  const settle = async (r: OrchestratorResult): Promise<OrchestratorResult> => {
    if (session.delivered && issueNumber) untrackIssue(issueNumber, targetRepo);
    return { ...r, deliveredToUser: session.delivered };
  };

  let result: AgentResult;
  try {
    result = await agent.execute(
      { prompt: task },
      repoDir,
      (p) => session.work(p),
      signal,
    );
  } catch (err) {
    rethrowIfStopping(err, signal);
    await git(['checkout', 'main'], repoDir, signal);
    await session.fail(`Couldn't complete the task: ${err}.`);
    return settle({ success: false, error: `Agent failed: ${err}` });
  }

  signal.throwIfAborted();
  if (!result.success) {
    await git(['checkout', 'main'], repoDir, signal);
    await session.fail(`Couldn't complete the task: ${result.error || 'agent reported failure'}.`);
    return settle({ success: false, error: result.error || 'Agent reported failure.' });
  }

  // 4. Clean up temp attachments so they aren't committed
  const issueAssetsDir = path.join(repoDir, '.github', 'issue-assets');
  if (fs.existsSync(issueAssetsDir)) {
    fs.rmSync(issueAssetsDir, { recursive: true, force: true });
  }

  // 5. Check if there are actual changes
  const status = await git(['status', '--porcelain'], repoDir, signal);
  if (!status) {
    await git(['checkout', 'main'], repoDir, signal);
    await session.fail('Finished, but ended up making no changes.');
    return settle({ success: false, error: 'Agent finished but made no changes.' });
  }

  // 6. Commit and push
  try {
    await git(['add', '-A'], repoDir, signal);
    const commitMsg = issueNumber
      ? `${prTitle}\n\nFixes #${issueNumber}\nRequested by ${requestedBy}`
      : `${prTitle}\n\nRequested by ${requestedBy}`;
    // Use -F - to pass commit message via stdin (avoids shell injection)
    await git(['commit', '-F', '-'], repoDir, signal, { input: commitMsg });
    // Refresh token before push (installation tokens expire after ~1hr)
    const pushToken = await getInstallationToken(signal);
    await setGitToken(repoDir, pushToken, signal, targetRepo);
    await git(['push', 'origin', branchName, '--force'], repoDir, signal);
  } catch (err) {
    rethrowIfStopping(err, signal);
    await git(['checkout', 'main'], repoDir, signal);
    await session.fail(`Made changes but couldn't push them: ${err}.`);
    return settle({ success: false, error: `Failed to push: ${err}` });
  }

  // 6. Open a PR
  try {
    // The branch is already pushed. Finish local cleanup before opening the
    // PR so the live status can untrack synchronously once GitHub responds.
    await git(['checkout', 'main'], repoDir, signal);
    try { await git(['branch', '-D', branchName], repoDir, signal); } catch (err) { rethrowIfStopping(err, signal); }
    signal.throwIfAborted();
    const octokit = getOctokit();
    // Reference the issue instead of inlining the full task, which may
    // contain internal data (MCP URLs, channel IDs, investigation prompts).
    const taskSection = issueNumber
      ? `See #${issueNumber} for details.`
      : task;

    const prBody = [
      `## Task`,
      taskSection,
      '',
      `## Summary`,
      result.summary,
      '',
      `---`,
      `Requested by **${requestedBy}** via Discord`,
      issueNumber ? `Fixes #${issueNumber}` : '',
    ].filter(Boolean).join('\n');

    // Idempotency guard: a recovered/retried job may have already opened a PR
    // for this branch before the process was killed. Reuse it instead of letting
    // pulls.create 422 on a duplicate head.
    const existing = await octokit.pulls.list({
      owner: GITHUB_OWNER,
      repo: targetRepo,
      head: `${GITHUB_OWNER}:${branchName}`,
      state: 'open',
      request: { signal },
    });
    signal.throwIfAborted();
    const pr = existing.data[0] ?? (await octokit.pulls.create({
      owner: GITHUB_OWNER,
      repo: targetRepo,
      title: prTitle,
      body: prBody,
      head: branchName,
      base: 'main',
      request: { signal },
    })).data;
    if (existing.data[0]) {
      log.info(`Reusing existing PR #${pr.number} for ${branchName} (recovered job).`);
    }

    signal.throwIfAborted();

    log.audit({
      type: 'coding',
      model: agent.name,
      input_summary: `#${issueNumber ?? '?'}: ${prTitle}`.slice(0, 500),
      result: `PR created: ${pr.html_url}`,
    });

    const previewNote = targetRepo === GITHUB_REPO
      ? `\nProposed change: https://preview.redmondtechorchestra.org`
      : '';
    // Untrack BEFORE the (awaited) Discord delivery: everything since
    // `pulls.create` has been synchronous, so the `pull_request.opened` webhook
    // can't have been processed yet. Untracking now guarantees that fallback
    // sees no tracked issue and stays silent — no duplicate completion message.
    if (session.delivered && issueNumber) untrackIssue(issueNumber, targetRepo);
    await session.done({
      headline: `Opened PR #${pr.number}: ${pr.html_url}${previewNote}`,
      actions: { kind: 'pr-actions', repo: targetRepo, prNumber: pr.number },
    });

    return settle({
      success: true,
      prUrl: pr.html_url,
      prNumber: pr.number,
      issueNumber,
      summary: result.summary,
    });
  } catch (err) {
    rethrowIfStopping(err, signal);
    await git(['checkout', 'main'], repoDir, signal);
    log.audit({
      type: 'coding',
      model: agent.name,
      input_summary: `#${issueNumber ?? '?'}: ${prTitle}`.slice(0, 500),
      result: `Failed: ${err}`,
    });
    await session.fail(`Pushed the changes but couldn't open the PR: ${err}.`);
    return settle({ success: false, error: `PR creation failed: ${err}` });
  }
}

// ─── Revision Execution ──────────────────────────────────────────────────────

/**
 * Apply user feedback to an existing PR. Checks out the PR's head branch,
 * runs the agent, force-pushes, and posts a status comment on the PR.
 */
async function executeRevision(options: RevisionTaskOptions, signal: AbortSignal, activity: JobActivity): Promise<OrchestratorResult> {
  const { repo, prNumber, feedback, requestedBy } = options;
  const agent = getAgent();

  log.info(`Revising ${repo}/PR${prNumber} via ${agent.name} (requested by ${requestedBy})`);

  // 1. Fetch PR metadata + verify it's a moomie PR on an open branch
  const pr = await getPullRequest(repo, prNumber, signal);
  signal.throwIfAborted();
  if (!pr) return { success: false, error: `PR #${prNumber} not found.` };
  if (pr.state !== 'open') return { success: false, error: `PR #${prNumber} is ${pr.state}.` };

  // 2. Ensure repo is local
  let repoDir: string;
  try {
    repoDir = await cloneOrPull(repo, signal);
  } catch (err) {
    rethrowIfStopping(err, signal);
    return { success: false, error: `Failed to set up repo: ${err}` };
  }

  // 3. Check out the PR head branch (force-sync to remote)
  const branchName = pr.headRef;
  try {
    await git(['fetch', 'origin', branchName], repoDir, signal);
    await git(['checkout', '-B', branchName, `origin/${branchName}`], repoDir, signal);
  } catch (err) {
    rethrowIfStopping(err, signal);
    await git(['checkout', 'main'], repoDir, signal);
    return { success: false, error: `Failed to checkout ${branchName}: ${err}` };
  }

  // 4. Build the revision prompt — give the agent context on what's already
  //    been done plus what the user wants changed.
  const prompt = [
    `You previously opened PR #${prNumber} titled "${pr.title}" with this description:`,
    '---',
    pr.body || '(no body)',
    '---',
    '',
    `A user has now reviewed the PR and is requesting follow-up changes:`,
    '',
    feedback,
    '',
    `Apply these changes to the existing branch. Only make changes related to the user's feedback — do not undo or rework anything from the original PR unless explicitly asked.`,
  ].join('\n');

  // 5. Run the agent. If the revision was requested from a Discord channel,
  //    stream the agent's thinking into a single live message there and finalize
  //    it with the result (ack → work → done/fail). Untracked / non-Discord
  //    jobs get a no-op session and fall back to `notifyOnRevisionComplete`.
  const session = jobActivity(prTarget(prNumber, repo), signal, activity);
  await session.ack();
  signal.throwIfAborted();
  const settle = async (r: OrchestratorResult): Promise<OrchestratorResult> => {
    if (session.delivered) untrackPR(prNumber, repo);
    return { ...r, deliveredToUser: session.delivered };
  };

  let result: AgentResult;
  try {
    result = await agent.execute({ prompt }, repoDir, (p) => session.work(p), signal);
  } catch (err) {
    rethrowIfStopping(err, signal);
    await git(['checkout', 'main'], repoDir, signal);
    await session.fail(`Couldn't apply revision: ${err}.`);
    return settle({ success: false, error: `Agent failed: ${err}` });
  }

  signal.throwIfAborted();
  if (!result.success) {
    await git(['checkout', 'main'], repoDir, signal);
    await session.fail(`Couldn't apply revision: ${result.error || 'agent reported failure'}.`);
    return settle({ success: false, error: result.error || 'Agent reported failure.' });
  }

  // 6. Anything to commit?
  const changes = await git(['status', '--porcelain'], repoDir, signal);
  if (!changes) {
    await git(['checkout', 'main'], repoDir, signal);
    await session.fail(`Took a look but didn't end up changing anything.`);
    return settle({ success: false, error: 'Agent finished but made no changes.' });
  }

  // 7. Commit + push
  let newSha: string;
  try {
    await git(['add', '-A'], repoDir, signal);
    const commitMsg = `Revision: ${feedback.split('\n')[0].slice(0, 80)}\n\nRequested by ${requestedBy}`;
    await git(['commit', '-F', '-'], repoDir, signal, { input: commitMsg });
    const pushToken = await getInstallationToken(signal);
    await setGitToken(repoDir, pushToken, signal, repo);
    await git(['push', 'origin', branchName], repoDir, signal);
    newSha = await git(['rev-parse', '--short', 'HEAD'], repoDir, signal);
  } catch (err) {
    rethrowIfStopping(err, signal);
    await git(['checkout', 'main'], repoDir, signal);
    await session.fail(`Made changes but couldn't push them: ${err}.`);
    return settle({ success: false, error: `Failed to push: ${err}` });
  }
  await git(['checkout', 'main'], repoDir, signal);

  signal.throwIfAborted();

  log.audit({
    type: 'coding',
    model: agent.name,
    input_summary: `revision ${repo}/PR${prNumber}: ${feedback.slice(0, 200)}`,
    result: `Pushed ${newSha}`,
  });

  await session.done({
    headline: `Revision pushed to PR #${prNumber} (\`${newSha}\`): ${pr.htmlUrl}`,
    actions: { kind: 'pr-actions', repo, prNumber },
  });

  return settle({ success: true, prUrl: pr.htmlUrl, prNumber: pr.number, summary: result.summary });
}
