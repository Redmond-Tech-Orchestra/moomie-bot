/**
 * Tracked configuration constants for the Redmond Tech Orchestra bot.
 * Most values can be overridden via environment variables; model and LLM
 * provider selection cannot.
 * Secrets (tokens, keys) stay in .env and are read directly via process.env.
 */

// Discord
export const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || '1500636126275440740';
export const DISCORD_GUILD_ID = process.env.DISCORD_GUILD_ID || '1198739951458717716';

// Tracker — Discord category snowflake IDs
export const PERFORMANCES_CATEGORY_ID = process.env.PERFORMANCES_CATEGORY_ID || '1314829117249687574';
export const ARCHIVED_CATEGORY_ID = process.env.ARCHIVED_CATEGORY_ID || '1314827819175378994';
export const TRACKER_SWIMLANE_CATEGORY_IDS = parseCsv(process.env.TRACKER_SWIMLANE_CATEGORY_IDS || [
  '1314828670761828404', // Logistics
  '1314828779436380170', // Marketing
  '1522719921308700812', // Technology
  '1314828932024897619', // Librarians
].join(','));
export const TRACKER_SWIMLANE_CHANNEL_IDS = parseCsv(process.env.TRACKER_SWIMLANE_CHANNEL_IDS || '');
export const TRACKER_IGNORED_CHANNEL_IDS = parseCsv(process.env.TRACKER_IGNORED_CHANNEL_IDS || [
  '1510218806146891876', // moomie-thinking
  '1500077195551576186', // bots
].join(','));
export const TRACKER_SWIMLANE_DATE = '9999-12-31';

function parseCsv(value: string): string[] {
  return value
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

// Dedicated text channel where Moomie opens a per-job thread to stream her live
// "thinking" trail. Leave empty to fall back to an inline trail in the origin
// surface (also used automatically for DM-originated jobs).
export const THINKING_CHANNEL_ID = process.env.THINKING_CHANNEL_ID || '1510218806146891876';

// GitHub
export const GITHUB_OWNER = process.env.GITHUB_OWNER || 'Redmond-Tech-Orchestra';
export const GITHUB_REPO = process.env.GITHUB_REPO || 'redmond-tech-orchestra.github.io';
export const GITHUB_BOT_REPO = process.env.GITHUB_BOT_REPO || 'moomie-bot';
export const GITHUB_APP_ID = process.env.GITHUB_APP_ID || '3591863';
export const GITHUB_APP_INSTALLATION_ID = process.env.GITHUB_APP_INSTALLATION_ID || '129284193';

// Server
export const PORT = process.env.PORT || '3000';

// Bot permissions
export const BOT_OWNER_ID = process.env.BOT_OWNER_ID || '127287481077989377';
export const MUSIC_ADMIN_ROLE = process.env.MUSIC_ADMIN_ROLE || 'Librarian';
// Discord role allowed to approve+merge PRs from inside Discord threads.
// Can be a role name or a snowflake ID.
export const WEB_APPROVER_ROLE = process.env.WEB_APPROVER_ROLE || 'moomie:web-approvers';

// Coding agent
export const CODING_AGENT = process.env.CODING_AGENT || 'codex';
export const AGENT_WORKSPACE = process.env.AGENT_WORKSPACE || './workspace';

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const STORAGE_MAINTENANCE_ENABLED = process.env.STORAGE_MAINTENANCE_ENABLED !== 'false';
export const STORAGE_MAINTENANCE_INTERVAL_HOURS = positiveNumber(process.env.STORAGE_MAINTENANCE_INTERVAL_HOURS, 6);
export const WORKSPACE_MAX_GB = positiveNumber(process.env.WORKSPACE_MAX_GB, 3);
export const WORKSPACE_RETENTION_DAYS = positiveNumber(process.env.WORKSPACE_RETENTION_DAYS, 30);
export const REBUILDABLE_RETENTION_DAYS = positiveNumber(process.env.REBUILDABLE_RETENTION_DAYS, 7);
export const TOOL_CACHE_MAX_GB = positiveNumber(process.env.TOOL_CACHE_MAX_GB, 2);
export const TOOL_CACHE_RETENTION_DAYS = positiveNumber(process.env.TOOL_CACHE_RETENTION_DAYS, 30);

// Eventbrite
export const EVENTBRITE_ORG_ID = process.env.EVENTBRITE_ORG_ID || '2020393260733';
export const EVENTBRITE_DATA_DIR = process.env.EVENTBRITE_DATA_DIR || './data/eventbrite';

// LLM provider and role → model mapping. Deliberately not overridable via env:
// the models that run in production are the ones committed here. Roles: chat
// (fast, tool use), extract (nuanced; also Eventbrite analysis), dedup (small
// judgment calls). Each provider needs its own API key in env
// (OPENAI_API_KEY / GEMINI_API_KEY).
export type LlmProvider = 'openai' | 'gemini';
export const LLM_PROVIDER: LlmProvider = 'openai';

export type LlmRole = 'chat' | 'extract' | 'dedup';

const MODELS: Record<LlmProvider, Record<LlmRole, string>> = {
  gemini: {
    chat: 'gemini-flash-latest',
    extract: 'gemini-pro-latest',
    dedup: 'gemini-flash-latest',
  },
  openai: {
    chat: 'gpt-6.1-terra',
    extract: 'gpt-6.2-sol',
    dedup: 'gpt-6.1-terra',
  },
};

export function modelFor(role: LlmRole): string {
  return MODELS[LLM_PROVIDER][role];
}

// Coding-agent models, also fixed in git. Gemini CLI's "pro" alias resolves to
// its current Pro model.
export const CODEX_MODEL = 'gpt-6.2-sol';
export const GEMINI_CLI_MODEL = 'pro';
