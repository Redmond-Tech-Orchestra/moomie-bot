import { getDb, registerMigration } from '../../db.js';
import {
  client,
  GuildScheduledEventEntityType,
  GuildScheduledEventStatus,
  type GuildScheduledEvent,
  type TextChannel,
} from '../../adapters/index.js';
import {
  CONCERT_SYNC_ENABLED,
  DISCORD_GUILD_ID,
  GITHUB_OWNER,
  GITHUB_REPO,
  ROADMAP_PROJECT_NUMBER,
  ROADMAP_REPO,
  WEBSITE_URL,
} from '../../config.js';
import { commentOnPR, getCommitParentSha, listPullRequestFiles, listRepoIssues, setProjectIssueDate, updateIssueBody } from '../coding/github-client.js';
import { getAllEvents } from '../tracker/store.js';
import { createLogger } from '../../logger.js';
import {
  diffConcerts,
  formatVenue,
  isTentative,
  localDate,
  matchEventsToShows,
  matchRoadmapIssue,
  matchTrackerEvent,
  parseShows,
  renderPinnedSummary,
  renderRoadmapSection,
  upsertManagedSection,
  venueFor,
  type ConcertChange,
  type Venues,
} from './concerts.js';
import { CONCERTS_PATH, VENUES_PATH, invalidateConcertCache, loadConcertContent } from './website-content.js';

const log = createLogger('ConcertSync');

