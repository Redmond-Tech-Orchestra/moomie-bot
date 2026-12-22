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
const { DISCORD_GUILD_ID, EVENTBRITE_ORG_ID } = await import('../src/config.js');
const { getDb } = await import('../src/db.js');
const { setSalesCard } = await import('../src/features/eventbrite/daily-sales-cards.js');

after(() => {
  getDb().close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('linking draft dates updates the same quiet pin and persists explicit IDs through opt-out', async (t) => {
  const db = getDb();
  db.prepare('INSERT INTO events (name, channel_id) VALUES (?, ?)').run('Tracked concert', 'concert-channel');
  const drafts = ['111', '112'].map((id) => ({ id, name: { text: 'Spring Concert' }, status: 'draft' }));
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const pathname = new URL(input).pathname;
    paths.push(pathname);
    if (pathname === `/v3/organizations/${EVENTBRITE_ORG_ID}/events/`) {
      return Response.json({ events: drafts, pagination: { has_more_items: false } });
    }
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

  assert.match(await setSalesCard(client, 'concert-channel', '999'), /No live, draft, or started event/);
  assert.equal(row.get('concert-channel'), undefined);
  assert.match(await setSalesCard(client, 'concert-channel', '111'), /on and the card is pinned/);
  assert.match(await setSalesCard(client, 'concert-channel', '112'), /on and the card is pinned/);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].flags, MessageFlags.SuppressNotifications);
  assert.deepEqual(posts[0].allowedMentions, { parse: [] });
  assert.match(posts[0].embeds[0].description, /Not on sale yet/);
  assert.equal(edits.length, 1);
  assert.equal(message.pinned, true);
  assert.deepEqual(row.get('concert-channel'), { event_ids: '["111","112"]', enabled: 1, message_id: 'sales-pin' });
  assert.match(await setSalesCard(client, 'concert-channel'), /updates are off/);
  assert.deepEqual(row.get('concert-channel'), { event_ids: '["111","112"]', enabled: 0, message_id: 'sales-pin' });
  assert.deepEqual([...new Set(paths)].sort(), [
    '/v3/events/111/', '/v3/events/112/', `/v3/organizations/${EVENTBRITE_ORG_ID}/events/`,
  ]);
});
