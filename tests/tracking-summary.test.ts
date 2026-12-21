import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatSavedLine,
  isTrackingMessage,
  planTrackingPosts,
  type SavedItemResult,
} from '../src/features/tracker/tracking-summary.js';

test('recognizes tracking summaries and new-channel questions but not other replies', () => {
  assert.equal(isTrackingMessage(formatSavedLine(saved({}))), true);
  assert.equal(isTrackingMessage('Tracking #12 Book the hall.\nClosed #9: Send invoices.'), true);
  assert.equal(isTrackingMessage('New channel #nov1-origins: is this **Origins** on Nov 1, 2026? Reply to this message with yes, or with the right name and date. (event #8)'), true);
  assert.equal(isTrackingMessage('Moo! Tracking ticket sales is going well.'), false);
  assert.equal(isTrackingMessage('Done, item 209 is resolved. Moo!'), false);
});

function saved(overrides: Partial<SavedItemResult>): SavedItemResult {
  return {
    outcome: 'created',
    itemId: 231,
    description: 'Ask Redmond High School about the number of ADA accessible seats.',
    ownerName: 'Jada',
    ownerId: '111',
    question: null,
    anchorMessageId: 'm1',
    ...overrides,
  };
}

test('items with an owner and source message go to a thread that mentions the owner', () => {
  const plan = planTrackingPosts([saved({})], []);

  assert.equal(plan.channel, null);
  assert.equal(plan.threads.length, 1);
  assert.equal(plan.threads[0].anchorMessageId, 'm1');
  assert.deepEqual(plan.threads[0].mentionIds, ['111']);
  assert.deepEqual(plan.threads[0].itemIds, [231]);
  assert.equal(plan.threads[0].lines[0], 'Tracking #231 Ask Redmond High School about the number of ADA accessible seats, <@111>.');
});

test('items missing an owner ID or source message fall back to the channel', () => {
  const plan = planTrackingPosts([
    saved({ itemId: 1, ownerId: null }),
    saved({ itemId: 2, anchorMessageId: null }),
  ], []);

  assert.equal(plan.threads.length, 0);
  assert.deepEqual(plan.channel?.itemIds, [1, 2]);
  assert.deepEqual(plan.channel?.mentionIds, ['111']);
  assert.match(plan.channel!.lines[0], /^Tracking #1 .*\(Jada\)\.$/);
});

test('items sharing a source message share one thread', () => {
  const plan = planTrackingPosts([
    saved({ itemId: 1, ownerId: '111' }),
    saved({ itemId: 2, ownerId: '222' }),
  ], []);

  assert.equal(plan.threads.length, 1);
  assert.deepEqual(plan.threads[0].itemIds, [1, 2]);
  assert.deepEqual(plan.threads[0].mentionIds, ['111', '222']);
});

test('unsure items are saved with their question inline', () => {
  const line = formatSavedLine(saved({
    itemId: 232,
    description: 'Pay the remaining $707 invoice.',
    ownerName: null,
    ownerId: null,
    question: 'Which invoice is this, and who approves it?',
  }));

  assert.equal(line, 'Tracking #232 Pay the remaining $707 invoice (no owner yet). Which invoice is this, and who approves it?');
});

test('duplicates name the existing item they matched and do not ping', () => {
  const plan = planTrackingPosts([
    saved({ outcome: 'duplicate', itemId: 77, description: 'Reach out to MSR contacts to secure a conference room' }),
  ], []);

  assert.equal(plan.threads[0].lines[0], 'Already tracking this as #77: Reach out to MSR contacts to secure a conference room.');
  assert.deepEqual(plan.threads[0].mentionIds, []);
});

test('completions and nudges are reported; nothing to report means no posts', () => {
  const plan = planTrackingPosts([], [
    { itemId: 36, description: 'Chat with the strings section about sectionals', anchorMessageId: 'm9' },
    { itemId: 37, description: 'Book the venue', anchorMessageId: null },
  ], ['💬 Who is owning parking?']);

  assert.equal(plan.threads[0].lines[0], 'Closed #36: Chat with the strings section about sectionals.');
  assert.deepEqual(plan.channel?.lines, ['Closed #37: Book the venue.', '💬 Who is owning parking?']);
  assert.deepEqual(planTrackingPosts([], []), { threads: [], channel: null });
});
