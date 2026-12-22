import { ChannelType, MessageFlags, type Client, type Message, type TextChannel } from '../../adapters/index.js';
import { z } from 'zod';
import { loadPrompt } from '../../prompts/load-prompt.js';
import { ARCHIVED_CATEGORY_ID, DISCORD_GUILD_ID, TRACKER_IGNORED_CHANNEL_IDS, TRACKER_SWIMLANE_DATE, modelFor } from '../../config.js';
import { generateLlmObject, hasLlmKey } from '../../llm.js';
import { createLogger } from '../../logger.js';

const log = createLogger('Tracker');
import {
  getActiveEvents,
  getEventByChannelId,
  getAllOpenItems,
  getItemById,
  createItem,
  markItemDone,
  setItemsThread,
  updateItemDescription,
  updateItemLastMentioned,
  getOpenItemIdsForThread,
  type TrackerEvent,
  type TrackerItem,
} from './store.js';
import { referencedTrackerItemIds } from './item-references.js';
import {
  planTrackingPosts,
  type ClosedItemResult,
  type SavedItemResult,
  type TrackingPost,
} from './tracking-summary.js';

// ─── Configuration ───────────────────────────────────────────────────────────

const QUIET_GAP_MS = 2 * 60 * 60 * 1000;          // 2 hours of silence triggers extraction
const MIN_MESSAGES = 1;                        // Process any non-empty burst
const MAX_BUFFER = 50;                         // Oldest messages roll off past this
const RATE_LIMIT_MS = 60 * 60 * 1000;         // Max 1 extraction per channel per hour
const THREAD_AUTO_ARCHIVE_MINUTES = 1440;

// ─── In-Memory Buffers ──────────────────────────────────────────────────────

interface BufferedMessage {
  messageId: string;
  authorName: string;
  authorId: string;
  content: string;
  timestamp: Date;
  replyTo: string | null; // display name of the author being replied to
}

interface ChannelBuffer {
  messages: BufferedMessage[];
  timer: ReturnType<typeof setTimeout> | null;
  lastExtraction: number; // timestamp of last extraction
}

const buffers = new Map<string, ChannelBuffer>();

let discordClient: Client;

// ─── Types ───────────────────────────────────────────────────────────────────

interface ExtractedItem {
  description: string;
  owner: string | null;
  owner_id: string | null;
  event: string | null;
  deadline: string | null;
  confidence: 'confident' | 'needs_clarification';
  question: string | null;
  source_line: number | null;
}

interface ExtractedCompletion {
  description: string;
  item_id: number | null;
  owner: string | null;
  evidence: string;
  source_line: number | null;
}

interface ExtractedNudge {
  type: 'decision_needed' | 'needs_owner' | 'stalled_question' | 'rehashed_topic' | 'deadline_approaching';
  message: string;
  mentions: string[];
  event: string | null;
}

interface ExtractionResult {
  items: ExtractedItem[];
  completions: ExtractedCompletion[];
  nudges: ExtractedNudge[];
  mentioned_item_ids: number[];
}

const extractedItemSchema = z.object({
  description: z.string(),
  owner: z.string().nullable(),
  owner_id: z.string().nullable(),
  event: z.string().nullable(),
  deadline: z.string().nullable(),
  confidence: z.enum(['confident', 'needs_clarification']),
  question: z.string().nullable(),
  source_line: z.number().nullable(),
});

const extractedCompletionSchema = z.object({
  description: z.string(),
  item_id: z.number().nullable(),
  owner: z.string().nullable(),
  evidence: z.string(),
  source_line: z.number().nullable(),
});

const extractedNudgeSchema = z.object({
  type: z.enum(['decision_needed', 'needs_owner', 'stalled_question', 'rehashed_topic', 'deadline_approaching']),
  message: z.string(),
  mentions: z.array(z.string()),
  event: z.string().nullable(),
});

const extractionResultSchema = z.object({
  items: z.array(extractedItemSchema),
  completions: z.array(extractedCompletionSchema),
  nudges: z.array(extractedNudgeSchema),
  mentioned_item_ids: z.array(z.number().int().positive()),
}) satisfies z.ZodType<ExtractionResult>;

// ─── Public API ──────────────────────────────────────────────────────────────

