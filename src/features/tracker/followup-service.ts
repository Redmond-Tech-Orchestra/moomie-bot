import {
  ActionRowBuilder, MessageFlags, StringSelectMenuBuilder,
  type Client, type StringSelectMenuInteraction,
} from '../../adapters/index.js';
import { DISCORD_GUILD_ID, TRACKER_IGNORED_CHANNEL_IDS } from '../../config.js';
import { createLogger } from '../../logger.js';
import { getFollowupAction } from './followup-policy.js';
import {
  getFollowupItems, recordItemFollowups, getOwnersForItemIds, getItemById,
  markItemDismissed, markItemDone, updateItemLastMentioned, type FollowupItem,
} from './store.js';

const log = createLogger('TrackerFollowup');
const DONE = 'tracker-followup:done';
const KEEP = 'tracker-followup:keep';
const BATCH_SIZE = 7;

export function startTrackerFollowups(client: Client): void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runFollowups(client, new Date());
    } catch (err) {
      log.error('Tracker follow-up failed:', err);
    } finally {
      running = false;
    }
  };
  void tick();
  setInterval(() => { void tick(); }, 60 * 60 * 1000).unref();
}

async function runFollowups(client: Client, now: Date): Promise<void> {
  const groups = new Map<string, { items: FollowupItem[]; review: boolean }>();
  const items = getFollowupItems();
  const guild = client.guilds.cache.get(DISCORD_GUILD_ID);
  if (!guild || !client.user) return;
  const bot = client.user;
  const pending = items.flatMap((item) => {
    const action = getFollowupAction(item, now);
    if (action === 'expire') {
      markItemDismissed(item.id);
      log.info(`Closed expired day-of tracker item #${item.id} as dismissed`);
    }
    return action === 'review' || action === 'nudge' ? [{ item, review: action === 'review' }] : [];
  });
  const owners = getOwnersForItemIds(pending.map(({ item }) => item.id));

  const resolveChannel = async (id: string) => {
    if (TRACKER_IGNORED_CHANNEL_IDS.includes(id)) return null;
    try {
      const channel = await guild.channels.fetch(id);
      if (!channel?.isSendable() || (channel.isThread() && channel.archived) ||
          TRACKER_IGNORED_CHANNEL_IDS.includes(channel.parentId ?? '')) return null;
      if (!channel.permissionsFor(bot)?.has(channel.isThread() ? 'SendMessagesInThreads' : 'SendMessages')) return null;
      return channel;
    } catch (err) {
      log.warn(`Could not access tracker follow-up channel ${id}:`, err);
      return null;
    }
  };
  const channels = new Map<string, ReturnType<typeof resolveChannel>>();

  for (const { item, review } of pending) {
    let destination: string | undefined;
    for (const id of new Set([item.event_channel_id, item.source_channel])) {
      if (!id) continue;
      if (!channels.has(id)) channels.set(id, resolveChannel(id));
      if (await channels.get(id)) {
        destination = id;
        break;
      }
    }
    const ownerIds = [...new Set([...(owners.get(item.id) ?? []).map((owner) => owner.owner_id), item.owner_id]
      .filter((id): id is string => !!id && /^\d+$/.test(id)))];
    if (!destination && ownerIds.length > 0) destination = `dm:${ownerIds.join(',')}`;
    if (!destination) {
      log.warn(`No accessible channel or known owner for tracker item #${item.id}`);
      continue;
    }
    const key = `${review ? 'review' : 'nudge'}:${destination}`;
    const group = groups.get(key) ?? { items: [], review };
    group.items.push(item);
    groups.set(key, group);
  }

  const quiet = Number(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23',
  }).format(now)) < 8;
  for (const [key, { items: batch, review }] of groups) {
    const destination = key.slice(key.indexOf(':') + 1);
    const channel = await channels.get(destination);
    for (let offset = 0; offset < batch.length; offset += BATCH_SIZE) {
      const open = batch.slice(offset, offset + BATCH_SIZE).filter((item) => getItemById(item.id)?.status === 'open');
      if (open.length === 0) continue;
      const ownerIds = new Set<string>();
      const lines = open.map((item) => {
        const names = (owners.get(item.id) ?? []).map((owner) => {
          if (!owner.owner_id || !/^\d+$/.test(owner.owner_id)) return compact(owner.owner_name, 32);
          ownerIds.add(owner.owner_id);
          return `<@${owner.owner_id}>`;
        });
        if (names.length === 0 && item.owner_id && /^\d+$/.test(item.owner_id)) {
          ownerIds.add(item.owner_id);
          names.push(`<@${item.owner_id}>`);
        } else if (names.length === 0 && item.owner_name) {
          names.push(compact(item.owner_name, 64));
        }
        return `- **#${item.id}** ${compact(item.description, 115)} (${names.slice(0, 3).join(', ') || 'unassigned'})`;
      });
      const details = review ? 'The event has ended or been archived.' : 'These items have not come up in at least two weeks.';
      const message = {
        content: `${details} Please confirm **Done** or **Keep open** below.\n${lines.join('\n')}`,
        components: [followupMenu(DONE, 'Done', open), followupMenu(KEEP, 'Keep open', open)],
        flags: quiet ? MessageFlags.SuppressNotifications as const : undefined,
      };

      let delivered = false;
      try {
        if (channel) {
          await channel.send({ ...message, allowedMentions: { parse: [], users: [...ownerIds] } });
          delivered = true;
        } else if (destination.startsWith('dm:')) {
          for (const id of destination.slice(3).split(',')) {
            try {
              await client.users.send(id, { ...message, allowedMentions: { parse: [] } });
              delivered = true;
            } catch (err) {
              log.warn(`Could not DM tracker follow-up to owner ${id}:`, err);
            }
          }
        }
      } catch (err) {
        log.warn(`Could not send tracker follow-up to channel ${destination}:`, err);
      }
      if (delivered) recordItemFollowups(open.map((item) => item.id), now, review);
    }
  }
}

