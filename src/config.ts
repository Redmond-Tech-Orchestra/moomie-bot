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
// Public origin nginx serves moomie on. Used for OAuth issuer/callback URLs.
export const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || 'https://moomie.redmondtechorchestra.org').replace(/\/+$/, '');
// OAuth client ID of the moomie GitHub App (its client secret stays in .env as
// GITHUB_APP_CLIENT_SECRET). Both are needed for MCP OAuth sign-in.
export const GITHUB_APP_CLIENT_ID = process.env.GITHUB_APP_CLIENT_ID || '';

// Bot permissions
export const BOT_OWNER_ID = process.env.BOT_OWNER_ID || '127287481077989377';
export const MUSIC_ADMIN_ROLE = process.env.MUSIC_ADMIN_ROLE || 'Librarian';
// Discord role allowed to approve+merge PRs from inside Discord threads.
// Can be a role name or a snowflake ID.
export const WEB_APPROVER_ROLE = process.env.WEB_APPROVER_ROLE || 'moomie:web-approvers';
// Discord role allowed to forget/edit Moomie's shared memory notes via /memory.
export const MEMORY_ADMIN_ROLE = process.env.MEMORY_ADMIN_ROLE || WEB_APPROVER_ROLE;

// Concert knowledge sync. The website's src/content/concerts.json (+ venues.json)
// is the source of truth; merged website PRs touching it fan out to the Roadmap
// issue + project and a pinned channel summary.
export const CONCERT_SYNC_ENABLED = process.env.CONCERT_SYNC_ENABLED !== 'false';
export const ROADMAP_REPO = process.env.ROADMAP_REPO || 'Roadmap';
// Org Projects (v2) number for "Concert Schedule". Empty disables project field
// updates. Writing needs the GitHub App's "Organization projects: read & write".
export const ROADMAP_PROJECT_NUMBER = process.env.ROADMAP_PROJECT_NUMBER ?? '1';
// Org Projects (v2) number for "Concert Planning": one issue per concert
// deliverable in the planning repo. Moomie only reads it (/concert-status and chat),
// which needs the GitHub App's "Organization projects: read" and access to the
// planning repo. Empty disables it.
export const PLANNING_PROJECT_NUMBER = process.env.PLANNING_PROJECT_NUMBER ?? '2';
export const WEBSITE_CONTENT_DIR = 'src/content';
export const WEBSITE_URL = (process.env.WEBSITE_URL || 'https://redmondtechorchestra.org').replace(/\/+$/, '');

// Coding agent (Codex CLI is the only one)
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

// Role → OpenAI model mapping. Deliberately not overridable via env: the
// models that run in production are the ones committed here. Roles: chat
// (fast, tool use), extract (nuanced; also Eventbrite analysis), dedup (small
// judgment calls). Authenticates with OPENAI_API_KEY.
export type LlmRole = 'chat' | 'extract' | 'dedup';

const MODELS: Record<LlmRole, string> = {
  chat: 'gpt-6.1-terra',
  extract: 'gpt-6.2-sol',
  dedup: 'gpt-6.1-terra',
};

export function modelFor(role: LlmRole): string {
  return MODELS[role];
}

// Coding-agent (Codex CLI) model, also fixed in git.
export const CODEX_MODEL = 'gpt-6.2-sol';