export function registerConversationWatcher(client: Client): void {
  discordClient = client;

  client.on('messageCreate', (message) => {
    if (message.author.bot || message.guild?.id !== DISCORD_GUILD_ID) return;
    const channel = message.channel;
    if (TRACKER_IGNORED_CHANNEL_IDS.includes(channel.id) ||
        ('parentId' in channel && channel.parentId && TRACKER_IGNORED_CHANNEL_IDS.includes(channel.parentId))) return;
    try {
      const ids = new Set(referencedTrackerItemIds(message.content));
      if (channel.isThread()) {
        const threadItems = getOpenItemIdsForThread(channel.id);
        if (threadItems.length === 1) ids.add(threadItems[0]);
      }
      for (const id of ids) updateItemLastMentioned(id);
      if (shouldBuffer(message)) bufferMessage(message);
    } catch (err) {
      log.error(`Could not record tracker message in channel ${channel.id}:`, err);
    }
  });

  log.info('Conversation watcher registered');
}

// ─── Message Buffering ──────────────────────────────────────────────────────

function shouldBuffer(message: Message): boolean {
  if (message.author.bot) return false;
  if (!message.guild) return false;
  if (message.channel.type !== ChannelType.GuildText) return false;
  if (TRACKER_IGNORED_CHANNEL_IDS.includes(message.channelId)) return false;

  // Skip archived category
  const parent = (message.channel as TextChannel).parentId;
  if (parent && parent === ARCHIVED_CATEGORY_ID) return false;
  if (parent && TRACKER_IGNORED_CHANNEL_IDS.includes(parent)) return false;

  return true;
}

function bufferMessage(message: Message): void {
  const channelId = message.channelId;

  if (!buffers.has(channelId)) {
    buffers.set(channelId, { messages: [], timer: null, lastExtraction: 0 });
  }

  const buf = buffers.get(channelId)!;

  // Resolve reply target name if this message is a reply
  let replyTo: string | null = null;
  if (message.reference?.messageId) {
    const ref = message.mentions.repliedUser;
    if (ref) {
      const member = message.guild?.members.cache.get(ref.id);
      replyTo = member?.displayName ?? ref.username;
    }
  }

  buf.messages.push({
    messageId: message.id,
    authorName: message.member?.displayName ?? message.author.username,
    authorId: message.author.id,
    content: message.content,
    timestamp: message.createdAt,
    replyTo,
  });

  // Roll off oldest messages
  if (buf.messages.length > MAX_BUFFER) {
    buf.messages = buf.messages.slice(-MAX_BUFFER);
  }

  // Reset the quiet timer
  if (buf.timer) clearTimeout(buf.timer);
  buf.timer = setTimeout(() => onQuiet(channelId), QUIET_GAP_MS);
}

// ─── Quiet Trigger ──────────────────────────────────────────────────────────

async function onQuiet(channelId: string): Promise<void> {
  const buf = buffers.get(channelId);
  if (!buf) return;

  // Clear buffer regardless — we'll process or skip
  const messages = buf.messages;
  buf.messages = [];
  buf.timer = null;

  // Not enough messages
  if (messages.length < MIN_MESSAGES) return;

  // Rate limit
  if (Date.now() - buf.lastExtraction < RATE_LIMIT_MS) return;

  buf.lastExtraction = Date.now();

  try {
    await processConversation(channelId, messages);
  } catch (err) {
    log.error(`Extraction failed for channel ${channelId}:`, err);
  }
}

/** Midnight–8am Seattle time → send messages silently (no notifications). */
function isDuringQuietHours(): boolean {
  const seattle = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  const hour = seattle.getHours();
  return hour >= 0 && hour < 8;
}

function sendFlags(): number | undefined {
  return isDuringQuietHours() ? MessageFlags.SuppressNotifications : undefined;
}

// ─── Extraction Pipeline ────────────────────────────────────────────────────

