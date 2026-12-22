import { getDb, registerMigration } from '../../db.js';
import { byteLength, checkNote, fitsInMemory, MEMORY_MAX_BYTES } from './guard.js';

registerMigration((db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL,
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
});

export interface MemoryNote {
  id: number;
  text: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export type MemoryResult =
  | { ok: true; note?: MemoryNote; removed?: number[]; usedBytes: number; maxBytes: number }
  | { ok: false; error: string; usedBytes: number; maxBytes: number };

export function listNotes(): MemoryNote[] {
  return getDb().prepare(`SELECT * FROM memory_notes ORDER BY id`).all() as MemoryNote[];
}

export function usedBytes(notes: MemoryNote[] = listNotes()): number {
  return notes.reduce((sum, n) => sum + byteLength(n.text), 0);
}

function fail(error: string, notes: MemoryNote[]): MemoryResult {
  return { ok: false, error, usedBytes: usedBytes(notes), maxBytes: MEMORY_MAX_BYTES };
}

/**
 * Add a note, optionally replacing existing ones in the same transaction (how
 * Moomie condenses when the scratchpad is full).
 */
export function addNote(text: string, createdBy: string, replaces: number[] = []): MemoryResult {
  const notes = listNotes();
  const check = checkNote(text);
  if (!check.ok) return fail(check.error, notes);

  const replaceSet = new Set(replaces);
  const missing = [...replaceSet].filter((id) => !notes.some((n) => n.id === id));
  if (missing.length) return fail(`No memory notes with id ${missing.join(', ')}.`, notes);

  const freed = usedBytes(notes.filter((n) => replaceSet.has(n.id)));
  const { fits, total } = fitsInMemory(usedBytes(notes), byteLength(check.text), freed);
  if (!fits) {
    return fail(
      `Memory is full (${total}/${MEMORY_MAX_BYTES} bytes after this note). Condense first: call remember again with a shorter merged note and replaces=[ids of the notes it supersedes], or forget stale notes.`,
      notes,
    );
  }

  const db = getDb();
  const insert = db.transaction(() => {
    if (replaceSet.size) {
      const del = db.prepare(`DELETE FROM memory_notes WHERE id = ?`);
      for (const id of replaceSet) del.run(id);
    }
    const info = db.prepare(`INSERT INTO memory_notes (text, created_by) VALUES (?, ?)`).run(check.text, createdBy);
    return db.prepare(`SELECT * FROM memory_notes WHERE id = ?`).get(info.lastInsertRowid) as MemoryNote;
  });
  const note = insert();
  return { ok: true, note, removed: [...replaceSet], usedBytes: total, maxBytes: MEMORY_MAX_BYTES };
}

export function removeNotes(ids: number[]): MemoryResult {
  const notes = listNotes();
  const present = ids.filter((id) => notes.some((n) => n.id === id));
  if (!present.length) return fail(`No memory notes with id ${ids.join(', ')}.`, notes);
  const db = getDb();
  const del = db.prepare(`DELETE FROM memory_notes WHERE id = ?`);
  db.transaction(() => { for (const id of present) del.run(id); })();
  return { ok: true, removed: present, usedBytes: usedBytes(), maxBytes: MEMORY_MAX_BYTES };
}

export function editNote(id: number, text: string): MemoryResult {
  const notes = listNotes();
  const existing = notes.find((n) => n.id === id);
  if (!existing) return fail(`No memory note with id ${id}.`, notes);
  const check = checkNote(text);
  if (!check.ok) return fail(check.error, notes);
  const { fits, total } = fitsInMemory(usedBytes(notes), byteLength(check.text), byteLength(existing.text));
  if (!fits) return fail(`That edit would exceed the memory cap (${total}/${MEMORY_MAX_BYTES} bytes).`, notes);
  getDb().prepare(`UPDATE memory_notes SET text = ?, updated_at = datetime('now') WHERE id = ?`).run(check.text, id);
  const note = getDb().prepare(`SELECT * FROM memory_notes WHERE id = ?`).get(id) as MemoryNote;
  return { ok: true, note, usedBytes: total, maxBytes: MEMORY_MAX_BYTES };
}

/** Render the scratchpad as a system-prompt section. */
export function formatMemoryForPrompt(notes: MemoryNote[] = listNotes()): string {
  const header = `## Moomie's notes (shared org memory, ${usedBytes(notes)}/${MEMORY_MAX_BYTES} bytes used)`;
  if (!notes.length) return `${header}\n\n(empty)`;
  return `${header}\n\n${notes.map((n) => `- [${n.id}] ${n.text} (${n.updated_at.slice(0, 10)})`).join('\n')}`;
}
