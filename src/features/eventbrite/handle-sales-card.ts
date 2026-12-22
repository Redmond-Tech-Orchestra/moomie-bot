import { client } from '../../adapters/index.js';
import { createLogger } from '../../logger.js';
import type { CommandContext } from '../../types.js';
import { setSalesCard } from './daily-sales-cards.js';

const log = createLogger('DailySalesCards');

export const name = 'sales-card';
export const description = 'Turn daily ticket sales updates on or off for this concert channel';

export async function execute(ctx: CommandContext, args: string): Promise<void> {
  if (ctx.platform !== 'discord') {
    await ctx.reply('Run this command in an orchestra Discord concert channel.');
    return;
  }
  await ctx.deferReply(true);
  if (args !== 'on' && args !== 'off') {
    await ctx.editReply('Choose on or off.');
    return;
  }
  let reply: string;
  try {
    reply = await setSalesCard(client, ctx.channelId, args === 'on');
  } catch (err) {
    log.error(`Could not apply sales card mode ${args} in channel ${ctx.channelId}:`, err);
    reply = 'Could not finish changing the ticket sales card. The error has been logged.';
  }
  await ctx.editReply(reply);
}
