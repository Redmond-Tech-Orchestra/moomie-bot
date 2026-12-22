import { InteractionContextType, SlashCommandBuilder } from 'discord.js';

export const data = new SlashCommandBuilder()
  .setName('sales-card')
  .setDescription('Turn daily ticket sales updates on or off for this concert channel')
  .setContexts(InteractionContextType.Guild)
  .addStringOption((option) => option
    .setName('mode')
    .setDescription('Leave blank to review dates, or choose off to stop updates')
    .addChoices({ name: 'off', value: 'off' }));
