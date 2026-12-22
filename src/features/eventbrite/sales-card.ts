import { localDate, parseShows, zonedTime, type Concert } from '../org-knowledge/concerts.js';
import type { ActiveEvent } from './live.js';

export function salesCardEventId(input: string): string | undefined {
  const value = input.trim();
  if (/^\d+$/.test(value)) return value;
  const url = URL.parse(value);
  if (!url || !['https:', 'http:'].includes(url.protocol)
    || !/^(?:www\.)?eventbrite\.(?:com|ca|co\.uk|com\.au|de|fr|ie|it|es|nl)$/.test(url.hostname)) return undefined;
  const queryId = url.searchParams.get('eid');
  return /\/e\/(?:[^/]+-)?(\d+)\/?$/.exec(url.pathname)?.[1]
    ?? (queryId && /^\d+$/.test(queryId) ? queryId : undefined);
}

export function salesTitleScore(left: string, right: string): number {
  const normalize = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[’']/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const a = normalize(left);
  const b = normalize(right);
  if (!a || !b) return 0;
  if (a === b) return 60;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const words = new Set(short.split(' '));
  if (words.size >= 2 && long.startsWith(`${short} `)) return 48;
  const other = new Set(long.split(' '));
  return words.size >= 3 && [...words].filter((word) => other.has(word)).length / Math.max(words.size, other.size) >= 0.75 ? 40 : 0;
}

export function salesMatch(event: ActiveEvent, concert: Concert) {
  const start = Date.parse(event.start_utc);
  const day = Number.isFinite(start) ? localDate(new Date(start)) : undefined;
  const shows = parseShows(concert).filter((show) => show.date === day);
  const timed = shows.filter((show) => show.start).sort((a, b) =>
    Math.abs(a.start!.getTime() - start) - Math.abs(b.start!.getTime() - start));
  const nearest = timed[0]?.start?.getTime();
  const time = nearest === start ? 24 : nearest !== undefined && Math.abs(nearest - start) <= 30 * 60_000 ? 12 : 0;
  const ticketId = concert.ticketsUrl && salesCardEventId(concert.ticketsUrl);
  const ticket = ticketId && (ticketId === event.id || ticketId === event.series_id);
  const title = salesTitleScore(event.name, concert.title);
  const score = (ticket ? 120 : 0) + (shows.length ? 10 + time + title : !day ? title : 0);
  return { score, slot: timed.length > 1 ? String(nearest) : day ?? event.series_id ?? event.id };
}

export const SALES_AMBIGUITY_MARGIN = 10;
export const SALES_AUTO_MIN = 34;

export function rankSalesDates(concert: Concert, events: ActiveEvent[]) {
  const preferred = (event: ActiveEvent) => Number(['live', 'draft', 'started'].includes(event.status));
  const ranked = events.filter((event) => !events.some((other) => other.series_id === event.id && other.id !== event.id))
    .map((event) => ({ event, ...salesMatch(event, concert) }));
  const matchingSeries = new Set(ranked.filter(({ score }) => score >= SALES_AUTO_MIN)
    .flatMap(({ event }) => event.series_id ? [event.series_id] : []));
  return ranked.map((entry) => entry.score || !entry.event.series_id || !matchingSeries.has(entry.event.series_id)
    ? entry : { ...entry, score: SALES_AUTO_MIN - SALES_AMBIGUITY_MARGIN })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || preferred(b.event) - preferred(a.event));
}

export function proposeSalesDates(concert: Concert, events: ActiveEvent[]) {
  const ranked = rankSalesDates(concert, events);
  const topBySlot = new Map<string, number>();
  for (const { slot, score } of ranked) {
    if (!topBySlot.has(slot)) topBySlot.set(slot, score);
  }
  const candidates = ranked.filter(({ slot, score }) => topBySlot.get(slot)! - score <= SALES_AMBIGUITY_MARGIN);
  const ambiguous = candidates.length > topBySlot.size || candidates.some(({ score }) => score < SALES_AUTO_MIN);
  return { candidates: candidates.map(({ event }) => event), ambiguous };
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
  unavailableDates?: Array<{ start: string; status: 'draft' | 'canceled' }>;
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
    const showDate = Number.isFinite(Date.parse(date.start)) ? dateLabel.format(new Date(date.start)) : 'Date unavailable';
    return [
      `\n**${showDate}** | Gross: ${date.gross}`,
      ...tiers.map((tier) => `- ${tier}`),
      ...(input.final ? [] : [`Projected final: ${projected.join(', ') || 'not available'}`]),
    ];
  });
  for (const date of input.unavailableDates ?? []) {
    const label = Number.isFinite(Date.parse(date.start)) ? `**${dateLabel.format(new Date(date.start))}** | ` : '';
    lines.push(`\n${label}${date.status === 'draft' ? 'Not on sale yet.' : 'Canceled.'}`);
  }
  let description = input.dates.length ? pace + note : '';
  for (const line of lines) {
    if (description.length + line.length + updated.length + 36 > 4096) {
      description += '\nAdditional ticket details omitted.';
      break;
    }
    description += `\n${line}`;
  }
  const heading = `Ticket sales${input.final ? ' (final)' : ''}: `;
  return { title: `${heading}${input.title}`.slice(0, 256), description: description.trimStart() + updated };
}
