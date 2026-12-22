import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { Client } from '../src/adapters/index.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moomie-sales-card-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.EVENTBRITE_PRIVATE_TOKEN = 'test-token';

await import('../src/features/admin/audit-store.js');
const { ChannelType, MessageFlags } = await import('../src/adapters/index.js');
const { DISCORD_GUILD_ID } = await import('../src/config.js');
const { getDb } = await import('../src/db.js');
const { setSalesCard } = await import('../src/features/eventbrite/daily-sales-cards.js');
const { autoSalesLinks, getConcertSalesLinks, resolveSalesConcert } = await import('../src/features/eventbrite/sales-links.js');

after(() => {
  getDb().close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('confirming draft dates updates the same quiet pin and persists links through opt-out', async (t) => {
  const db = getDb();
  db.prepare('INSERT INTO events (name, channel_id) VALUES (?, ?)').run('Tracked concert', 'concert-channel');
  const drafts = ['111', '112'].map((id) => ({ id, name: { text: 'Spring Concert' }, status: 'draft' }));
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const pathname = new URL(input).pathname;
    paths.push(pathname);
    const event = drafts.find(({ id }) => pathname === `/v3/events/${id}/`);
    return event ? Response.json(event) : new Response('Unexpected Eventbrite request', { status: 400 });
  });

  type Payload = { flags?: number; embeds: { description: string }[]; allowedMentions: { parse: string[] } };
  const posts: Payload[] = [];
  const edits: Payload[] = [];
  const message = {
    id: 'sales-pin', author: { id: 'bot' }, pinned: false,
    async pin() { this.pinned = true; },
    async edit(payload: Payload) { edits.push(payload); return this; },
  };
  const channel = {
    type: ChannelType.GuildText, guildId: DISCORD_GUILD_ID,
    messages: { fetch: async () => message },
    async send(payload: Payload) { posts.push(payload); return message; },
  };
  const client = { user: { id: 'bot' }, channels: { fetch: async () => channel } } as unknown as Client;
  const row = db.prepare('SELECT event_ids, enabled, message_id FROM concert_sales_channel_cards WHERE channel_id = ?');

  assert.equal(row.get('concert-channel'), undefined);
  db.prepare(`INSERT INTO concert_eventbrite_links VALUES ('111', 'spring', 'auto')`).run();
  assert.match(await setSalesCard(client, 'concert-channel', { concertId: 'spring', ids: ['111'] }), /on and the card is pinned/);
  assert.match(await setSalesCard(client, 'concert-channel', { concertId: 'spring', ids: ['111', '112'] }), /on and the card is pinned/);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].flags, MessageFlags.SuppressNotifications);
  assert.deepEqual(posts[0].allowedMentions, { parse: [] });
  assert.match(posts[0].embeds[0].description, /Not on sale yet/);
  assert.equal(edits.length, 1);
  assert.equal(message.pinned, true);
  assert.deepEqual(row.get('concert-channel'), { event_ids: '["111","112"]', enabled: 1, message_id: 'sales-pin' });
  assert.match(await setSalesCard(client, 'concert-channel'), /updates are off/);
  assert.deepEqual(row.get('concert-channel'), { event_ids: '["111","112"]', enabled: 0, message_id: 'sales-pin' });
  assert.deepEqual(getConcertSalesLinks('spring').map(({ event_id, source }) => [event_id, source]),
    [['111', 'confirmed'], ['112', 'confirmed']]);
  assert.deepEqual([...new Set(paths)].sort(), ['/v3/events/111/', '/v3/events/112/']);
});

test('an archived tracker channel resolves a historical concert, but conflicting candidates are not auto-linked', () => {
  getDb().prepare('INSERT INTO events (name, date, channel_id, archived) VALUES (?, ?, ?, 1)')
    .run('Origins', '2026-11-01', 'past-channel');
  const concert = { id: 'nov-2026', title: 'Origins of Modern Music', date: '2026-11-01T16:00:00-08:00' };
  assert.equal(resolveSalesConcert('past-channel', 'archived-origins', [concert]), concert);
  const first = { id: '1', name: concert.title, start_utc: '2026-11-02T00:00:00Z', end_utc: '2026-11-02T02:00:00Z',
    start_local: null, timezone: null, series_id: null, status: 'ended', url: '' };
  assert.deepEqual(autoSalesLinks([concert], [first]), [{ id: '1', concertId: concert.id }]);
  assert.deepEqual(autoSalesLinks([concert], [first, { ...first, id: '2' }]), []);
});
