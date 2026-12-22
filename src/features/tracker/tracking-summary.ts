/**
 * Decides where and how the tracker reports what it just recorded.
 *
 * Items with a known owner and a source message are reported in a thread on
 * that message (mentioning the owner, so they see it). Everything else goes in
 * one short message in the conversation channel. Pure — no Discord I/O — so it
 * can be unit tested.
 */

export interface SavedItemResult {
  outcome: 'created' | 'duplicate' | 'updated';
  /** New item ID for created items; the matched existing item for duplicates/updates. */
  itemId: number;
  /** Description to show: the new item, or the existing item it matched. */
  description: string;
  ownerName: string | null;
  ownerId: string | null;
  /** Clarifying question when the extractor wasn't sure about the item. */
  question: string | null;
  anchorMessageId: string | null;
}

export interface ClosedItemResult {
  itemId: number;
  description: string;
  anchorMessageId: string | null;
}

export interface TrackingPost {
  /** Message to open (or reuse) a thread on; null for the channel fallback. */
  anchorMessageId: string | null;
  threadName: string;
  lines: string[];
  /** Items reported in this post (to remember which thread they live in). */
  itemIds: number[];
  /** Users allowed to be pinged by this post. */
  mentionIds: string[];
}

export interface TrackingPlan {
  threads: TrackingPost[];
  channel: TrackingPost | null;
}

const DESCRIPTION_MAX = 140;
const THREAD_NAME_MAX = 90;

export function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + '…' : clean;
}

function withPeriod(text: string): string {
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

export function formatSavedLine(result: SavedItemResult): string {
  const description = truncate(result.description, DESCRIPTION_MAX);

  if (result.outcome === 'duplicate') {
    return `Already tracking this as #${result.itemId}: ${withPeriod(description)}`;
  }
  if (result.outcome === 'updated') {
    return `Updated #${result.itemId}: ${withPeriod(description)}`;
  }

  const owner = result.ownerId
    ? `, <@${result.ownerId}>`
    : result.ownerName
      ? ` (${result.ownerName})`
      : ' (no owner yet)';
  const line = `Tracking #${result.itemId} ${description.replace(/[.]$/, '')}${owner}.`;
  return result.question ? `${line} ${result.question.trim()}` : line;
}

const TRACKING_LINE = /^(Tracking #\d+ |Already tracking this as #\d+:|Updated #\d+:|Closed #\d+:|New channel #.*\(event #\d+\)$)/m;

/** True for Moomie's tracking summaries and new-channel questions, which users correct by replying. */
export function isTrackingMessage(content: string): boolean {
  return TRACKING_LINE.test(content);
}

export function formatClosedLine(result: ClosedItemResult): string {
  return `Closed #${result.itemId}: ${withPeriod(truncate(result.description, DESCRIPTION_MAX))}`;
}

export function planTrackingPosts(
  saved: SavedItemResult[],
  closed: ClosedItemResult[],
  extraChannelLines: string[] = [],
): TrackingPlan {
  const threads = new Map<string, TrackingPost>();
  const channelPost: TrackingPost = { anchorMessageId: null, threadName: '', lines: [], itemIds: [], mentionIds: [] };

  const threadFor = (anchorMessageId: string, name: string): TrackingPost => {
    let post = threads.get(anchorMessageId);
    if (!post) {
      post = { anchorMessageId, threadName: truncate(name, THREAD_NAME_MAX), lines: [], itemIds: [], mentionIds: [] };
      threads.set(anchorMessageId, post);
    }
    return post;
  };

  for (const result of saved) {
    const target = result.anchorMessageId && result.ownerId
      ? threadFor(result.anchorMessageId, result.description)
      : channelPost;
    target.lines.push(formatSavedLine(result));
    target.itemIds.push(result.itemId);
    if (result.ownerId && result.outcome === 'created' && !target.mentionIds.includes(result.ownerId)) {
      target.mentionIds.push(result.ownerId);
    }
  }

  for (const result of closed) {
    const target = result.anchorMessageId ? threadFor(result.anchorMessageId, result.description) : channelPost;
    target.lines.push(formatClosedLine(result));
    target.itemIds.push(result.itemId);
  }

  channelPost.lines.push(...extraChannelLines);

  return {
    threads: [...threads.values()],
    channel: channelPost.lines.length > 0 ? channelPost : null,
  };
}
