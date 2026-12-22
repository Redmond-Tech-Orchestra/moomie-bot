import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { getFollowupAction } from '../src/features/tracker/followup-policy.js';
import { findImportEventConflict, normalizeImportedOwners } from '../src/features/tracker/ingest-validation.js';
import type { FollowupItem } from '../src/features/tracker/store.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moomie-tracker-test-'));
process.env.DB_PATH = path.join(tmp, 'tracker.db');
const store = await import('../src/features/tracker/store.js');
const { getDb } = await import('../src/db.js');
const { referencedTrackerItemIds, resolveMergedTrackerItems } = await import('../src/features/tracker/item-references.js');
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

test('post-event cleanup waits until after the final Seattle event day', () => {
  const event = store.createEvent({ name: 'Seattle concert', date: '2026-12-19', end_date: '2026-12-20' });
  const id = store.createItem({ event_id: event, description: 'Take a group photo', source: 'chat:meeting:bulk' });
  const item = { ...store.getFollowupItems().find((row) => row.id === id)!, created_at: '2026-12-19 10:00:00' };
  assert.equal(getFollowupAction(item, new Date('2026-12-21T07:59:59Z')), null);
  assert.equal(getFollowupAction(item, new Date('2026-12-21T08:00:00Z')), 'expire');
  assert.equal(getFollowupAction({ ...item, description: 'Print parking passes' }, now), 'expire');
  assert.equal(getFollowupAction({ ...item, description: 'Take a group photo and share it afterward' }, now), 'review');
  assert.equal(getFollowupAction({ ...item, description: 'Reimburse parking passes' }, now), 'review');
  assert.equal(getFollowupAction({ ...item, target_date: '2026-12-24' }, now), 'review');
  assert.equal(getFollowupAction({ ...item, event_archived: 1, event_date: null }, now), 'expire');
  assert.notEqual(getFollowupAction({ ...item, event_archived: 1, event_date: '9999-12-31' }, now), 'expire');
});

test('reviewing an archived bulk item persists delivery and spaces later nudges', () => {
  const event = store.createEvent({ name: 'Archived concert', date: '2026-12-01' });
  store.archiveEvent(event);
  const id = store.createItem({ event_id: event, description: 'Pay the remaining invoice', source: 'chat:meeting:bulk' });
  getDb().prepare('UPDATE items SET created_at = ? WHERE id = ?').run('2026-12-01 10:00:00', id);
  const lookup = (): FollowupItem => store.getFollowupItems().find((item) => item.id === id)!;
  assert.equal(getFollowupAction(lookup(), now), 'review');
  store.recordItemFollowups([id], now, true);
  assert.equal(getFollowupAction(lookup(), now), null);
  const nextWeek = new Date('2026-12-28T17:00:00Z');
  assert.equal(getFollowupAction(lookup(), nextWeek), 'nudge');
  assert.equal(getFollowupAction({ ...lookup(), last_mentioned: '2026-12-21 17:00:00' }, nextWeek), null);
  store.recordItemFollowups([id], nextWeek, false);
  assert.equal(getFollowupAction(lookup(), nextWeek), null);
  assert.equal(lookup().post_event_reviewed, 1);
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