registerMigration((db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS concert_sync_links (
      concert_id TEXT PRIMARY KEY,
      roadmap_issue INTEGER,
      discord_event_ids TEXT,
      pin_channel_id TEXT,
      pin_message_id TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
});

interface SyncLink {
  concert_id: string;
  roadmap_issue: number | null;
  discord_event_ids: string | null;
  pin_channel_id: string | null;
  pin_message_id: string | null;
}

function getLink(concertId: string): SyncLink {
  const row = getDb().prepare(`SELECT * FROM concert_sync_links WHERE concert_id = ?`).get(concertId) as SyncLink | undefined;
  return row ?? { concert_id: concertId, roadmap_issue: null, discord_event_ids: null, pin_channel_id: null, pin_message_id: null };
}

function saveLink(link: SyncLink): void {
  getDb().prepare(`
    INSERT INTO concert_sync_links (concert_id, roadmap_issue, discord_event_ids, pin_channel_id, pin_message_id, updated_at)
    VALUES (@concert_id, @roadmap_issue, @discord_event_ids, @pin_channel_id, @pin_message_id, datetime('now'))
    ON CONFLICT(concert_id) DO UPDATE SET
      roadmap_issue = excluded.roadmap_issue,
      discord_event_ids = excluded.discord_event_ids,
      pin_channel_id = excluded.pin_channel_id,
      pin_message_id = excluded.pin_message_id,
      updated_at = excluded.updated_at
  `).run(link);
}

function errorText(err: unknown): string {
  const status = (err as { status?: number }).status;
  const msg = err instanceof Error ? err.message : String(err);
  return status ? `${status} ${msg}` : msg;
}

const CONTENT_FILES = new Set([CONCERTS_PATH, VENUES_PATH]);

/**
 * Handle a merged website PR: if it touched concert content, mirror changed
 * concerts into the Roadmap, Discord scheduled events, and pinned channel
 * summaries, then report what happened on the PR.
 */
export async function handleWebsiteMerge(pr: { number: number; merged?: boolean; merge_commit_sha?: string | null }, repo: string): Promise<void> {
  if (!CONCERT_SYNC_ENABLED || repo !== GITHUB_REPO || !pr.merged || !pr.merge_commit_sha) return;
  const files = await listPullRequestFiles(repo, pr.number);
  if (!files.some((f) => CONTENT_FILES.has(f))) return;

  invalidateConcertCache();
  const parent = await getCommitParentSha(repo, pr.merge_commit_sha);
  const [before, after] = await Promise.all([
    parent ? loadConcertContent(parent) : Promise.resolve({ concerts: [], venues: {} }),
    loadConcertContent(pr.merge_commit_sha),
  ]);
  const changes = diffConcerts(before.concerts, before.venues, after.concerts, after.venues);
  if (!changes.length) {
    log.info(`Website PR #${pr.number} touched concert content but no synced details changed`);
    return;
  }

  const sourceUrl = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/blob/${pr.merge_commit_sha}/${CONCERTS_PATH}`;
  const report: string[] = [];
  for (const change of changes) {
    report.push(...await syncConcert(change, after.venues, sourceUrl));
  }
  log.info(`Concert sync for website PR #${pr.number}:\n${report.join('\n')}`);
  try {
    await commentOnPR(repo, pr.number, `🐄 Synced concert details from this merge:\n\n${report.join('\n')}`);
  } catch (err) {
    log.warn(`Could not comment sync report on PR #${pr.number}: ${errorText(err)}`);
  }
}

/** Push one concert's details to every derived place. Returns report lines. */
export async function syncConcert(change: ConcertChange, venues: Venues, sourceUrl: string): Promise<string[]> {
  const { concert } = change;
  const link = getLink(concert.id);
  const lines = [`**${concert.title}** (\`${concert.id}\`)`];
  const tentative = isTentative(concert);

  if (tentative) {
    lines.push('- Roadmap and Discord event: skipped (tentative, not public yet)');
  } else {
    lines.push(`- Roadmap: ${await syncRoadmap(change, venues, sourceUrl, link)}`);
    lines.push(`- Discord event: ${await syncDiscordEvents(change, venues, link)}`);
  }
  lines.push(`- Channel pin: ${await syncPinnedSummary(change, venues, link)}`);
  saveLink(link);
  return lines;
}

async function syncRoadmap(change: ConcertChange, venues: Venues, sourceUrl: string, link: SyncLink): Promise<string> {
  const { concert, before } = change;
  const shows = parseShows(concert);
  try {
    const issues = await listRepoIssues(ROADMAP_REPO);
    const linked = link.roadmap_issue ? issues.find((i) => i.number === link.roadmap_issue) : undefined;
    // Date matching is only safe for current concerts; past ones need an existing link or marker.
    const dates = concert.status === 'past' ? [] : [...(before ? parseShows(before) : []), ...shows].map((s) => s.date);
    const issue = linked ?? matchRoadmapIssue(issues, concert.id, dates) as typeof issues[number] | undefined;
    if (!issue) return `no matching issue in ${ROADMAP_REPO} (mention a show date like 4/1 in the issue, or add it by hand)`;
    link.roadmap_issue = issue.number;

    const body = upsertManagedSection(issue.body ?? '', concert.id, renderRoadmapSection(concert, venues, WEBSITE_URL, sourceUrl));
    const parts: string[] = [];
    if (body !== (issue.body ?? '')) {
      await updateIssueBody(ROADMAP_REPO, issue.number, body);
      parts.push(`updated #${issue.number}`);
    } else {
      parts.push(`#${issue.number} already current`);
    }

    const projectNumber = Number(ROADMAP_PROJECT_NUMBER);
    const lastShow = shows[shows.length - 1];
    if (projectNumber && lastShow) {
      try {
        const set = await setProjectIssueDate(ROADMAP_REPO, issue.number, projectNumber, 'End Date', lastShow.date);
        parts.push(set ? `project End Date ${lastShow.date}` : 'not on the project, End Date skipped');
      } catch (err) {
        parts.push(`project End Date not updated (${errorText(err)}; the GitHub App needs Organization projects: read and write)`);
      }
    }
    return parts.join(', ');
  } catch (err) {
    log.warn(`Roadmap sync failed for ${concert.id}: ${errorText(err)}`);
    return `failed (${errorText(err)})`;
  }
}

async function syncDiscordEvents(change: ConcertChange, venues: Venues, link: SyncLink): Promise<string> {
  const { concert, before } = change;
  if (concert.status === 'past') return 'skipped (past concert)';
  const shows = parseShows(concert);
  try {
    const guild = client.guilds.cache.get(DISCORD_GUILD_ID) ?? await client.guilds.fetch(DISCORD_GUILD_ID);
    const fetched = await guild.scheduledEvents.fetch();
    const active = [...fetched.values()].filter((e) => e.status === GuildScheduledEventStatus.Scheduled);
    const candidates = active
      .filter((e) => e.scheduledStartAt)
      .map((e) => ({ id: e.id, date: localDate(e.scheduledStartAt!) }));
    const linkedIds = link.discord_event_ids ? JSON.parse(link.discord_event_ids) as (string | null)[] : [];
    const matched = matchEventsToShows(candidates, shows, before ? parseShows(before) : [], linkedIds);
    link.discord_event_ids = JSON.stringify(matched.map((id) => id ?? null));

    const location = formatVenue(venueFor(concert, venues));
    const results: string[] = [];
    for (const [i, id] of matched.entries()) {
      const show = shows[i];
      if (!id) {
        results.push(`${show.label}: no scheduled event found`);
        continue;
      }
      const event = active.find((e) => e.id === id)!;
      results.push(`${show.label}: ${await updateScheduledEvent(event, show.start, location)}`);
    }
    return results.length ? results.join('; ') : 'no shows with dates';
  } catch (err) {
    log.warn(`Discord event sync failed for ${concert.id}: ${errorText(err)}`);
    return `failed (${errorText(err)}; the bot needs the Manage Events permission)`;
  }
}

async function updateScheduledEvent(event: GuildScheduledEvent, start: Date | undefined, location: string): Promise<string> {
  const edits: Parameters<GuildScheduledEvent['edit']>[0] = {};
  if (start && start.getTime() > Date.now() && event.scheduledStartTimestamp !== start.getTime()) {
    edits.scheduledStartTime = start;
    if (event.scheduledEndTimestamp) {
      const duration = event.scheduledEndTimestamp - (event.scheduledStartTimestamp ?? event.scheduledEndTimestamp);
      edits.scheduledEndTime = new Date(start.getTime() + Math.max(duration, 60 * 60_000));
    }
  }
  if (event.entityType === GuildScheduledEventEntityType.External && event.entityMetadata?.location !== location) {
    edits.entityMetadata = { location };
    if (!edits.scheduledEndTime && event.scheduledEndTimestamp) edits.scheduledEndTime = new Date(event.scheduledEndTimestamp);
  }
  if (!Object.keys(edits).length) return `"${event.name}" already current`;
  await event.edit(edits);
  return `updated "${event.name}"`;
}

async function syncPinnedSummary(change: ConcertChange, venues: Venues, link: SyncLink): Promise<string> {
  const { concert, before } = change;
  const content = renderPinnedSummary(concert, venues, WEBSITE_URL);
  try {
    if (link.pin_channel_id && link.pin_message_id) {
      const channel = await client.channels.fetch(link.pin_channel_id) as TextChannel | null;
      const message = await channel?.messages.fetch(link.pin_message_id).catch(() => undefined);
      if (message) {
        if (message.content !== content) await message.edit(content);
        return `updated in <#${link.pin_channel_id}>`;
      }
    }
    const dates = [...(before ? parseShows(before) : []), ...parseShows(concert)].map((s) => s.date);
    const trackerEvent = matchTrackerEvent(getAllEvents(), dates);
    if (!trackerEvent?.channel_id) return 'no event channel found for these dates';
    const channel = await client.channels.fetch(trackerEvent.channel_id) as TextChannel | null;
    if (!channel?.isTextBased()) return 'event channel is not a text channel';
    const message = await channel.send(content);
    link.pin_channel_id = channel.id;
    link.pin_message_id = message.id;
    try {
      await message.pin();
      return `posted and pinned in <#${channel.id}>`;
    } catch (err) {
      return `posted in <#${channel.id}> but could not pin (${errorText(err)}; the bot needs Pin Messages)`;
    }
  } catch (err) {
    log.warn(`Pinned summary sync failed for ${concert.id}: ${errorText(err)}`);
    return `failed (${errorText(err)})`;
  }
}
