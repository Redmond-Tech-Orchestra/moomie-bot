import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, StringSelectMenuBuilder, client,
  type ButtonInteraction, type StringSelectMenuInteraction,
} from '../../adapters/index.js';
import { DISCORD_GUILD_ID } from '../../config.js';
import { createLogger } from '../../logger.js';
import type { CommandContext } from '../../types.js';
import { parseShows, type Concert } from '../org-knowledge/concerts.js';
import { getConcertChannel, setSalesCard } from './daily-sales-cards.js';
import type { ActiveEvent } from './live.js';
import { proposeSalesDates } from './sales-card.js';
import { getConcertSalesLinks, refreshSalesLinks, resolveSalesConcert } from './sales-links.js';

const log = createLogger('DailySalesCards');
const prefix = 'sales-card:';
const promptTTL = 10 * 60_000;

export const name = 'sales-card';
export const description = 'Review Eventbrite dates and enable the ticket sales card';

interface Prompt {
  owner: string;
  channel: string;
  concerts: { concert: Concert; date?: string }[];
  events: ActiveEvent[];
  concert?: Concert;
  candidates: ActiveEvent[];
  selected: string[];
  ambiguous: boolean;
}

const pending = new Map<string, Prompt>();
const preferred = (event: ActiveEvent) => Number(['live', 'draft', 'started'].includes(event.status));
const statusLabel = (event: ActiveEvent) => event.status === 'draft' ? 'draft, not on sale yet' : event.status;
const dateLabel = (event: ActiveEvent) => event.start_local?.replace('T', ' ').slice(0, 16)
  || event.start_utc.slice(0, 10) || 'date not set';
const plain = (text: string) => text.replace(/\s+/g, ' ').replace(/[\\`*_~|[\]<>@]/g, '\\$&');

function selectConcert(prompt: Prompt, concert: Concert) {
  const { candidates, ambiguous } = proposeSalesDates(concert, prompt.events);
  const links = getConcertSalesLinks(concert.id);
  const confirmed = new Set(links.filter((link) => link.source === 'confirmed').map((link) => link.event_id));
  const autos = new Set(links.filter((link) => link.source === 'auto').map((link) => link.event_id));
  const existing = prompt.events.filter((event) => confirmed.has(event.id));
  const suggested = [...new Map([...existing, ...candidates].map((event) => [event.id, event])).values()];
  prompt.concert = concert;
  prompt.ambiguous = ambiguous || suggested.length > 25;
  if (prompt.ambiguous) {
    suggested.sort((a, b) => Number(confirmed.has(b.id)) - Number(confirmed.has(a.id))
      || preferred(b) - preferred(a) || Number(autos.has(b.id)) - Number(autos.has(a.id)));
  }
  prompt.candidates = suggested.slice(0, 25);
  prompt.selected = prompt.ambiguous ? [] : prompt.candidates.map((event) => event.id);
}

function promptView(key: string, prompt: Prompt) {
  const components: Array<ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>> = [];
  const actions = new ActionRowBuilder<ButtonBuilder>();
  let content: string;
  if (!prompt.concert) {
    content = 'I could not identify the concert for this channel. Choose a website concert to see suggested Eventbrite dates.';
    components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder()
      .setCustomId(`${prefix}${key}:concert`).setPlaceholder('Choose a concert').addOptions(
        prompt.concerts.map(({ concert, date }) => ({
          label: concert.title.slice(0, 100), value: concert.id, description: date,
        })),
      )));
  } else if (!prompt.candidates.length) {
    return { content: `No Eventbrite events match **${plain(prompt.concert.title)}**. No card was posted.`, components };
  } else {
    const title = plain(prompt.concert.title);
    const selected = new Set(prompt.selected);
    const rows = (prompt.ambiguous ? prompt.candidates.filter((event) => selected.has(event.id)) : prompt.candidates)
      .map((event) => `- ${plain(event.name)} | ${dateLabel(event)} | ${statusLabel(event)} | \`${event.id}\``);
    content = prompt.ambiguous
      ? `**${title}**: Choose the Eventbrite dates that belong to this concert, then confirm.`
      : `**${title}**: Confirm these Eventbrite dates to enable the sales card.`;
    for (const row of rows) {
      if (content.length + row.length > 1940) {
        content += '\nAdditional selected dates are in the menu.';
        break;
      }
      content += `\n${row}`;
    }
    if (prompt.ambiguous) {
      components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder()
        .setCustomId(`${prefix}${key}:dates`).setPlaceholder('Select Eventbrite dates')
        .setMinValues(1).setMaxValues(prompt.candidates.length).addOptions(prompt.candidates.map((event) => ({
          label: event.name.slice(0, 100), value: event.id, default: selected.has(event.id),
          description: `${dateLabel(event)} | ${statusLabel(event)} | ${event.id}`.slice(0, 100),
        })))));
    }
    actions.addComponents(new ButtonBuilder()
      .setCustomId(`${prefix}${key}:confirm`).setLabel('Confirm').setStyle(ButtonStyle.Success)
      .setDisabled(!prompt.selected.length));
  }
  actions.addComponents(new ButtonBuilder().setCustomId(`${prefix}${key}:cancel`).setLabel('Cancel').setStyle(ButtonStyle.Secondary));
  components.push(actions);
  return { content, components };
}

