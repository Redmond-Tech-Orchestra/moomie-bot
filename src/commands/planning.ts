import { InteractionContextType, SlashCommandBuilder } from 'discord.js';

export const data = new SlashCommandBuilder()
  .setName('planning')
  .setDescription('Show overdue, active, and upcoming deliverables from the Concert Planning board')
  .setContexts(InteractionContextType.Guild)
  .addStringOption((option) => option
    .setName('concert')
    .setDescription('Concert milestone to show. Leave blank for all concerts.')
    .setRequired(false)
    .setAutocomplete(true));
