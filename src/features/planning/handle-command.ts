import type { AutocompleteInteraction } from '../../adapters/index.js';
import { createLogger } from '../../logger.js';
import type { CommandContext } from '../../types.js';
import { localDate } from '../org-knowledge/concerts.js';
import { getPlanningBoard, isPlanningBoardEnabled, PLANNING_READ_ERROR } from './board.js';
import { formatPlanningCard, matchConcert, planningConcerts, summarizePlanning } from './summary.js';

const log = createLogger('Planning');

export const name = 'concert-status';
export const description = 'Show overdue, active, and upcoming concert planning deliverables';

export async function execute(ctx: CommandContext, args: string): Promise<void> {
  if (!isPlanningBoardEnabled()) {
    await ctx.reply('The Concert Planning board is not configured (`PLANNING_PROJECT_NUMBER`).');
    return;
  }
  // The board is private, so only the person who asked sees the card.
  await ctx.deferReply(true);
  let board;
  try {
    board = await getPlanningBoard({ fresh: true });
  } catch (err) {
    log.error('Failed to read the planning board:', err);
    await ctx.editReply(PLANNING_READ_ERROR);
    return;
  }

  const concerts = planningConcerts(board.items);
  const query = args.trim();
  const concert = query ? matchConcert(query, concerts) : undefined;
  if (query && !concert) {
    const options = concerts.length ? ` Open concerts: ${concerts.join(', ')}.` : '';
    await ctx.editReply(`I couldn't match "${query.slice(0, 100)}" to one concert on the planning board.${options}`);
    return;
  }

  const today = localDate(new Date());
  const card = formatPlanningCard(summarizePlanning(board.items, today, { concert }), {
    today, concert, boardUrl: board.url, boardTitle: board.title, hidden: board.hidden,
  });
  if (ctx.replyWithEmbeds) await ctx.replyWithEmbeds([card]);
  else await ctx.editReply(`**${card.title}**\n${card.description}`);
}

export async function autocompleteConcert(interaction: AutocompleteInteraction): Promise<void> {
  try {
    const focused = interaction.options.getFocused().toLowerCase();
    const board = await getPlanningBoard();
    const choices = planningConcerts(board.items)
      .filter((title) => !focused || title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
        .includes(focused.normalize('NFKD').replace(/\p{M}/gu, '')))
      .slice(0, 25)
      .map((title) => ({ name: title.slice(0, 100), value: title.slice(0, 100) }));
    await interaction.respond(choices);
  } catch (err) {
    log.warn('Planning autocomplete failed:', err);
    await interaction.respond([]).catch(() => {});
  }
}
