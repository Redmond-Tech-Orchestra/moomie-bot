import { localDate, zonedTime } from '../org-knowledge/concerts.js';

type EventDate = { id: string; series_id: string | null; status: string };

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

export function canLinkSalesDate(event: EventDate): boolean {
  return ['live', 'draft', 'started'].includes(event.status);
}

export function salesCardDateIds(id: string, events: EventDate[]): string[] {
  const children = events.filter((event) => event.series_id === id && event.id !== id);
  if (children.length) {
    if (!children.some(canLinkSalesDate)) return [];
    return [...new Set(children.filter((event) =>
      canLinkSalesDate(event) || ['completed', 'ended'].includes(event.status)).map((event) => event.id))];
  }
  return events.some((event) => event.id === id && canLinkSalesDate(event)) ? [id] : [];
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
    return [
      `\n**${dateLabel.format(new Date(date.start))}** | Gross: ${date.gross}`,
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
