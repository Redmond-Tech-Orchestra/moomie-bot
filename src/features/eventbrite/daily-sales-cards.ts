import { resolve } from 'node:path';
import { z } from 'zod';
import {
  ChannelType, DiscordAPIError, MessageFlags, RESTJSONErrorCodes, type Client, type Message, type MessageMentionOptions,
} from '../../adapters/index.js';
import { DISCORD_GUILD_ID, EVENTBRITE_DATA_DIR } from '../../config.js';
import { getDb, registerMigration } from '../../db.js';
import { createLogger } from '../../logger.js';
import { localDate, matchTrackerEvent, parseShows } from '../org-knowledge/concerts.js';
import { loadConcertContent } from '../org-knowledge/website-content.js';
import { runPython } from '../sandbox/python-runner.js';
import { getAllEvents } from '../tracker/store.js';
import { getLiveSalesForEvent, listActiveEvents } from './live.js';
import { eventbriteKernelPrelude } from './python-kernels.js';
import { formatSalesCard, isFinalSalesCard, matchSalesConcert, salesCardRunDay } from './sales-card.js';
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
}

function save(card: Card): void {
  getDb().prepare(`
    INSERT INTO concert_sales_cards
      (concert_id, title, last_show, event_ids, channel_id, message_id, updated_on, finalized, pin_warned)
    VALUES (@concert_id, @title, @last_show, @event_ids, @channel_id, @message_id, @updated_on, @finalized, @pin_warned)
    ON CONFLICT(concert_id) DO UPDATE SET
      title = excluded.title, last_show = excluded.last_show, event_ids = excluded.event_ids,
      channel_id = excluded.channel_id, message_id = excluded.message_id, updated_on = excluded.updated_on,
      finalized = excluded.finalized, pin_warned = excluded.pin_warned
  `).run(card);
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

async function updateCard(client: Client, card: Card, eventIds: string[], now: Date, day: string): Promise<void> {
  const channel = await client.channels.fetch(card.channel_id);
  if (channel?.type !== ChannelType.GuildText || channel.guildId !== DISCORD_GUILD_ID) {
    throw new Error(`Not an orchestra performance text channel: ${card.channel_id}`);
  }

  const sales = [];
  for (const id of eventIds) {
    const live = await getLiveSalesForEvent(id);
    if (live.event.status === 'canceled' || live.event.status === 'draft') continue;
    await snapshotEvent(id);
    sales.push(live);
  }
  if (!sales.length) {
    log.warn(`No eligible Eventbrite dates remain for ${card.concert_id}`);
    return;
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
  let message: Message | undefined;
  if (card.message_id) {
    try {
      message = await channel.messages.fetch({ message: card.message_id, force: true });
      if (message.author.id !== client.user?.id) throw new Error(`Sales card ${message.id} is not owned by this bot`);
      message = await message.edit({ ...payload, attachments: [] });
    } catch (err) {
      if (!(err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.UnknownMessage)) throw err;
      message = undefined;
    }
  }
  if (!message) {
    message = await channel.send({
      ...payload, flags: MessageFlags.SuppressNotifications, nonce: ids[0], enforceNonce: true,
    });
    card.message_id = message.id;
  }
  card.event_ids = JSON.stringify(ids);
  save(card);
  if (!message.pinned) {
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
}

async function updateCards(client: Client, now: Date, day: string): Promise<void> {
  const [active, { concerts }] = await Promise.all([listActiveEvents(), loadConcertContent()]);
  if (!concerts.length) throw new Error('No website concerts available for sales card matching');
  const trackers = getAllEvents();
  const cards = new Map((getDb().prepare('SELECT * FROM concert_sales_cards').all() as Card[])
    .map((card) => [card.concert_id, card]));
  const activeByConcert = new Map<string, Set<string>>();
  for (const event of active) {
    if (Date.parse(event.end_utc) <= now.getTime()) continue;
    const concert = matchSalesConcert(event, concerts);
    if (!concert) continue;
    const ids = activeByConcert.get(concert.id) ?? new Set<string>();
    ids.add(event.id);
    activeByConcert.set(concert.id, ids);
  }
  for (const concert of concerts) {
    const existing = cards.get(concert.id);
    if (existing?.finalized || (!existing && !activeByConcert.has(concert.id))) continue;
    const dates = parseShows(concert).map((show) => show.date);
    const lastShow = dates.at(-1);
    if (!lastShow) continue;
    if (existing) {
      existing.title = concert.title;
      existing.last_show = lastShow;
      continue;
    }
    const tracker = matchTrackerEvent(trackers, dates);
    if (!tracker?.channel_id) {
      log.warn(`No matching performance channel for ${concert.id}; no sales card posted`);
      continue;
    }
    cards.set(concert.id, {
      concert_id: concert.id, title: concert.title, last_show: lastShow,
      channel_id: tracker.channel_id, event_ids: '[]', message_id: null,
      updated_on: null, finalized: 0, pin_warned: 0,
    });
  }
  let failed = false;
  for (const card of cards.values()) {
    if (card.finalized || card.updated_on === day) continue;
    try {
      const savedIds = z.array(z.string()).parse(JSON.parse(card.event_ids));
      const ids = [...new Set([...savedIds, ...(activeByConcert.get(card.concert_id) ?? [])])];
      await updateCard(client, card, ids, now, day);
    } catch (err) {
      failed = true;
      log.error(`Sales card update failed for ${card.concert_id}:`, err);
    }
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
