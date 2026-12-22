import 'dotenv/config';
import { startDiscord, client } from './adapters/discord.js';
import { startServer } from './webhook-server.js';
import { warmupRepo, forceResetQueue, recoverJobs } from './features/coding/job-runner.js';
import { getDb } from './db.js';
import { scrubStoredSecrets, startLogPruning } from './logger.js';
import { reapStaleSandboxes } from './features/sandbox/python-runner.js';
import { interruptActiveChatTurns } from './features/chat/active-turns.js';
import { startStorageMaintenance } from './features/coding/storage-maintenance-service.js';
import { logDocumentsStartup } from './features/documents/chat-tools.js';
import { startDayOfCleanup } from './features/tracker/day-of-cleanup.js';
import { startDailySalesCards } from './features/eventbrite/daily-sales-cards.js';

// ─── Validate required env vars (secrets only — non-secrets have defaults in config.ts) ──
const required = ['DISCORD_TOKEN', 'GITHUB_APP_PRIVATE_KEY_PATH'];
const missing = required.filter((k) => !process.env[k]);
if (missing.length > 0) {
  console.error(`[Startup] Missing required env vars: ${missing.join(', ')}`);
  process.exit(1);
}

if (!process.env.GITHUB_WEBHOOK_SECRET) {
  console.warn('[Startup] GITHUB_WEBHOOK_SECRET not set — webhook signature verification disabled');
}

// ─── Start services ──────────────────────────────────────────────────────────
await startDiscord(() => startDailySalesCards(client));
startServer(client);
await startStorageMaintenance();
warmupRepo();
// Re-enqueue coding jobs that were queued or running when we last stopped
// (deploy/crash). Runs after warmupRepo so the agent workspace is ready; the
// queue itself waits on warmup before executing anything.
recoverJobs();
try {
  const scrubbed = scrubStoredSecrets();
  if (scrubbed > 0) console.log(`[Startup] Redacted secrets in ${scrubbed} stored log/audit values`);
} catch (err) {
  console.error('[Startup] Secret scrub of stored logs failed:', err);
}
startLogPruning();
logDocumentsStartup();
startDayOfCleanup();

// Reap any python sandbox tmpdirs left over from a prior crash (older than 1h).
// Normal runs clean up in a `finally`; this only matters after SIGKILL / OOM.
reapStaleSandboxes()
  .then(({ reaped, bytesFreed }) => {
    if (reaped > 0) {
      console.log(`[Startup] Reaped ${reaped} stale python sandbox dirs (${(bytesFreed / 1024).toFixed(1)} KB)`);
    }
  })
  .catch((err) => console.warn('[Startup] Sandbox reap failed:', err));

console.log('Moomie bot is running.');

// ─── Graceful shutdown ───────────────────────────────────────────────────────
async function shutdown(signal: string) {
  console.log(`[Shutdown] Received ${signal}, cleaning up...`);
  await Promise.race([
    interruptActiveChatTurns(`shutdown ${signal}`),
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ]);
  client.destroy();
  try { getDb().close(); } catch { /* best effort during shutdown */ }
  process.exit(0);
}

process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGUSR1', () => {
  const { drained, pauseReason } = forceResetQueue();
  if (pauseReason) console.warn(`[Admin] Queue reset refused: ${pauseReason}`);
  else console.log(`[Admin] SIGUSR1 received: ${drained} waiting job(s) drained`);
});
