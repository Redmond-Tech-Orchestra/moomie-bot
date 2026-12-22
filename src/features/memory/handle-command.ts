import type { CommandContext } from '../../types.js';
import { chunkText, DISCORD_CHUNK_MAX } from '../../adapters/chunk.js';
import { BOT_OWNER_ID, MEMORY_ADMIN_ROLE } from '../../config.js';
import { editNote, listNotes, removeNotes, usedBytes } from './store.js';
import { MEMORY_MAX_BYTES } from './guard.js';

export const name = 'memory';
export const description = "View Moomie's shared notes; admins can forget or edit them";

const USAGE = 'Usage: `/memory` to view, `/memory forget <id> [id...]` or `/memory edit <id> <new text>` (admins).';

export async function execute(ctx: CommandContext, args: string): Promise<void> {
  const text = args.trim();
  if (!text) {
    const [first, ...more] = chunkText(renderNotes(), DISCORD_CHUNK_MAX);
    await ctx.reply(first);
    for (const chunk of more) await ctx.followUp(chunk);
    return;
  }

  const [verb, ...rest] = text.split(/\s+/);
  const isAdmin = ctx.userId === BOT_OWNER_ID || !!ctx.hasRole?.(MEMORY_ADMIN_ROLE);
  if (verb !== 'forget' && verb !== 'edit') {
    await ctx.reply(USAGE);
    return;
  }
  if (!isAdmin) {
    await ctx.reply(`Only members with the **${MEMORY_ADMIN_ROLE}** role can change Moomie's memory. You can also just tell her in chat what's wrong.`);
    return;
  }

  if (verb === 'forget') {
    const ids = rest.map((s) => Number(s.replace(/^#/, ''))).filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length) {
      await ctx.reply(USAGE);
      return;
    }
    const result = removeNotes(ids);
    await ctx.reply(result.ok ? `Forgot note ${result.removed!.map((id) => `#${id}`).join(', ')}.` : result.error);
    return;
  }

  const id = Number(rest[0]?.replace(/^#/, ''));
  const newText = rest.slice(1).join(' ');
  if (!Number.isInteger(id) || !newText) {
    await ctx.reply(USAGE);
    return;
  }
  const result = editNote(id, newText);
  await ctx.reply(result.ok ? `Updated note #${id}: ${result.note!.text}` : result.error);
}

function renderNotes(): string {
  const notes = listNotes();
  if (!notes.length) return "Moomie's memory is empty. 🐄";
  const lines = notes.map((n) => `- **#${n.id}** ${n.text} _(${n.created_by ?? 'unknown'}, ${n.updated_at.slice(0, 10)})_`);
  return `**Moomie's notes** (${usedBytes(notes)}/${MEMORY_MAX_BYTES} bytes)\n${lines.join('\n')}`;
}
