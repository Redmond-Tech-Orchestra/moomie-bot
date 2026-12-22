import { SlashCommandBuilder } from 'discord.js';

export const data = new SlashCommandBuilder()
  .setName('feedback')
  .setDescription('Report something Moomie got wrong')
  .addStringOption((option) =>
    option
      .setName('text')
      .setDescription('Describe what went wrong')
      .setRequired(true)
  )
  .addBooleanOption((option) =>
    option
      .setName('self_patch')
      .setDescription('Also start a coding task to try to fix the issue (default: false)')
  );