export function isSalesCardComponent(customId: string): boolean {
  return customId.startsWith(prefix);
}

export async function handleSalesCardComponent(interaction: ButtonInteraction | StringSelectMenuInteraction): Promise<void> {
  const [, key, action] = interaction.customId.split(':');
  const prompt = pending.get(key);
  const allowedMentions = { parse: [] as [] };
  try {
    if (!prompt || interaction.guildId !== DISCORD_GUILD_ID
      || prompt.owner !== interaction.user.id || prompt.channel !== interaction.channelId) {
      await interaction.reply({ content: 'This confirmation expired or belongs to someone else. Run `/sales-card` again.',
        flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.isStringSelectMenu() && action === 'concert') {
      const concert = prompt.concerts.find(({ concert }) => concert.id === interaction.values[0])?.concert;
      if (!concert || prompt.concert) return;
      selectConcert(prompt, concert);
      if (!prompt.candidates.length) pending.delete(key);
      await interaction.update({ ...promptView(key, prompt), allowedMentions });
    } else if (interaction.isStringSelectMenu() && action === 'dates' && prompt.ambiguous) {
      const ids = new Set(prompt.candidates.map((event) => event.id));
      if (!interaction.values.every((id) => ids.has(id))) return;
      prompt.selected = interaction.values;
      await interaction.update({ ...promptView(key, prompt), allowedMentions });
    } else if (interaction.isButton() && action === 'cancel') {
      pending.delete(key);
      await interaction.update({ content: 'Canceled. The sales card was not changed.', components: [] });
    } else if (interaction.isButton() && action === 'confirm' && prompt.concert && prompt.selected.length) {
      const { id: concertId } = prompt.concert;
      const ids = [...prompt.selected];
      pending.delete(key);
      await interaction.deferUpdate();
      const content = await setSalesCard(client, prompt.channel, { concertId, ids });
      await interaction.editReply({ content, components: [], allowedMentions });
    }
  } catch (err) {
    log.error('Sales card confirmation failed:', err);
    const content = 'Could not update the sales card. The error has been logged.';
    const response = interaction.deferred || interaction.replied
      ? interaction.editReply({ content, components: [] }) : interaction.reply({ content, flags: MessageFlags.Ephemeral });
    await response.catch((replyErr) => log.warn('Could not send sales card error reply:', replyErr));
  }
}

export async function execute(ctx: CommandContext, args: string): Promise<void> {
  if (ctx.platform !== 'discord') {
    await ctx.reply('Run this command in an orchestra Discord concert channel.');
    return;
  }
  await ctx.deferReply(true);
  try {
    if (args === 'off') {
      await ctx.editReply(await setSalesCard(client, ctx.channelId));
      return;
    }
    const channel = await getConcertChannel(client, ctx.channelId);
    if (!channel) {
      await ctx.editReply('Run this command in an orchestra concert text channel.');
      return;
    }
    const { concerts, events } = await refreshSalesLinks();
    if (!concerts.length || !events.length) {
      await ctx.editReply(concerts.length ? 'No Eventbrite events are available to match.' : 'No website concerts are available to match.');
      return;
    }
    const concert = resolveSalesConcert(ctx.channelId, channel.name, concerts);
    const prompt: Prompt = {
      owner: ctx.userId, channel: ctx.channelId, events, candidates: [], selected: [], ambiguous: false,
      concerts: concerts.map((concert) => ({ concert, date: parseShows(concert)[0]?.date }))
        .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '')).slice(0, 25),
    };
    if (concert) selectConcert(prompt, concert);
    const key = randomUUID();
    const { content, components } = promptView(key, prompt);
    await ctx.editReply(content, components);
    if (components.length) {
      pending.set(key, prompt);
      setTimeout(() => { pending.delete(key); }, promptTTL).unref();
    }
  } catch (err) {
    log.error(`Could not review ticket sales dates in channel ${ctx.channelId}:`, err);
    await ctx.editReply('Could not load the ticket sales card. The error has been logged.');
  }
}
