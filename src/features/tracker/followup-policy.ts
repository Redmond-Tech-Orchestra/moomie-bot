import { TRACKER_SWIMLANE_DATE } from '../../config.js';
import type { FollowupItem } from './store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const seattleDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
});

function timestamp(value: string): number {
  return Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
}

function isDayOfItem(description: string): boolean {
  const task = description.trim().replace(/[.!?]+$/, '');
  // Keep the allowlist narrow: similar tasks may involve post-event work.
  return /^(?:(?:take|organize|coordinate|schedule|arrange)\s+(?:an?\s+|the\s+)?group photos?|(?:(?:get|pick up|print|distribute|arrange|request)\s+(?:an?\s+|the\s+)?)parking passes?|(?:(?:plan|organize|coordinate|handle)\s+(?:the\s+)?)day[- ]of logistics)(?:\s+(?:at|before|for|during|on)\s+[^,;]+)?$/i.test(task)
    && !/\b(?:and|then|after|next|post[- ]event|refund|reimburse|upload|edit|publish|share)\b/i.test(task);
}

export function getFollowupAction(item: FollowupItem, now: Date): 'expire' | 'review' | 'nudge' | null {
  const today = seattleDate.format(now);
  const passed = item.event_date !== null && item.event_date < today;
  const ended = item.event_date !== TRACKER_SWIMLANE_DATE && (passed || item.event_archived === 1);
  if (ended && !item.post_event_reviewed) {
    if ((passed || item.event_date === null) && (!item.target_date || item.target_date < today)
        && isDayOfItem(item.description)) return 'expire';
    return 'review';
  }

  const lastActivity = timestamp(item.last_mentioned ?? item.created_at);
  const lastSent = item.last_sent_at ? timestamp(item.last_sent_at) : -Infinity;
  if (now.getTime() - lastActivity >= 14 * DAY_MS && now.getTime() - lastSent >= 7 * DAY_MS) return 'nudge';
  return null;
}
