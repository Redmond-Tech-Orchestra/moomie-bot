import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import {
  ChannelType, DiscordAPIError, MessageFlags, RESTJSONErrorCodes, type Client, type Message, type MessageMentionOptions,
} from '../../adapters/index.js';
import { DISCORD_GUILD_ID, EVENTBRITE_DATA_DIR, EVENTBRITE_ORG_ID, TRACKER_SWIMLANE_DATE } from '../../config.js';
import { getDb, registerMigration } from '../../db.js';
import { createLogger } from '../../logger.js';
import { localDate, matchTrackerEvent, parseShows } from '../org-knowledge/concerts.js';
import { loadConcertContent } from '../org-knowledge/website-content.js';
import { runPython } from '../sandbox/python-runner.js';
import { getAllEvents } from '../tracker/store.js';
import { getLiveSalesForEvent, listActiveEvents } from './live.js';
import { eventbriteKernelPrelude } from './python-kernels.js';
import { formatSalesCard, isFinalSalesCard, liveSalesByConcert, salesCardRunDay } from './sales-card.js';
import { snapshotEvent } from './snapshot.js';

const log = createLogger('DailySalesCards');
const allowedMentions: MessageMentionOptions = { parse: [] };
const chart = 'sales-pace.png';

registerMigration((db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS concert_sales_cards (
      concert_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      last_show TEXT NOT NULL,
      event_ids TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      message_id TEXT,
      updated_on TEXT,
      finalized INTEGER NOT NULL,
      pin_warned INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS concert_sales_schedule (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      completed_on TEXT NOT NULL
    );
  `);
  const columns = db.prepare('PRAGMA table_info(concert_sales_cards)').all() as { name: string }[];
  if (!columns.some(({ name }) => name === 'enabled')) {
    db.exec('ALTER TABLE concert_sales_cards ADD COLUMN enabled INTEGER NOT NULL DEFAULT 0');
  }
});

interface Card {
  concert_id: string;
  title: string;
  last_show: string;
  event_ids: string;
  channel_id: string;
  message_id: string | null;
  updated_on: string | null;
  finalized: number;
  pin_warned: number;
  enabled: number;
}

function save(card: Card): void {
  getDb().prepare(`
    INSERT INTO concert_sales_cards
      (concert_id, title, last_show, event_ids, channel_id, message_id, updated_on, finalized, pin_warned, enabled)
    VALUES (@concert_id, @title, @last_show, @event_ids, @channel_id, @message_id, @updated_on, @finalized, @pin_warned, @enabled)
    ON CONFLICT(concert_id) DO UPDATE SET
      title = excluded.title, last_show = excluded.last_show, event_ids = excluded.event_ids,
      channel_id = excluded.channel_id, message_id = excluded.message_id, updated_on = excluded.updated_on,
      finalized = excluded.finalized, pin_warned = excluded.pin_warned, enabled = excluded.enabled
  `).run(card);
}

function getCard(concertId: string): Card | undefined {
  return getDb().prepare('SELECT * FROM concert_sales_cards WHERE concert_id = ?').get(concertId) as Card | undefined;
}

// Serialize changes so an in-flight edit or enable cannot undo a later opt-out.
let pendingCardChange = Promise.resolve();
function changeCard<T>(fn: () => Promise<T>): Promise<T> {
  const result = pendingCardChange.then(fn);
  pendingCardChange = result.then(() => undefined, () => undefined);
  return result;
}

const count = z.number().int().nonnegative();
const metricsSchema = z.object({
  last_day: count,
  last_week: count,
  prior_week: count,
  as_of: z.iso.datetime({ offset: true }),
  gross: z.record(z.string(), z.number()),
  projections: z.array(z.object({
    event_ids: z.tuple([z.string()]), bucket: z.enum(['free', 'paid']), mid: count, low: count, high: count,
  })),
});

async function updateCard(
  client: Client, card: Card, eventIds: string[], now: Date, day: string, canPost: boolean,
): Promise<'updated' | 'unpinned' | 'missing' | 'no-sales'> {
  const channel = await getConcertChannel(client, card.channel_id);
  if (!channel) throw new Error(`Not an orchestra performance text channel: ${card.channel_id}`);

  let message: Message | undefined;
  if (card.message_id) {
    try {
      message = await channel.messages.fetch({ message: card.message_id, force: true });
      if (message.author.id !== client.user?.id) throw new Error(`Sales card ${message.id} is not owned by this bot`);
    } catch (err) {
      if (!(err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.UnknownMessage)) throw err;
    }
  }
  if (!message && !canPost) return 'missing';

  const sales = [];
  for (const id of eventIds) {
    const live = await getLiveSalesForEvent(id);
    if (live.event.status === 'canceled' || live.event.status === 'draft') continue;
    await snapshotEvent(id);
    sales.push(live);
  }
  if (!sales.length) {
    log.warn(`No eligible Eventbrite dates remain for ${card.concert_id}`);
    return 'no-sales';
  }
  sales.sort((a, b) => a.event.start_utc.localeCompare(b.event.start_utc));
  const ids = sales.map(({ event }) => event.id);
  const final = isFinalSalesCard(card.last_show, sales.map(({ event }) => event.end_utc), now);
  const result = await runPython({
    code: [
      'import json, os',
      'from eventbrite_kernels import sales_card',
      'print(json.dumps(sales_card(**json.loads(os.environ["EVENTBRITE_SALES_CARD"])), allow_nan=False))',
    ].join('\n'),
    prelude: eventbriteKernelPrelude(),
    env: {
      EVENTBRITE_DATA_DIR: resolve(EVENTBRITE_DATA_DIR),
      EVENTBRITE_SALES_CARD: JSON.stringify({ ids, label: card.title, final }),
    },
    collectFiles: { extensions: ['.png'], maxFiles: 1 },
  });
  const image = result.files?.find((file) => file.name === chart);
  if (result.exit_code !== 0 || result.stdout_truncated || !image) {
    throw new Error(`Sales chart failed (exit=${result.exit_code}, timed out=${result.timed_out}): ${result.stderr.slice(-1000)}`);
  }
  const metrics = metricsSchema.parse(JSON.parse(result.stdout));
  const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  const embed = formatSalesCard({
    title: card.title, final, asOf: metrics.as_of,
    lastDay: metrics.last_day, lastWeek: metrics.last_week, priorWeek: metrics.prior_week,
    dates: sales.map(({ event, sales }) => ({
      start: event.start_utc,
      gross: sales.gross ?? usd.format(metrics.gross[event.id]),
      tiers: sales.by_ticket,
      projections: metrics.projections.filter((p) => p.event_ids[0] === event.id),
    })),
  });
  const payload = {
    embeds: [{ ...embed, image: { url: `attachment://${chart}` } }],
    files: [{ name: chart, attachment: image.data }],
    allowedMentions,
  };
  if (message) {
    try {
      message = await message.edit({ ...payload, attachments: [] });
    } catch (err) {
      if (!(err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.UnknownMessage)) throw err;
      message = undefined;
    }
  }
  if (!message) {
    if (!canPost) return 'missing';
    const nonce = createHash('sha256').update(`${card.channel_id}:${card.concert_id}:${card.message_id ?? ''}`).digest('hex').slice(0, 25);
    message = await channel.send({
      ...payload, flags: MessageFlags.SuppressNotifications, nonce, enforceNonce: true,
    });
    card.message_id = message.id;
  }
  card.event_ids = JSON.stringify(ids);
  save(card);
  if (message.pinned) {
    card.pin_warned = 0;
  } else {
    try {
      await message.pin();
      card.pin_warned = 0;
    } catch (err) {
      if (!(err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.MissingPermissions)) throw err;
      if (!card.pin_warned) log.warn(`Missing Pin Messages permission for ticket sales card in channel ${channel.id}`);
      card.pin_warned = 1;
    }
  }
  card.updated_on = day;
  card.finalized = Number(final);
  save(card);
  return card.pin_warned ? 'unpinned' : 'updated';
}

async function getConcertChannel(client: Client, channelId: string) {
  const channel = await client.channels.fetch(channelId);
  return channel?.type === ChannelType.GuildText && channel.guildId === DISCORD_GUILD_ID ? channel : undefined;
}

export function setSalesCard(client: Client, channelId: string, enabled: boolean): Promise<string> {
  return changeCard(async () => {
    if (!await getConcertChannel(client, channelId)) return 'Run this command in an orchestra concert text channel.';
    if (!enabled) {
      const result = getDb().prepare('UPDATE concert_sales_cards SET enabled = 0 WHERE channel_id = ? AND enabled = 1')
        .run(channelId);
      return result.changes
        ? 'Daily ticket sales updates are off. The existing card has been left in place.'
        : 'No ticket sales card is enabled in this channel.';
    }
    const trackers = getAllEvents().filter((event) => event.channel_id === channelId && event.date !== TRACKER_SWIMLANE_DATE);
    if (!trackers.length) return 'No tracked concert event was found for this channel.';
    const { concerts } = await loadConcertContent();
    if (!concerts.length) log.warn('No website concerts available for sales card matching');
    const now = new Date();
    const matches = concerts.flatMap((concert) => {
      const dates = parseShows(concert).map((show) => show.date);
      const lastShow = dates.at(-1);
      return lastShow && matchTrackerEvent(trackers, dates) ? [{ concert, lastShow }] : [];
    });
    if (!matches.length) return 'No website concert matches the tracked event dates for this channel.';
    if (!process.env.EVENTBRITE_PRIVATE_TOKEN) return 'Eventbrite is not configured for this bot.';
    const active = await listActiveEvents();
    const byConcert = liveSalesByConcert(active, concerts, now);
    const liveMatches = matches.filter(({ concert }) => byConcert.has(concert.id));
    if (!liveMatches.length) {
      log.info(`No live Eventbrite match in channel ${channelId}: organization ${EVENTBRITE_ORG_ID} returned ${active.length} live events; website candidates: ${matches.map(({ concert }) => concert.id).join(', ')}`);
      return 'No live Eventbrite event matches this concert. Publish the event in the configured Eventbrite organization before enabling a card.';
    }
    if (liveMatches.length > 1) return 'More than one live concert matches this channel. Check the tracked event dates.';
    const { concert, lastShow } = liveMatches[0];
    const existing = getCard(concert.id);
    const channelCard = getDb().prepare('SELECT concert_id FROM concert_sales_cards WHERE channel_id = ? AND enabled = 1 AND finalized = 0').get(channelId) as
      { concert_id: string } | undefined;
    if (channelCard && channelCard.concert_id !== concert.id) {
      return 'A different concert already has a sales card enabled here. Turn that card off before enabling this one.';
    }
    if (existing?.enabled && existing.channel_id !== channelId) return 'This concert already has a sales card enabled in another channel.';
    const sameChannel = existing?.channel_id === channelId ? existing : undefined;
    const card: Card = {
      concert_id: concert.id, title: concert.title, last_show: lastShow,
      channel_id: channelId, event_ids: sameChannel?.event_ids ?? '[]', message_id: sameChannel?.message_id ?? null,
      updated_on: null, finalized: 0, pin_warned: sameChannel?.pin_warned ?? 0, enabled: 1,
    };
    const result = await updateCard(client, card, mergedIds(card, byConcert.get(concert.id)), now, localDate(now), true);
    if (result === 'no-sales') return 'No eligible Eventbrite dates remain for this concert.';
    if (result === 'missing') throw new Error(`Could not find or post the sales card for ${concert.id}`);
    return result === 'unpinned'
      ? 'Daily ticket sales updates are on, but I need the Pin Messages permission to pin the card.'
      : 'Daily ticket sales updates are on and the card is pinned.';
  });
}

function mergedIds(card: Card, liveIds?: string[]): string[] {
  const savedIds = z.array(z.string()).parse(JSON.parse(card.event_ids));
  return [...new Set([...savedIds, ...(liveIds ?? [])])];
}

async function updateCards(client: Client, now: Date, day: string): Promise<void> {
  const cards = getDb().prepare('SELECT concert_id FROM concert_sales_cards WHERE enabled = 1 AND finalized = 0 AND (updated_on IS NULL OR updated_on != ?)').all(day) as
    { concert_id: string }[];
  let failed = false;
  if (cards.length) {
    const [active, { concerts }] = await Promise.all([listActiveEvents(), loadConcertContent()]);
    if (!concerts.length) throw new Error('No website concerts available for sales card matching');
    const byConcert = liveSalesByConcert(active, concerts, now);
    for (const { concert_id: id } of cards) {
      try {
        await changeCard(async () => {
          const card = getCard(id);
          if (!card?.enabled || card.finalized || card.updated_on === day) return;
          const concert = concerts.find((entry) => entry.id === id);
          const lastShow = concert && parseShows(concert).at(-1)?.date;
          if (concert && lastShow) {
            card.title = concert.title;
            card.last_show = lastShow;
          }
          const result = card.message_id
            ? await updateCard(client, card, mergedIds(card, byConcert.get(id)), now, day, false)
            : 'missing';
          if (result === 'missing') {
            log.info(`Sales card for ${id} is missing; disabling updates until /sales-card is run again`);
            card.enabled = 0;
            card.message_id = null;
            save(card);
          }
        });
      } catch (err) {
        failed = true;
        log.error(`Sales card update failed for ${id}:`, err);
      }
    }
  } else {
    log.info(`No enabled ticket sales cards are due on ${day}`);
  }
  if (!failed) {
    getDb().prepare(`
      INSERT INTO concert_sales_schedule (id, completed_on) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET completed_on = excluded.completed_on
    `).run(day);
  }
}

export function startDailySalesCards(client: Client): void {
  if (!process.env.EVENTBRITE_PRIVATE_TOKEN) return;
  let running = false;
  let dueDate: string | undefined;
  const run = async (startup = false) => {
    if (running || !client.isReady()) return;
    const now = new Date();
    const catchUp = startup || dueDate === localDate(now);
    running = true;
    try {
      const last = getDb().prepare('SELECT completed_on FROM concert_sales_schedule WHERE id = 1').get() as
        { completed_on: string } | undefined;
      const day = salesCardRunDay(now, catchUp, last?.completed_on);
      if (day) {
        dueDate = day;
        await updateCards(client, now, day);
      }
    } catch (err) {
      log.error('Daily sales cards run failed:', err);
    } finally {
      running = false;
    }
  };
  void run(true);
  setInterval(() => { void run(); }, 15 * 60_000).unref();
}