function compact(text: string, limit: number): string {
  return text.replace(/[\s<>]+/g, ' ').trim().slice(0, limit) || '(no description)';
}

function followupMenu(customId: string, label: string, items: FollowupItem[]) {
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(label)
      .setMinValues(1).setMaxValues(items.length).addOptions(items.map((item) => ({
        label: `#${item.id} ${compact(item.description, 75)}`,
        value: String(item.id),
      }))),
  );
}

export function isFollowupSelect(customId: string): boolean {
  return customId === DONE || customId === KEEP;
}

export async function handleFollowupSelect(interaction: StringSelectMenuInteraction): Promise<void> {
  const ids = interaction.values.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
  const owners = getOwnersForItemIds(ids);
  const changed: string[] = [];
  for (const id of ids) {
    const item = getItemById(id);
    if (item?.status !== 'open') continue;
    const ownerIds = (owners.get(id) ?? []).map((owner) => owner.owner_id).filter(Boolean);
    if (item.owner_id) ownerIds.push(item.owner_id);
    if (ownerIds.length > 0 && !ownerIds.includes(interaction.user.id) &&
        !interaction.memberPermissions?.has('ManageMessages')) continue;
    if (interaction.customId === DONE) markItemDone(id);
    else updateItemLastMentioned(id);
    changed.push(`#${id}`);
  }
  const status = interaction.customId === DONE ? 'Marked done' : 'Kept open';
  const skipped = changed.length < ids.length ? ' Other selections were closed already or require an owner or moderator.' : '';
  await interaction.reply({
    content: `${changed.length ? `${status}: ${changed.join(', ')}.` : 'No items changed.'}${skipped}`,
    flags: interaction.inGuild() ? MessageFlags.Ephemeral : undefined,
  });
}
