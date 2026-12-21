import { SlashCommandBuilder } from 'discord.js';

export const data = new SlashCommandBuilder()
  .setName('sales-report')
  .setDescription('Standard Eventbrite sales report: pace, projection, daily sales, and sources')
  .addStringOption((option) =>
    option
      .setName('text')
      .setDescription('Concert name (e.g. "origins"). Default: the next upcoming concert, else the latest one')
      .setRequired(false)
  );