async function processConversation(channelId: string, messages: BufferedMessage[]): Promise<void> {
  if (!hasLlmKey()) return;

  // Build context
  const events = getActiveEvents();
  const channelEvent = resolveTrackerLaneForChannel(channelId);
  const contextEvents = channelEvent && !events.some((event) => event.id === channelEvent.id)
    ? [...events, channelEvent] : events;
  const eventsContext = buildEventsContext(events);
  const contextItems = getAllOpenItems().filter((item) =>
    item.event_id === null || contextEvents.some((event) => event.id === item.event_id));
  const openItemsContext = buildOpenItemsContext(contextEvents, contextItems);

  // Build transcript. Lines are numbered so the extractor can point at the
  // message each item came from.
  const transcript = messages.map((m, i) => {
    const replyTag = m.replyTo ? ` [reply to ${m.replyTo}]` : '';
    return `L${i + 1} [${m.timestamp.toISOString()}] ${m.authorName}${replyTag}: ${m.content}`;
  }).join('\n');

  // Resolve channel name for audit context
  const cachedChannel = discordClient.channels.cache.get(channelId) as TextChannel | undefined;
  const channelName = cachedChannel?.name;

  // Call the LLM
  const result = await extractItems(transcript, eventsContext, openItemsContext, channelId, channelName);
  if (!result) return;
  const contextById = new Map(contextItems.map((item) => [item.id, item]));
  for (const id of new Set(result.mentioned_item_ids)) {
    if (contextById.has(id)) updateItemLastMentioned(id);
  }

  // Nothing actionable at all
  if (result.items.length === 0 && result.completions.length === 0 && (!result.nudges || result.nudges.length === 0)) return;

  // Resolve owner IDs from display names in messages
  const nameToId = new Map<string, string>();
  for (const m of messages) {
    nameToId.set(m.authorName.toLowerCase(), m.authorId);
  }
  for (const item of result.items) {
    if (item.owner) {
      item.owner_id = nameToId.get(item.owner.toLowerCase()) ?? null;
    }
  }

  // Match completions to existing tracked items
  const matchedCompletions: { completion: ExtractedCompletion; item: TrackerItem }[] = [];
  for (const completion of result.completions) {
    const match = findCompletionMatch(completion, contextById);
    if (match) {
      matchedCompletions.push({ completion, item: match });
    }
  }

  const channel = await discordClient.channels.fetch(channelId) as TextChannel | null;
  if (!channel) return;

  const nudges = result.nudges ?? [];
  const hasTrackableContent = result.items.length > 0 || matchedCompletions.length > 0;

  // If we only have nudges (no items/completions), just post the nudge
  if (!hasTrackableContent && nudges.length > 0) {
    const nudgeMessage = formatNudges(nudges, nameToId);
    if (nudgeMessage) {
      try { await channel.send({ content: nudgeMessage, flags: sendFlags() }); } catch { /* best effort */ }
    }

    // Create unassigned tracked items for needs_owner nudges so they appear on the board
    for (const nudge of nudges) {
      if (nudge.type === 'needs_owner') {
        const event = resolveEventForChannel(nudge.event, events, channelId);
        createItem({
          event_id: event?.id ?? null,
          description: nudge.message,
          source: 'nudge',
          source_channel: channelId,
          source_date: new Date().toISOString().slice(0, 10),
        });
      }
    }
    return;
  }

  // Record everything right away; corrections happen by replying in plain language.
  const saved = await saveItemsWithDedup(result.items, events, channelId, messages);
  for (const item of saved) updateItemLastMentioned(item.itemId);

  const closed: ClosedItemResult[] = [];
  const closedIds = new Set<number>();
  for (const { completion, item } of matchedCompletions) {
    if (closedIds.has(item.id) || getItemById(item.id)?.status !== 'open') continue;
    closedIds.add(item.id);
    markItemDone(item.id);
    closed.push({
      itemId: item.id,
      description: item.description,
      anchorMessageId: messageIdForLine(messages, completion.source_line),
    });
  }

  const nudgeMessage = formatNudges(nudges, nameToId);
  const plan = planTrackingPosts(saved, closed, nudgeMessage ? [nudgeMessage] : []);
  if (plan.channel && nudgeMessage) {
    for (const [, id] of nudgeMessage.matchAll(/<@(\d+)>/g)) {
      if (!plan.channel.mentionIds.includes(id)) plan.channel.mentionIds.push(id);
    }
  }
  await postTrackingPlan(channel, plan);

  const created = saved.filter((s) => s.outcome === 'created').length;
  const dupes = saved.filter((s) => s.outcome === 'duplicate').length;
  const updated = saved.filter((s) => s.outcome === 'updated').length;
  const unsure = saved.filter((s) => s.outcome === 'created' && s.question).length;
  const summary = `tracked: ${created} created (${unsure} unsure), ${dupes} dupes, ${updated} updated, ${closed.length} closed, ${plan.threads.length} thread posts`;
  log.audit({
    type: 'outcome',
    channel_id: channelId,
    channel_name: channelName,
    result: summary,
    input_summary: `${result.items.length} items, ${result.completions.length} completions extracted`,
    output_json: JSON.stringify({ saved: saved.map((s) => ({ outcome: s.outcome, item_id: s.itemId })), closed: closed.map((c) => c.itemId) }),
  });
  log.info(`${summary} in ${channelName ?? channelId}`);
}

