import { InteractionContextType, SlashCommandBuilder } from 'discord.js';

export const data = new SlashCommandBuilder()
  .setName('sales-card')
  .setDescription('Turn daily ticket sales updates on or off for this concert channel')
  .setContexts(InteractionContextType.Guild)
  .addStringOption((option) => option
    .setName('mode')
    .setDescription('Enable or disable the ticket sales card')
    .setRequired(true)
    .addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' }));
