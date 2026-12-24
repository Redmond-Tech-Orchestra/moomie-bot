import { SlashCommandBuilder } from 'discord.js';

export const data = new SlashCommandBuilder()
  .setName('concert-status')
  .setDescription('Show overdue, active, and upcoming deliverables from the Concert Planning board')
  .addStringOption((option) => option
    .setName('concert')
    .setDescription('Concert milestone to show. Leave blank for all concerts.')
    .setRequired(false)
    .setAutocomplete(true));