/** Map a 1-based transcript line number from the extractor back to its Discord message. */
function messageIdForLine(messages: BufferedMessage[], line: number | null | undefined): string | null {
  if (!line || !Number.isInteger(line)) return null;
  return messages[line - 1]?.messageId ?? null;
}

async function postTrackingPlan(
  channel: TextChannel,
  plan: { threads: TrackingPost[]; channel: TrackingPost | null },
): Promise<void> {
  const fallbackLines: string[] = [];
  const fallbackMentions: string[] = [];

  for (const post of plan.threads) {
    const thread = post.anchorMessageId ? await openThread(channel, post.anchorMessageId, post.threadName) : null;
    if (!thread) {
      fallbackLines.push(...post.lines);
      fallbackMentions.push(...post.mentionIds);
      continue;
    }
    try {
      await thread.send({
        content: post.lines.join('\n'),
        flags: sendFlags(),
        allowedMentions: { users: post.mentionIds },
      });
      setItemsThread(post.itemIds, thread.id);
    } catch (err) {
      log.warn(`Could not post tracking summary in thread ${thread.id}:`, err);
      fallbackLines.push(...post.lines);
      fallbackMentions.push(...post.mentionIds);
    }
  }

  const lines = [...fallbackLines, ...(plan.channel?.lines ?? [])];
  if (lines.length === 0) return;
  try {
    await channel.send({
      content: lines.join('\n'),
      flags: sendFlags(),
      allowedMentions: { users: [...new Set([...fallbackMentions, ...(plan.channel?.mentionIds ?? [])])] },
    });
  } catch (err) {
    log.error(`Failed to post tracking summary in ${channel.id}:`, err);
  }
}

/** Reuse the message's thread, or start one. Returns null when threading isn't possible. */
async function openThread(channel: TextChannel, messageId: string, name: string) {
  try {
    const message = await channel.messages.fetch(messageId);
    if (message.thread) return message.thread;
    return await message.startThread({ name: name || 'Tracked items', autoArchiveDuration: THREAD_AUTO_ARCHIVE_MINUTES });
  } catch (err) {
    log.warn(`Could not open tracking thread on message ${messageId}:`, err);
    return null;
  }
}

