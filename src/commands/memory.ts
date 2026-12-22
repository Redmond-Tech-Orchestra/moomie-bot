import { SlashCommandBuilder } from 'discord.js';

export const data = new SlashCommandBuilder()
  .setName('memory')
  .setDescription("View Moomie's shared notes; admins can forget or edit them")
  .addStringOption((option) =>
    option
      .setName('text')
      .setDescription('Leave empty to view. Admins: "forget <id>" or "edit <id> <new text>"')
      .setRequired(false)
  );
