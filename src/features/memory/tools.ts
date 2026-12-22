import { tool, type Tool } from 'ai';
import { z } from 'zod';
import { addNote, removeNotes } from './store.js';

interface MemoryToolContext {
  userName: string;
}

/** Chat tools for Moomie's shared scratchpad. Merged into the chat tool set. */
export function buildMemoryTools(ctx: MemoryToolContext): Record<string, Tool> {
  return {
    remember: tool({
      description: 'Save a short org fact to your shared memory so you know it in future chats (dates, venues, where docs or folders live, who owns what role). Memory is visible to everyone in the org: never store personal or DM-only details, and never store secrets like door codes, passwords or meeting passcodes (store where to find them instead). When memory is full, condense: pass a shorter merged note with replaces=[ids it supersedes].',
      inputSchema: z.object({
        note: z.string().describe('One concise fact, ideally under 200 characters.'),
        replaces: z.array(z.number()).optional().describe('IDs of existing notes this note supersedes; they are removed in the same step.'),
      }),
      execute: async ({ note, replaces }) => JSON.stringify(addNote(note, ctx.userName, replaces ?? [])),
    }),
    forget: tool({
      description: 'Remove notes from your shared memory by ID, when they are wrong, outdated or no longer useful.',
      inputSchema: z.object({
        ids: z.array(z.number()).min(1).describe('Note IDs to remove, as shown in your notes.'),
      }),
      execute: async ({ ids }) => JSON.stringify(removeNotes(ids)),
    }),
  };
}
