import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import {
  ChannelType, DiscordAPIError, MessageFlags, RESTJSONErrorCodes, type Client, type Message, type MessageMentionOptions,
} from '../../adapters/index.js';
import { DISCORD_GUILD_ID, EVENTBRITE_DATA_DIR, TRACKER_SWIMLANE_DATE } from '../../config.js';
import { getDb, registerMigration } from '../../db.js';
import { createLogger } from '../../logger.js';
import { localDate } from '../org-knowledge/concerts.js';
import { runPython } from '../sandbox/python-runner.js';
import { getAllEvents } from '../tracker/store.js';
import { getEventMetadata, getLiveSalesForEvent, listOrganizationEvents, type ActiveEvent } from './live.js';
import { eventbriteKernelPrelude } from './python-kernels.js';
import { formatSalesCard, isFinalSalesCard, salesCardDateIds, salesCardRunDay } from './sales-card.js';
import { snapshotEvent } from './snapshot.js';

const log = createLogger('DailySalesCards');
const allowedMentions: MessageMentionOptions = { parse: [] };
const chart = 'sales-pace.png';

registerMigration((db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS concert_sales_channel_cards (
      channel_id TEXT PRIMARY KEY,
      event_ids TEXT NOT NULL,
      message_id TEXT,
      updated_on TEXT,
      finalized INTEGER NOT NULL,
      pin_warned INTEGER NOT NULL,
      enabled INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS concert_sales_schedule (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      completed_on TEXT NOT NULL
    );
  `);
});

interface Card {
  channel_id: string;
  event_ids: string;
  message_id: string | null;
  updated_on: string | null;
  finalized: number;
  pin_warned: number;
  enabled: number;
}

function save(card: Card): void {
  getDb().prepare(`
    INSERT INTO concert_sales_channel_cards
      (channel_id, event_ids, message_id, updated_on, finalized, pin_warned, enabled)
    VALUES (@channel_id, @event_ids, @message_id, @updated_on, @finalized, @pin_warned, @enabled)
    ON CONFLICT(channel_id) DO UPDATE SET
      event_ids = excluded.event_ids, message_id = excluded.message_id, updated_on = excluded.updated_on,
      finalized = excluded.finalized, pin_warned = excluded.pin_warned, enabled = excluded.enabled
  `).run(card);
}

function getCard(channelId: string): Card | undefined {
  return getDb().prepare('SELECT * FROM concert_sales_channel_cards WHERE channel_id = ?').get(channelId) as Card | undefined;
}

const pendingCardChanges = new Map<string, Promise<unknown>>();
function changeCard<T>(channelId: string, fn: () => Promise<T>): Promise<T> {
  const result = (pendingCardChanges.get(channelId) ?? Promise.resolve()).then(fn, fn);
  pendingCardChanges.set(channelId, result);
  const remove = () => {
    if (pendingCardChanges.get(channelId) === result) pendingCardChanges.delete(channelId);
  };
  void result.then(remove, remove);
  return result;
}

const count = z.number().int().nonnegative();
const eventIdsSchema = z.array(z.string().regex(/^\d+$/)).nonempty();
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
  client: Client, card: Card, now: Date, day: string, canPost: boolean,
): Promise<'updated' | 'unpinned' | 'missing'> {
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

  const ids = eventIdsSchema.parse(JSON.parse(card.event_ids));
  const events = await Promise.all(ids.map(getEventMetadata));
  const { final, ...content } = await buildCardContent(events, now);
  const payload = { ...content, allowedMentions };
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
    const nonce = createHash('sha256').update(`${card.channel_id}:${card.message_id ?? ''}`).digest('hex').slice(0, 25);
    message = await channel.send({
      ...payload, flags: MessageFlags.SuppressNotifications, nonce, enforceNonce: true,
    });
    card.message_id = message.id;
  }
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

async function buildCardContent(events: ActiveEvent[], now: Date) {
  events.sort((a, b) => a.start_utc.localeCompare(b.start_utc));
  const title = [...new Set(events.map((event) => event.name))].join(' / ');
  const ends = events.map((event) => event.end_utc);
  const lastEnd = Math.max(...ends.map(Date.parse));
  const final = !events.some((event) => event.status === 'draft') && Number.isFinite(lastEnd)
    && isFinalSalesCard(localDate(new Date(lastEnd)), ends, now);
  const unavailableDates = events.flatMap(({ status, start_utc: start }) =>
    status === 'draft' || status === 'canceled' ? [{ status, start } as const] : []);
  const sales = [];
  for (const event of events) {
    if (event.status === 'canceled' || event.status === 'draft') continue;
    const live = await getLiveSalesForEvent(event.id);
    await snapshotEvent(event.id);
    sales.push(live);
  }
  if (!sales.length) {
    const embed = formatSalesCard({
      title, final, asOf: now.toISOString(), lastDay: 0, lastWeek: 0, priorWeek: 0, dates: [], unavailableDates,
    });
    return { final, embeds: [embed], files: [] };
  }
  const ids = sales.map(({ event }) => event.id);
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
    title, final, asOf: metrics.as_of, unavailableDates,
    lastDay: metrics.last_day, lastWeek: metrics.last_week, priorWeek: metrics.prior_week,
    dates: sales.map(({ event, sales }) => ({
      start: event.start_utc,
      gross: sales.gross ?? usd.format(metrics.gross[event.id]),
      tiers: sales.by_ticket,
      projections: metrics.projections.filter((p) => p.event_ids[0] === event.id),
    })),
  });
  return {
    final,
    embeds: [{ ...embed, image: { url: `attachment://${chart}` } }],
    files: [{ name: chart, attachment: image.data }],
  };
}

async function getConcertChannel(client: Client, channelId: string) {
  const channel = await client.channels.fetch(channelId);
  return channel?.type === ChannelType.GuildText && channel.guildId === DISCORD_GUILD_ID ? channel : undefined;
}

export function setSalesCard(client: Client, channelId: string, eventId?: string): Promise<string> {
  return changeCard(channelId, async () => {
    if (!await getConcertChannel(client, channelId)) return 'Run this command in an orchestra concert text channel.';
    if (!eventId) {
      const result = getDb().prepare('UPDATE concert_sales_channel_cards SET enabled = 0 WHERE channel_id = ? AND enabled = 1')
        .run(channelId);
      return result.changes
        ? 'Daily ticket sales updates are off. The existing card has been left in place.'
        : 'No ticket sales card is enabled in this channel.';
    }
    if (!getAllEvents().some((event) => event.channel_id === channelId && event.date !== TRACKER_SWIMLANE_DATE)) {
      return 'No tracked concert event was found for this channel.';
    }
    if (!process.env.EVENTBRITE_PRIVATE_TOKEN) return 'Eventbrite is not configured for this bot.';
    const events = await listOrganizationEvents();
    const ids = salesCardDateIds(eventId, events);
    if (!ids.length) return 'No live, draft, or started event or series with that ID was found in the configured Eventbrite organization.';
    const existing = getCard(channelId);
    const savedIds = existing ? eventIdsSchema.parse(JSON.parse(existing.event_ids)) : [];
    const card: Card = {
      channel_id: channelId, event_ids: JSON.stringify([...new Set([...savedIds, ...ids])]),
      message_id: existing?.message_id ?? null, updated_on: null, finalized: 0, pin_warned: existing?.pin_warned ?? 0, enabled: 1,
    };
    const now = new Date();
    const result = await updateCard(client, card, now, localDate(now), true);
    if (result === 'missing') throw new Error(`Could not find or post the sales card in channel ${channelId}`);
    return result === 'unpinned'
      ? 'Daily ticket sales updates are on, but I need the Pin Messages permission to pin the card.'
      : 'Daily ticket sales updates are on and the card is pinned.';
  });
}

async function updateCards(client: Client, now: Date, day: string): Promise<void> {
  const cards = getDb().prepare('SELECT channel_id FROM concert_sales_channel_cards WHERE enabled = 1 AND finalized = 0 AND (updated_on IS NULL OR updated_on != ?)').all(day) as
    { channel_id: string }[];
  let failed = false;
  for (const { channel_id: id } of cards) {
    try {
      await changeCard(id, async () => {
        const card = getCard(id);
        if (!card?.enabled || card.finalized || card.updated_on === day) return;
        const result = card.message_id ? await updateCard(client, card, now, day, false) : 'missing';
        if (result === 'missing') {
          log.info(`Sales card in channel ${id} is missing; disabling updates until /sales-card is run again`);
          card.enabled = 0;
          card.message_id = null;
          save(card);
        }
      });
    } catch (err) {
      failed = true;
      log.error(`Sales card update failed in channel ${id}:`, err);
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
