import { InteractionContextType, SlashCommandBuilder } from 'discord.js';

export const data = new SlashCommandBuilder()
  .setName('sales-card')
  .setDescription('Turn daily ticket sales updates on or off for this concert channel')
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((command) => command
    .setName('on')
    .setDescription('Link an Eventbrite event or series and enable the sales card')
    .addStringOption((option) => option
      .setName('event')
      .setDescription('Choose an Eventbrite event or series, or enter its URL or ID')
      .setRequired(true)
      .setAutocomplete(true)))
  .addSubcommand((command) => command
    .setName('off')
    .setDescription('Stop updates to the sales card in this channel'));
