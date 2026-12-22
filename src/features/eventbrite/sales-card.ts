import {
  localDate, matchTrackerEvent, parseShows, zonedTime, type Concert, type TrackerEventLike,
} from '../org-knowledge/concerts.js';

type EventDate = { id: string; series_id: string | null; name: string; start_utc: string };
type SalesEvent = EventDate & { end_utc: string; status: string };

export type SalesCardTarget =
  | { concert: Concert; lastShow: string; eventIds: string[] }
  | { reason: 'no-tracker' | 'no-concert' | 'no-live-event' | 'ambiguous'; candidates: Concert[] };

/** Decide which website concert and live Eventbrite dates a channel's card covers. */
export function resolveSalesCard(
  channelTrackers: TrackerEventLike[], concerts: Concert[], events: SalesEvent[], now: Date,
): SalesCardTarget {
  if (!channelTrackers.length) return { reason: 'no-tracker', candidates: [] };
  const candidates = concerts.flatMap((concert) => {
    const dates = parseShows(concert).map((show) => show.date);
    const lastShow = dates.at(-1);
    return lastShow && matchTrackerEvent(channelTrackers, dates) ? [{ concert, lastShow }] : [];
  });
  if (!candidates.length) return { reason: 'no-concert', candidates: [] };
  const byConcert = liveSalesByConcert(events, concerts, now);
  const live = candidates.filter(({ concert }) => byConcert.has(concert.id));
  const matched = candidates.map(({ concert }) => concert);
  if (!live.length) return { reason: 'no-live-event', candidates: matched };
  if (live.length > 1) return { reason: 'ambiguous', candidates: matched };
  const [{ concert, lastShow }] = live;
  return { concert, lastShow, eventIds: byConcert.get(concert.id)! };
}

/** Eventbrite event ID from a ticket link such as /e/name-tickets-123, /e/123, or ?eid=123. */
export function eventbriteTicketId(url: string | undefined): string | undefined {
  if (!url) return undefined;
  return /\/e\/(?:[^/?#]*-)?(\d+)(?:[/?#]|$)/.exec(url)?.[1] ?? /[?&]eid=(\d+)(?:&|#|$)/.exec(url)?.[1];
}

export function matchSalesConcert(event: EventDate, concerts: Concert[]): Concert | undefined {
  const start = new Date(event.start_utc);
  if (!Number.isFinite(start.getTime())) return undefined;
  const date = localDate(start);
  const normalize = (name: string) => name.normalize('NFKC').trim().toLowerCase();
  const matches = concerts.flatMap((concert) => {
    const shows = parseShows(concert).filter((show) => show.date === date);
    if (!shows.length) return [];
    const ticketId = eventbriteTicketId(concert.ticketsUrl);
    if (ticketId && (ticketId === event.id || ticketId === event.series_id)) return [{ concert, rank: 3 }];
    if (normalize(concert.title) === normalize(event.name)) return [{ concert, rank: 2 }];
    if (shows.some((show) => show.start?.getTime() === start.getTime())) return [{ concert, rank: 1 }];
    return [];
  }).sort((a, b) => b.rank - a.rank);
  const [best, next] = matches;
  return best && best.rank !== next?.rank ? best.concert : undefined;
}

export function liveSalesByConcert(events: SalesEvent[], concerts: Concert[], now: Date): Map<string, string[]> {
  const byConcert = new Map<string, string[]>();
  for (const event of events) {
    if (event.status !== 'live' || !(Date.parse(event.end_utc) > now.getTime())) continue;
    const concert = matchSalesConcert(event, concerts);
    if (!concert) continue;
    const ids = byConcert.get(concert.id) ?? [];
    ids.push(event.id);
    byConcert.set(concert.id, ids);
  }
  return byConcert;
}

export function salesCardRunDay(now: Date, catchUp: boolean, lastRun?: string | null): string | undefined {
  const day = localDate(now);
  if ((lastRun && lastRun >= day) || (!catchUp && now < zonedTime(day, 8, 0))) return undefined;
  return day;
}

export function isFinalSalesCard(lastShow: string, eventEnds: string[], now: Date): boolean {
  return lastShow < localDate(now) && eventEnds.length > 0
    && eventEnds.every((end) => Date.parse(end) <= now.getTime());
}

const number = new Intl.NumberFormat('en-US');
const dateLabel = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', weekday: 'short', month: 'short', day: 'numeric',
  hour: 'numeric', minute: '2-digit',
});

export function formatSalesCard(input: {
  title: string;
  final: boolean;
  asOf: string;
  lastDay: number;
  lastWeek: number;
  priorWeek: number;
  dates: Array<{
    start: string;
    gross: string;
    tiers: Array<{ name: string; sold: number; capacity: number | null; hidden: boolean }>;
    projections: Array<{ bucket: string; mid: number; low: number; high: number }>;
  }>;
}): { title: string; description: string } {
  const n = (value: number) => number.format(value);
  const pace = `**Last 1 day:** ${n(input.lastDay)} | **Last 7 days:** ${n(input.lastWeek)} active registrations${input.final ? ' (before concert end)' : ''}`;
  const average = input.priorWeek / 7;
  const note = !input.final && average >= 1 && input.lastDay < average / 2
    ? `\nSales pace is below half the prior 7-day average (${average.toFixed(1)}/day).`
    : '';
  const updated = `\n\nUpdated <t:${Math.floor(Date.parse(input.asOf) / 1000)}:f>`;
  const lines = input.dates.flatMap((date) => {
    const tiers = date.tiers.filter((tier) => !tier.hidden || tier.sold > 0).map((tier) => {
      const name = tier.name.replace(/\s+/g, ' ').replace(/[\\`*_~|[\]<>]/g, '\\$&');
      return `${name}: ${n(tier.sold)} / ${tier.capacity === null ? 'unknown' : n(tier.capacity)}`;
    });
    const projected = date.projections.map((p) => `${p.bucket} ${n(p.mid)} (${n(p.low)} to ${n(p.high)})`);
    return [
      `\n**${dateLabel.format(new Date(date.start))}** | Gross: ${date.gross}`,
      ...tiers.map((tier) => `- ${tier}`),
      ...(input.final ? [] : [`Projected final: ${projected.join(', ') || 'not available'}`]),
    ];
  });
  let description = pace + note;
  for (const line of lines) {
    if (description.length + line.length + updated.length + 36 > 4096) {
      description += '\nAdditional ticket details omitted.';
      break;
    }
    description += `\n${line}`;
  }
  const heading = `Ticket sales${input.final ? ' (final)' : ''}: `;
  return { title: `${heading}${input.title}`.slice(0, 256), description: description + updated };
}
