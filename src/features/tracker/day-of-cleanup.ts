import { createLogger } from '../../logger.js';
import { getOpenItemsForPastEvents, markItemDismissed, seattleToday, type TrackerItem } from './store.js';

const log = createLogger('TrackerCleanup');

/**
 * Clearly day-of tasks (group photo, parking passes, day-of logistics) that
 * stop mattering once the event is over. Kept narrow on purpose: anything
 * with follow-on work (sharing photos, reimbursing parking) is not matched.
 */
export function isDayOfItem(description: string): boolean {
  const task = description.trim().replace(/[.!?]+$/, '');
  return /^(?:(?:take|organize|coordinate|schedule|arrange)\s+(?:an?\s+|the\s+)?group photos?|(?:(?:get|pick up|print|distribute|arrange|request)\s+(?:an?\s+|the\s+)?)parking passes?|(?:(?:plan|organize|coordinate|handle)\s+(?:the\s+)?)day[- ]of logistics)(?:\s+(?:at|before|for|during|on)\s+[^,;]+)?$/i.test(task)
    && !/\b(?:and|then|after|next|post[- ]event|refund|reimburse|upload|edit|publish|share)\b/i.test(task);
}

/** An item is expired when it is day-of work, its event is over, and it has no later target date. */
export function isExpiredDayOfItem(item: TrackerItem, today: string): boolean {
  return (!item.target_date || item.target_date < today) && isDayOfItem(item.description);
}

/** Silently dismiss expired day-of items. Logs only; never posts or DMs. */
export function dismissExpiredDayOfItems(now: Date = new Date()): number[] {
  const today = seattleToday(now);
  const dismissed: number[] = [];
  for (const item of getOpenItemsForPastEvents(now)) {
    if (!isExpiredDayOfItem(item, today)) continue;
    markItemDismissed(item.id);
    dismissed.push(item.id);
  }
  if (dismissed.length > 0) {
    log.info(`Dismissed expired day-of tracker items: ${dismissed.map((id) => `#${id}`).join(', ')}`);
  }
  return dismissed;
}

export function startDayOfCleanup(): void {
  const run = () => {
    try {
      dismissExpiredDayOfItems();
    } catch (err) {
      log.error('Day-of tracker cleanup failed:', err);
    }
  };
  run();
  setInterval(run, 60 * 60 * 1000).unref();
}
