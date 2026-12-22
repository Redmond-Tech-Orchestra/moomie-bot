import { client, type AutocompleteInteraction } from '../../adapters/index.js';
import { createLogger } from '../../logger.js';
import type { CommandContext } from '../../types.js';
import { setSalesCard } from './daily-sales-cards.js';
import { listOrganizationEvents } from './live.js';
import { canLinkSalesDate, salesCardEventId } from './sales-card.js';

const log = createLogger('DailySalesCards');

export const name = 'sales-card';
export const description = 'Turn daily ticket sales updates on or off for this concert channel';

export async function autocompleteSalesCard(interaction: AutocompleteInteraction): Promise<void> {
  if (!process.env.EVENTBRITE_PRIVATE_TOKEN) {
    await interaction.respond([]);
    return;
  }
  try {
    const query = interaction.options.getFocused().trim().toLowerCase();
    const choices = new Map<string, string>();
    for (const event of (await listOrganizationEvents()).filter(canLinkSalesDate)) {
      const date = event.start_local?.slice(0, 10) ?? event.start_utc.slice(0, 10);
      const label = `${event.name} (${[date, event.status].filter(Boolean).join(', ')})`;
      if (event.series_id && !choices.has(event.series_id)) choices.set(event.series_id, `${event.name} (series)`);
      if (event.id !== event.series_id) choices.set(event.id, label);
    }
    await interaction.respond([...choices].filter(([id, label]) => id.includes(query) || label.toLowerCase().includes(query))
      .slice(0, 25).map(([value, name]) => ({ value, name: name.slice(0, 100) })));
  } catch (err) {
    log.error('Sales card autocomplete failed:', err);
    await interaction.respond([]).catch((replyErr) => log.warn('Could not respond to sales card autocomplete:', replyErr));
  }
}

export async function execute(ctx: CommandContext, args: string): Promise<void> {
  if (ctx.platform !== 'discord') {
    await ctx.reply('Run this command in an orchestra Discord concert channel.');
    return;
  }
  await ctx.deferReply(true);
  const eventId = args.startsWith('on ') ? salesCardEventId(args.slice(3)) : undefined;
  if (args !== 'off' && !eventId) {
    await ctx.editReply('Choose an Eventbrite event or series, or enter its URL or numeric ID.');
    return;
  }
  let reply: string;
  try {
    reply = await setSalesCard(client, ctx.channelId, eventId);
  } catch (err) {
    log.error(`Could not ${eventId ? `link Eventbrite ${eventId}` : 'disable the sales card'} in channel ${ctx.channelId}:`, err);
    reply = 'Could not finish changing the ticket sales card. The error has been logged.';
  }
  await ctx.editReply(reply);
}
