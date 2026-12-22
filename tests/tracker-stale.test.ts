import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { findImportEventConflict, normalizeImportedOwners } from '../src/features/tracker/ingest-validation.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moomie-tracker-test-'));
process.env.DB_PATH = path.join(tmp, 'tracker.db');
const store = await import('../src/features/tracker/store.js');
const { getDb } = await import('../src/db.js');
const { referencedTrackerItemIds, resolveMergedTrackerItems } = await import('../src/features/tracker/item-references.js');
// logger.ts and audit-store.ts import each other; under tsx, entering via logger first fails.
await import('../src/features/admin/audit-store.js');
const { dismissExpiredDayOfItems } = await import('../src/features/tracker/day-of-cleanup.js');
const now = new Date('2026-12-21T17:00:00Z');

after(() => {
  getDb().close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('new imports are not stale, old untouched imports are, and a mention refreshes them', () => {
  const recent = store.createItem({ event_id: null, description: 'Recent', source: 'chat:meeting:bulk' });
  const old = store.createItem({ event_id: null, description: 'Old', source: 'chat:meeting:bulk' });
  getDb().prepare("UPDATE items SET created_at = datetime('now', '-15 days') WHERE id = ?").run(old);
  assert.ok(store.getStaleItems().some((item) => item.id === old));
  assert.ok(!store.getStaleItems().some((item) => item.id === recent));
  store.updateItemLastMentioned(old);
  assert.ok(store.getItemById(old)?.last_mentioned);
  assert.ok(!store.getStaleItems().some((item) => item.id === old));
});

test('day-of items are dismissed silently only after the final Seattle event day', () => {
  const event = store.createEvent({ name: 'Seattle concert', date: '2026-12-19', end_date: '2026-12-20' });
  const lane = store.createEvent({ name: 'Logistics', date: '9999-12-31' });
  const add = (description: string, eventId = event, target_date?: string) =>
    store.createItem({ event_id: eventId, description, target_date, source: 'chat:meeting:bulk' });
  const photo = add('Take a group photo');
  const parking = add('Print parking passes');
  const kept = [
    add('Take a group photo and share it afterward'),
    add('Reimburse parking passes'),
    add('Take a group photo', event, '2026-12-24'),
    add('Pay the remaining invoice'),
    add('Take a group photo', lane),
  ];
  const ours = (ids: number[]) => ids.filter((id) => [photo, parking, ...kept].includes(id)).sort();

  assert.deepEqual(ours(dismissExpiredDayOfItems(new Date('2026-12-21T07:59:59Z'))), []);
  assert.deepEqual(ours(dismissExpiredDayOfItems(new Date('2026-12-21T08:00:00Z'))), [photo, parking].sort());
  assert.equal(store.getItemById(photo)?.status, 'dismissed');
  for (const id of kept) assert.equal(store.getItemById(id)?.status, 'open');
});

test('items on ended or archived events surface as stale without changing status', () => {
  const ended = store.createEvent({ name: 'Ended concert', date: '2026-11-01' });
  const archived = store.createEvent({ name: 'Archived concert', date: '2027-03-01' });
  store.archiveEvent(archived);
  const upcoming = store.createEvent({ name: 'Upcoming concert', date: '2027-02-01' });
  const lane = store.createEvent({ name: 'Marketing', date: '9999-12-31' });
  const item = (eventId: number) => store.createItem({ event_id: eventId, description: 'Send thank-you notes', source: 'chat:meeting:bulk' });
  const endedItem = item(ended);
  const archivedItem = item(archived);
  const upcomingItem = item(upcoming);
  const laneItem = item(lane);

  const staleIds = new Set(store.getStaleItems(14, now).map((row) => row.id));
  assert.ok(staleIds.has(endedItem));
  assert.ok(staleIds.has(archivedItem));
  assert.ok(!staleIds.has(upcomingItem));
  assert.ok(!staleIds.has(laneItem));
  assert.equal(store.getItemById(endedItem)?.status, 'open');

  const endedEvents = store.getEndedEventsWithOpenItems(now).map((event) => event.id);
  assert.ok(endedEvents.includes(ended) && endedEvents.includes(archived));
  assert.ok(!endedEvents.includes(upcoming) && !endedEvents.includes(lane));
});

test('bulk owner normalization splits people but drops speaker labels and ambiguous IDs', () => {
  const result = normalizeImportedOwners([
    { name: 'Lotus Kam Chow, Speaker 1' },
    { name: 'Lee, Jo' },
    { name: 'Alex, Chris', id: '123' },
    { name: 'Speaker #2' },
  ]);
  assert.deepEqual(result.owners.map((owner) => owner.name), ['Lotus Kam Chow', 'Lee', 'Jo']);
  assert.equal(result.warnings.length, 3);
});

test('bulk event validation flags an explicitly named different event without guessing a destination', () => {
  const origins = store.getEventById(store.createEvent({ name: 'Origins' }))!;
  const moose = store.getEventById(store.createEvent({ name: 'Moose' }))!;
  const events = [origins, moose];
  assert.equal(findImportEventConflict('Schedule the Moose marketing posts', origins, events)?.id, moose.id);
  assert.equal(findImportEventConflict('Compare Moose and Origins ticket sales', origins, events), undefined);
  assert.equal(findImportEventConflict('Schedule the marketing posts', origins, events), undefined);
});

test('only explicit tracker references on merged default-branch PRs close items', () => {
  const id = store.createItem({ event_id: null, description: 'Fix calendar', source: 'test' });
  const ignored = store.createItem({ event_id: null, description: 'Unrelated', source: 'test' });
  const payload = {
    action: 'closed',
    repository: { owner: { login: 'Org' }, default_branch: 'main' },
    pull_request: {
      merged: true, base: { ref: 'main' },
      title: `Fix calendar (tracker item #${id})`,
      body: `Fixes #${ignored}. Tracker item \`#${id}\`.\n<!-- tracker item #${ignored} -->`,
    },
  };
  assert.deepEqual(referencedTrackerItemIds(`${payload.pull_request.title}\n${payload.pull_request.body}`), [id]);
  assert.deepEqual(resolveMergedTrackerItems({ ...payload, pull_request: { ...payload.pull_request, merged: false } }, 'org'), []);
  assert.deepEqual(resolveMergedTrackerItems({ ...payload, pull_request: { ...payload.pull_request, base: { ref: 'feature' } } }, 'org'), []);
  assert.deepEqual(resolveMergedTrackerItems(payload, 'another-org'), []);
  assert.deepEqual(resolveMergedTrackerItems(payload, 'org'), [id]);
  assert.deepEqual(resolveMergedTrackerItems(payload, 'org'), []);
  assert.equal(store.getItemById(id)?.status, 'done');
  assert.equal(store.getItemById(ignored)?.status, 'open');
});
