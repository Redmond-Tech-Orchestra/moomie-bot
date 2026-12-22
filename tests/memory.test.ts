import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moomie-memory-test-'));
process.env.DB_PATH = path.join(tmp, 'test.db');

const { findSecret, checkNote, MEMORY_MAX_BYTES, MEMORY_NOTE_MAX_BYTES } = await import('../src/features/memory/guard.js');
const { addNote, removeNotes, editNote, listNotes, usedBytes, formatMemoryForPrompt } = await import('../src/features/memory/store.js');
const { getDb } = await import('../src/db.js');

test.after(() => {
  getDb().close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test.beforeEach(() => {
  getDb().exec('DELETE FROM memory_notes');
});

test('secret guard refuses credential values but allows pointers to them', () => {
  for (const secret of [
    'RHS door code is 4821',
    'band room door code: 1234#',
    'wifi password: hunter2',
    'The password is hunter2',
    'Zoom passcode 839201',
    'PIN is 0000',
    `api key = sk-proj-${'a1B2c3D4'.repeat(6)}`,
  ]) {
    assert.ok(findSecret(secret), secret);
  }
  for (const pointer of [
    'The RHS door code is in the Logistics doc',
    'Wifi password is posted in #logistics',
    'Ask Jada for the lockbox code',
    'Moomie pins the concert summary in each event channel',
    'April concert is at Redmond High School, 17272 NE 104th St',
    'Concert docs folder: OneDrive > RTO > Concerts > 2027 Spring',
  ]) {
    assert.equal(findSecret(pointer), null, pointer);
  }
});

test('checkNote normalizes whitespace and enforces the per-note cap', () => {
  assert.deepEqual(checkNote('  Spring  concert\n at RHS '), { ok: true, text: 'Spring concert at RHS' });
  assert.equal(checkNote('   ').ok, false);
  assert.equal(checkNote('x'.repeat(MEMORY_NOTE_MAX_BYTES + 1)).ok, false);
});

test('adding past the cap fails until notes are condensed with replaces', () => {
  const note = 'n'.repeat(500);
  const ids: number[] = [];
  while (usedBytes() + 500 <= MEMORY_MAX_BYTES) {
    const r = addNote(note, 'tester');
    assert.ok(r.ok);
    ids.push(r.note!.id);
  }
  const full = addNote('Spring concert venue: Redmond High School', 'tester');
  assert.equal(full.ok, false);
  assert.match((full as { error: string }).error, /full/);
  const before = listNotes().length;

  const condensed = addNote('Merged: older notes summarized', 'tester', ids.slice(0, 3));
  assert.ok(condensed.ok);
  assert.equal(listNotes().length, before - 2);
  assert.ok(usedBytes() <= MEMORY_MAX_BYTES);
  assert.ok(addNote('Spring concert venue: Redmond High School', 'tester').ok);
});

test('replaces with an unknown id is rejected without changing anything', () => {
  const kept = addNote('Keep me', 'tester');
  assert.ok(kept.ok);
  const r = addNote('New', 'tester', [kept.note!.id, 99999]);
  assert.equal(r.ok, false);
  assert.deepEqual(listNotes().map((n) => n.text), ['Keep me']);
});

test('secrets are never stored, and edit/forget work by id', () => {
  assert.equal(addNote('Door code is 4821', 'tester').ok, false);
  const r = addNote('Concert docs live in the Spring 2027 OneDrive folder', 'tester');
  assert.ok(r.ok);
  const id = r.note!.id;
  assert.equal(editNote(id, 'Gate code: 1111').ok, false);
  assert.ok(editNote(id, 'Spring 2027 docs: OneDrive > RTO > Spring 2027').ok);
  assert.match(formatMemoryForPrompt(), new RegExp(`\\[${id}\\] Spring 2027 docs`));
  assert.ok(removeNotes([id]).ok);
  assert.match(formatMemoryForPrompt(), /\(empty\)/);
});