function buildEventsContext(events: TrackerEvent[]): string {
  if (events.length === 0) return 'No board swimlanes currently tracked.';
  return 'Known board swimlanes and upcoming events:\n' + events.map((e) => {
    const dateStr = e.date
    && e.date !== TRACKER_SWIMLANE_DATE
      ? new Date(e.date + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
      : 'ongoing lane';
    return `- ${e.name} — ${dateStr}${e.channel_name ? ` (channel: #${e.channel_name})` : ''}`;
  }).join('\n');
}

function buildOpenItemsContext(events: TrackerEvent[], openItems: TrackerItem[]): string {
  const sections: string[] = [];

  // Include org-wide items (no event association)
  const orgItems = openItems.filter(i => !i.event_id);
  if (orgItems.length > 0) {
    sections.push('Org-wide open items:\n' + orgItems.map((i) =>
      `- [#${i.id}] ${i.description}${i.owner_name ? ` (owner: ${i.owner_name})` : ''}`
    ).join('\n'));
  }

  for (const event of events) {
    const items = openItems.filter((item) => item.event_id === event.id);
    if (items.length === 0) continue;
    sections.push(`Open items for ${event.name}:\n` + items.map((i) =>
      `- [#${i.id}] ${i.description}${i.owner_name ? ` (owner: ${i.owner_name})` : ''}`
    ).join('\n'));
  }
  return sections.length > 0 ? sections.join('\n\n') : 'No open items currently tracked.';
}

async function extractItems(
  transcript: string,
  eventsContext: string,
  openItemsContext: string,
  channelId: string,
  channelName?: string,
): Promise<ExtractionResult | null> {
  const systemPrompt = loadPrompt('burst-extraction.md', {
    EVENTS_CONTEXT: eventsContext,
    OPEN_ITEMS_CONTEXT: openItemsContext,
  });

  // Truncate transcript for audit log (keep first 500 chars)
  const inputSummary = transcript.length > 500
    ? transcript.slice(0, 500) + `... (${transcript.length} chars total)`
    : transcript;

  try {
    const { object: parsed, inputTokens, outputTokens } = await generateLlmObject({
      role: 'extract',
      system: systemPrompt,
      prompt: transcript,
      schema: extractionResultSchema,
    });

    // Audit log the extraction
    const itemCount = parsed.items?.length ?? 0;
    const completionCount = parsed.completions?.length ?? 0;
    const nudgeCount = parsed.nudges?.length ?? 0;
    log.audit({
      type: 'extraction',
      channel_id: channelId,
      channel_name: channelName,
      model: modelFor('extract'),
      input_summary: inputSummary,
      output_json: JSON.stringify({ items: parsed.items, completions: parsed.completions, nudges: parsed.nudges }),
      result: `${itemCount} items, ${completionCount} completions, ${nudgeCount} nudges`,
      tokens_in: inputTokens,
      tokens_out: outputTokens,
    });

    return parsed;
  } catch (err) {
    log.error('LLM extraction call failed:', err);
    return null;
  }
}

// ─── Insert-Time Dedup ──────────────────────────────────────────────────────

interface DedupResult {
  new_index: number;
  verdict: 'new' | 'duplicate' | 'update';
  existing_id: number | null;
  merged_description: string | null;
}

const dedupResultSchema = z.object({
  new_index: z.number(),
  verdict: z.enum(['new', 'duplicate', 'update']),
  existing_id: z.number().nullable(),
  merged_description: z.string().nullable(),
}) satisfies z.ZodType<DedupResult>;

const dedupResponseSchema = z.object({
  results: z.array(dedupResultSchema),
});

/**
 * Check a batch of extracted items against existing open items via LLM.
 * Returns verdict per item: new (insert), duplicate (skip), or update (merge).
 */
async function dedupItems(
  newItems: ExtractedItem[],
): Promise<DedupResult[]> {
  if (newItems.length === 0) return [];

  const existingItems = getAllOpenItems();
  if (existingItems.length === 0) {
    // Nothing to dedup against — all are new
    return newItems.map((_, i) => ({ new_index: i, verdict: 'new' as const, existing_id: null, merged_description: null }));
  }

  const existingText = existingItems.map((i) =>
    `[#${i.id}] ${i.description}${i.owner_name ? ` (owner: ${i.owner_name})` : ''}${i.event_id ? ` (event_id: ${i.event_id})` : ''}`
  ).join('\n');

  const newText = newItems.map((item, idx) =>
    `[${idx}] ${item.description}${item.owner ? ` (owner: ${item.owner})` : ''}${item.event ? ` (event: ${item.event})` : ''}`
  ).join('\n');

  const systemPrompt = loadPrompt('dedup-check.md', {
    EXISTING_ITEMS: existingText,
    NEW_ITEMS: newText,
  }, true); // skip persona for utility call

  const allNew = (): DedupResult[] =>
    newItems.map((_, i) => ({ new_index: i, verdict: 'new' as const, existing_id: null, merged_description: null }));

  if (!hasLlmKey()) {
    log.warn('No LLM API key — skipping dedup, treating all as new');
    return allNew();
  }

  try {
    const { object: parsed, inputTokens, outputTokens } = await generateLlmObject({
      role: 'dedup',
      system: systemPrompt,
      prompt: 'Check these items for duplicates.',
      schema: dedupResponseSchema,
    });

    // Audit log the dedup call
    const dupes = parsed.results.filter(r => r.verdict === 'duplicate').length;
    const updates = parsed.results.filter(r => r.verdict === 'update').length;
    log.audit({
      type: 'dedup',
      model: modelFor('dedup'),
      input_summary: `${newItems.length} new vs ${existingItems.length} existing`,
      output_json: JSON.stringify(parsed),
      result: `${dupes} dupes, ${updates} updates, ${parsed.results.length - dupes - updates} new`,
      tokens_in: inputTokens,
      tokens_out: outputTokens,
    });

    return parsed.results;
  } catch (err) {
    log.error('Dedup call failed:', err);
    return allNew();
  }
}

/**
 * Save items with dedup — skips duplicates, merges updates, inserts new.
 * Returns one result per item so the summary can name every item it touched,
 * including the existing item a duplicate was matched to.
 */
async function saveItemsWithDedup(
  items: ExtractedItem[],
  events: TrackerEvent[],
  channelId: string,
  messages: BufferedMessage[],
): Promise<SavedItemResult[]> {
  const results = await dedupItems(items);
  const saved: SavedItemResult[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const result = results.find((r) => r.new_index === i);
    const verdict = result?.verdict ?? 'new';
    const anchorMessageId = messageIdForLine(messages, item.source_line);
    const base = {
      ownerName: item.owner,
      ownerId: item.owner_id,
      anchorMessageId,
    };

    // A duplicate must point at an open item (the only ones dedup was shown);
    // otherwise keep the new item rather than silently dropping it.
    const matched = result?.existing_id ? getItemById(result.existing_id) : undefined;
    const existing = matched?.status === 'open' ? matched : undefined;

    if (verdict === 'duplicate' && existing) {
      saved.push({ ...base, outcome: 'duplicate', itemId: existing.id, description: existing.description, question: null });
      continue;
    }

    if (verdict === 'update' && existing && result?.merged_description) {
      updateItemDescription(existing.id, result.merged_description);
      saved.push({ ...base, outcome: 'updated', itemId: existing.id, description: result.merged_description, question: null });
      continue;
    }

    const event = resolveEventForChannel(item.event, events, channelId);
    const id = createItem({
      event_id: event?.id ?? null,
      description: item.description,
      owner_id: item.owner_id ?? undefined,
      owner_name: item.owner ?? undefined,
      target_date: item.deadline ?? undefined,
      source: 'extracted',
      source_channel: channelId,
      source_date: new Date().toISOString().slice(0, 10),
      source_message_id: anchorMessageId ?? undefined,
    });
    saved.push({
      ...base,
      outcome: 'created',
      itemId: id,
      description: item.description,
      question: item.confidence === 'needs_clarification' ? item.question : null,
    });
  }

  return saved;
}

// ─── Item Matching ──────────────────────────────────────────────────────────

function findCompletionMatch(
  completion: ExtractedCompletion,
  contextById: Map<number, TrackerItem>,
): TrackerItem | null {
  // If the LLM returned a tracker item ID, use it directly
  if (completion.item_id) {
    return contextById.get(completion.item_id) ?? null;
  }

  // Fallback: keyword matching
  const completionWords = new Set(
    completion.description.toLowerCase().split(/\s+/).filter((w) => w.length > 3)
  );

  let bestMatch: TrackerItem | null = null;
  let bestScore = 0;

  for (const item of contextById.values()) {
    if (item.event_id === null) continue;
    const itemWords = item.description.toLowerCase().split(/\s+/).filter((w) => w.length > 3);
    const overlap = itemWords.filter((w) => completionWords.has(w)).length;
    const score = itemWords.length > 0 ? overlap / itemWords.length : 0;

    const ownerMatch = completion.owner && item.owner_name &&
    completion.owner.toLowerCase() === item.owner_name.toLowerCase();

    const finalScore = score + (ownerMatch ? 0.3 : 0);

    if (finalScore > bestScore && finalScore >= 0.4) {
    bestScore = finalScore;
    bestMatch = item;
    }
  }

  return bestMatch;
}

// ─── Message Formatting ─────────────────────────────────────────────────────

function formatNudges(nudges: ExtractedNudge[], nameToId: Map<string, string>): string | null {
  if (nudges.length === 0) return null;

  const parts: string[] = [];
  for (const nudge of nudges) {
    const mentions = resolveMentions(nudge.mentions, nameToId);
    parts.push(`💬 ${nudge.message}${mentions}`);
  }
  return parts.join('\n');
}

function resolveMentions(names: string[] | null | undefined, nameToId: Map<string, string>): string {
  if (!names || names.length === 0) return '';
  const resolved = names
    .filter(Boolean)
    .map((name) => {
      const id = nameToId.get(name.toLowerCase());
      return id ? `<@${id}>` : `@${name}`;
    });
  return resolved.length > 0 ? ' ' + resolved.join(' ') : '';
}

// ─── Event Resolution ───────────────────────────────────────────────────────

function resolveEvent(eventName: string | null, events: TrackerEvent[]): TrackerEvent | null {
  if (!eventName) return null;
  const lower = eventName.toLowerCase();
  return events.find((e) => e.name.toLowerCase().includes(lower)) ?? null;
}

function resolveEventForChannel(eventName: string | null, events: TrackerEvent[], channelId: string): TrackerEvent | null {
  return resolveEvent(eventName, events) ?? resolveTrackerLaneForChannel(channelId);
}

function resolveTrackerLaneForChannel(channelId: string): TrackerEvent | null {
  if (TRACKER_IGNORED_CHANNEL_IDS.includes(channelId)) return null;

  const direct = getEventByChannelId(channelId);
  if (direct) return direct;

  const channel = discordClient.channels.cache.get(channelId) as TextChannel | undefined;
  const parentId = channel?.parentId;
  if (!parentId || TRACKER_IGNORED_CHANNEL_IDS.includes(parentId)) return null;

  return getEventByChannelId(parentId) ?? null;
}
