import { redactSecrets } from '../../redact.js';

/**
 * Hard cap on the shared scratchpad, measured in UTF-8 bytes across all notes.
 * Small on purpose: the whole thing is injected into every chat turn.
 */
export const MEMORY_MAX_BYTES = 6000;
/** Per-note cap so one note can't eat the whole budget. */
export const MEMORY_NOTE_MAX_BYTES = 600;

export function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

// A credential name followed by something that looks like its value, so that
// pointers like "the door code is in the logistics doc" stay allowed while
// "door code is 4821", "wifi password: hunter2" or "Zoom passcode 123456" don't.
const CREDENTIAL = String.raw`(?:(?:door|gate|lock|lockbox|alarm|entry|access|building|garage|room|wifi|wi-fi)\s*(?:code|combo|combination|pin|password)|pass\s*word|passwd|pass\s*code|pass\s*phrase|pin(?:\s*(?:number|code))?|(?:api|secret|access|auth)\s*(?:key|token))`;
const POINTER_WORDS = String.raw`(?:in|on|at|inside|stored|kept|saved|listed|shared|posted|pinned|available|with|from|the|a|an|our|their|his|her|ask|see|check|lives|changes?|changed|will|was|is|are|has|for|to)\b`;
const SECRET_PHRASES = [
  // "door code: 4821", "password = hunter2"
  new RegExp(String.raw`\b${CREDENTIAL}\b\s*[:=]\s*(?!${POINTER_WORDS})\S+`, 'i'),
  // "door code is 4821", "passcode 123456", "pin is 0000"
  new RegExp(String.raw`\b${CREDENTIAL}\b\s*(?:is\s+|-\s*|#\s*)?(?!${POINTER_WORDS})\S*\d\S*`, 'i'),
  // "password is hunter2" (value without digits after an explicit "is")
  new RegExp(String.raw`\b${CREDENTIAL}\b\s+is\s+(?!${POINTER_WORDS})[^\s,.;]+`, 'i'),
  /\b(?:ssn|social security number)\b/i,
];

/**
 * Return a short reason when `text` looks like it contains a secret, otherwise
 * null. Deliberately conservative: false positives just mean Moomie rephrases
 * ("door code is in the logistics doc") instead of storing the value.
 */
export function findSecret(text: string): string | null {
  if (redactSecrets(text) !== text) return 'looks like a token or key';
  for (const pattern of SECRET_PHRASES) {
    if (pattern.test(text)) return 'looks like a password, passcode, PIN or door code';
  }
  // Card-number-shaped digit runs (13 to 19 digits, optional separators).
  if (/\b(?:\d[ -]?){12,18}\d\b/.test(text)) return 'looks like a card or account number';
  return null;
}

export type NoteCheck =
  | { ok: true; text: string }
  | { ok: false; error: string };

/** Validate and normalize a single note before it is stored. */
export function checkNote(raw: string): NoteCheck {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return { ok: false, error: 'Note is empty.' };
  const bytes = byteLength(text);
  if (bytes > MEMORY_NOTE_MAX_BYTES) {
    return { ok: false, error: `Note is ${bytes} bytes; keep each note under ${MEMORY_NOTE_MAX_BYTES}. Summarize it or store a pointer to where the details live.` };
  }
  const secret = findSecret(text);
  if (secret) {
    return { ok: false, error: `Refused: the note ${secret}. Memory is visible to the whole org, so store where to find it instead of the value itself.` };
  }
  return { ok: true, text };
}

/**
 * Decide whether adding `newBytes` fits once `freedBytes` (from notes being
 * replaced) are released. Returns the projected total.
 */
export function fitsInMemory(currentBytes: number, newBytes: number, freedBytes = 0, max = MEMORY_MAX_BYTES): { fits: boolean; total: number } {
  const total = currentBytes - freedBytes + newBytes;
  return { fits: total <= max, total };
}
