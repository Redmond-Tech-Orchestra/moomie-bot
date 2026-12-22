import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EVENTBRITE_DATA_DIR, TRACKER_SWIMLANE_DATE } from '../../config.js';
import { getDb, registerMigration } from '../../db.js';
import { createLogger } from '../../logger.js';
import { parseShows, type Concert } from '../org-knowledge/concerts.js';
import { loadConcertContent } from '../org-knowledge/website-content.js';
import { getEventByChannelId } from '../tracker/store.js';
import { eventMetadata, listOrganizationEvents, type ActiveEvent, type OrgEventRaw } from './live.js';
import { rankSalesDates, SALES_AMBIGUITY_MARGIN, SALES_AUTO_MIN, salesTitleScore } from './sales-card.js';
import { eventDir } from './snapshot.js';

const log = createLogger('SalesLinks');

registerMigration((db) => db.exec(`
  CREATE TABLE IF NOT EXISTS concert_eventbrite_links (
    event_id TEXT PRIMARY KEY,
    concert_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('auto', 'confirmed'))
  );
  CREATE INDEX IF NOT EXISTS concert_eventbrite_concert ON concert_eventbrite_links (concert_id, source);
`));

interface SalesLink { event_id: string; concert_id: string; source: 'auto' | 'confirmed' }

function getLink(id: string): SalesLink | undefined {
  return getDb().prepare('SELECT * FROM concert_eventbrite_links WHERE event_id = ?').get(id) as SalesLink | undefined;
}

export function getConcertSalesLinks(concertId: string): SalesLink[] {
  return getDb().prepare('SELECT * FROM concert_eventbrite_links WHERE concert_id = ?').all(concertId) as SalesLink[];
}

export function confirmSalesLinks(concertId: string, ids: string[]): boolean {
  const db = getDb();
  return db.transaction(() => {
    if (ids.some((id) => {
      const link = getLink(id);
      return link?.source === 'confirmed' && link.concert_id !== concertId;
    })) return false;
    const confirm = db.prepare(`
      INSERT INTO concert_eventbrite_links (event_id, concert_id, source) VALUES (?, ?, 'confirmed')
      ON CONFLICT(event_id) DO UPDATE SET concert_id = excluded.concert_id, source = 'confirmed'
    `);
    for (const id of ids) confirm.run(id, concertId);
    return true;
  })();
}

export async function readArchivedEvent(id: string): Promise<ActiveEvent | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(eventDir(id), 'event.json'), 'utf8')) as OrgEventRaw;
    if (raw?.id !== id) throw new Error('Snapshot event ID does not match its directory');
    return eventMetadata(raw);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(`Could not read archived Eventbrite event ${id}:`, err);
    return undefined;
  }
}

async function archivedEvents(): Promise<ActiveEvent[]> {
  let ids: string[];
  try {
    const files = await readdir(join(EVENTBRITE_DATA_DIR, 'events'), { withFileTypes: true });
    ids = files.filter((file) => file.isDirectory() && /^\d+$/.test(file.name)).map((file) => file.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return (await Promise.all(ids.map(readArchivedEvent))).filter((event) => event !== undefined);
}

export function autoSalesLinks(concerts: Concert[], events: ActiveEvent[]) {
  const byId = new Map<string, Array<{ concertId: string; score: number; clear: boolean }>>();
  for (const concert of concerts) {
    const ranks = rankSalesDates(concert, events);
    const bySlot = new Map<string, number[]>();
    for (const { slot, score } of ranks) {
      const scores = bySlot.get(slot) ?? [];
      scores.push(score);
      bySlot.set(slot, scores);
    }
    for (const { event, score, slot } of ranks) {
      const [best, next] = bySlot.get(slot) ?? [];
      const clear = score === best && (next === undefined || best - next > SALES_AMBIGUITY_MARGIN);
      const entries = byId.get(event.id) ?? [];
      entries.push({ concertId: concert.id, score, clear });
      byId.set(event.id, entries);
    }
  }
  return [...byId].flatMap(([id, entries]) => {
    const [best, next] = entries.sort((a, b) => b.score - a.score);
    return best.clear && best.score >= SALES_AUTO_MIN && (!next || best.score - next.score > SALES_AMBIGUITY_MARGIN)
      ? [{ id, concertId: best.concertId }] : [];
  });
}

export function resolveSalesConcert(channelId: string, channelName: string, concerts: Concert[]): Concert | undefined {
  const tracker = getEventByChannelId(channelId);
  const ranked = concerts.map((concert) => {
    const name = Math.max(salesTitleScore(concert.title, channelName), salesTitleScore(concert.id, channelName),
      salesTitleScore(concert.title, tracker?.name ?? ''));
    const date = tracker?.date;
    const inRange = date && date !== TRACKER_SWIMLANE_DATE
      && parseShows(concert).some((show) => show.date >= date && show.date <= (tracker?.end_date ?? date));
    return { concert, score: (inRange ? 100 : 0) + name };
  }).sort((a, b) => b.score - a.score);
  const [best, next] = ranked;
  return best && best.score >= 48 && (!next || best.score - next.score > SALES_AMBIGUITY_MARGIN) ? best.concert : undefined;
}

async function discoverSalesEvents() {
  const [{ concerts }, archived] = await Promise.all([loadConcertContent(), archivedEvents()]);
  let org: ActiveEvent[] = [];
  let complete = true;
  if (process.env.EVENTBRITE_PRIVATE_TOKEN) {
    try {
      org = await listOrganizationEvents();
    } catch (err) {
      if (!archived.length) throw err;
      log.warn('Could not refresh Eventbrite organization events; using archived candidates only:', err);
      complete = false;
    }
  }
  const events = [...new Map([...archived, ...org].map((event) => [event.id, event])).values()];
  if (complete && concerts.length) {
    const db = getDb();
    const insert = db.prepare('INSERT OR IGNORE INTO concert_eventbrite_links (event_id, concert_id, source) VALUES (?, ?, \'auto\')');
    db.transaction(() => {
      for (const { id, concertId } of autoSalesLinks(concerts, events)) insert.run(id, concertId);
    })();
  }
  return { concerts, events };
}

let discovery: ReturnType<typeof discoverSalesEvents> | undefined;
export function refreshSalesLinks() {
  discovery ??= discoverSalesEvents().finally(() => { discovery = undefined; });
  return discovery;
}
