/**
 * Pure helpers for the website's concert content (src/content/concerts.json +
 * venues.json in the website repo), which is the source of truth for concert
 * details. Everything here is I/O-free so it can be unit tested.
 */

export interface Venue {
  name: string;
  streetAddress?: string;
  addressLocality?: string;
  addressRegion?: string;
  postalCode?: string;
  addressCountry?: string;
}

export interface Concert {
  id: string;
  title: string;
  date: string;
  dateDisplay?: string | string[];
  venue?: string;
  venueId?: string;
  status?: string;
  category?: string;
  description?: string;
  ticketsUrl?: string;
  pricing?: string;
  programUrl?: string;
  recordingsUrl?: string;
  program?: { composer: string; pieces: string[] }[];
}

export type Venues = Record<string, Venue>;

export interface Show {
  /** Local (Pacific) calendar date, YYYY-MM-DD. */
  date: string;
  /** Absolute start time, when the display string includes a time. */
  start?: Date;
  label: string;
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
export const ORG_TIME_ZONE = 'America/Los_Angeles';

export function isTentative(concert: Concert): boolean {
  return concert.status === 'tentative';
}

export function venueFor(concert: Concert, venues: Venues): Venue | undefined {
  const fromId = concert.venueId ? venues[concert.venueId] : undefined;
  if (concert.venue) return { ...fromId, name: concert.venue };
  return fromId;
}

export function formatVenue(venue: Venue | undefined): string {
  if (!venue) return 'TBA';
  const cityLine = [venue.addressLocality, [venue.addressRegion, venue.postalCode].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return [venue.name, venue.streetAddress, cityLine].filter(Boolean).join(', ');
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** UTC offset in minutes for `zone` at the given instant (e.g. -420 for PDT). */
function zoneOffsetMinutes(instant: Date, zone: string): number {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
    .formatToParts(instant)
    .find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const m = /GMT([+-])(\d{2}):?(\d{2})?/.exec(name);
  if (!m) return 0;
  const minutes = Number(m[2]) * 60 + Number(m[3] ?? 0);
  return m[1] === '-' ? -minutes : minutes;
}

/** Convert a wall-clock time in `zone` to an absolute Date (DST aware). */
export function zonedTime(date: string, hour: number, minute: number, zone = ORG_TIME_ZONE): Date {
  const asUtc = Date.parse(`${date}T${pad(hour)}:${pad(minute)}:00Z`);
  let offset = zoneOffsetMinutes(new Date(asUtc), zone);
  // Re-evaluate at the corrected instant in case the guess crossed a DST edge.
  offset = zoneOffsetMinutes(new Date(asUtc - offset * 60_000), zone);
  return new Date(asUtc - offset * 60_000);
}

/** Local calendar date (YYYY-MM-DD) of an instant in the org's time zone. */
export function localDate(instant: Date, zone = ORG_TIME_ZONE): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
}

const DISPLAY_RE = /([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})(?:\s*[·,@-]?\s*(\d{1,2})(?::(\d{2}))?\s*([AaPp])\.?\s*[Mm]\.?)?/;

/**
 * Every show in a concert run. `dateDisplay` strings like
 * "April 3, 2027 · 4:00 PM" are authoritative for multi-show runs; `date` is
 * the fallback for the first show.
 */
export function parseShows(concert: Concert): Show[] {
  const displays = concert.dateDisplay === undefined ? [] : Array.isArray(concert.dateDisplay) ? concert.dateDisplay : [concert.dateDisplay];
  const shows: Show[] = [];
  for (const label of displays) {
    const m = DISPLAY_RE.exec(label);
    const month = m ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
    if (!m || month < 0) continue;
    const date = `${m[3]}-${pad(month + 1)}-${pad(Number(m[2]))}`;
    let start: Date | undefined;
    if (m[4]) {
      let hour = Number(m[4]) % 12;
      if (m[6].toLowerCase() === 'p') hour += 12;
      start = zonedTime(date, hour, Number(m[5] ?? 0));
    }
    shows.push({ date, start, label });
  }
  if (!shows.length && concert.date) {
    const start = new Date(concert.date);
    if (!Number.isNaN(start.getTime())) {
      const hasTime = /T\d{2}:\d{2}/.test(concert.date);
      shows.push({ date: hasTime ? localDate(start) : concert.date.slice(0, 10), start: hasTime ? start : undefined, label: concert.date });
    }
  }
  return shows.sort((a, b) => a.date.localeCompare(b.date));
}

/** The fields that downstream places mirror. Changes elsewhere don't trigger a sync. */
export function syncProjection(concert: Concert, venues: Venues): Record<string, unknown> {
  return {
    title: concert.title,
    shows: parseShows(concert).map((s) => [s.date, s.start?.toISOString() ?? null]),
    venue: venueFor(concert, venues) ?? null,
    status: concert.status ?? null,
    ticketsUrl: concert.ticketsUrl ?? null,
    pricing: concert.pricing ?? null,
    programUrl: concert.programUrl ?? null,
  };
}

export interface ConcertChange {
  concert: Concert;
  before?: Concert;
}

/** Concerts whose synced details differ between two versions of the content. */
export function diffConcerts(before: Concert[], beforeVenues: Venues, after: Concert[], afterVenues: Venues): ConcertChange[] {
  const old = new Map(before.map((c) => [c.id, c]));
  const changes: ConcertChange[] = [];
  for (const concert of after) {
    const prev = old.get(concert.id);
    if (prev && JSON.stringify(syncProjection(prev, beforeVenues)) === JSON.stringify(syncProjection(concert, afterVenues))) continue;
    changes.push({ concert, before: prev });
  }
  return changes;
}

export const SECTION_START = (id: string) => `<!-- moomie:concert-sync id=${id} -->`;
export const SECTION_END = '<!-- /moomie:concert-sync -->';

function absoluteUrl(url: string, siteUrl: string): string {
  return url.startsWith('/') ? `${siteUrl}${url}` : url;
}

/** Markdown summary lines shared by the Roadmap issue block and the pinned message. */
export function concertSummaryLines(concert: Concert, venues: Venues, siteUrl: string): string[] {
  const shows = parseShows(concert);
  const lines = [
    `- **Dates:** ${shows.length ? shows.map((s) => s.label).join('; ') : 'TBA'}`,
    `- **Venue:** ${formatVenue(venueFor(concert, venues))}`,
  ];
  if (concert.ticketsUrl) lines.push(`- **Tickets:** ${concert.ticketsUrl}`);
  else if (concert.pricing) lines.push(`- **Tickets:** ${concert.pricing}`);
  if (concert.programUrl) lines.push(`- **Program:** ${absoluteUrl(concert.programUrl, siteUrl)}`);
  if (isTentative(concert)) lines.push('- **Status:** tentative (not public yet)');
  else lines.push(`- **Website:** ${siteUrl}/concerts`);
  return lines;
}

export function renderRoadmapSection(concert: Concert, venues: Venues, siteUrl: string, sourceUrl: string): string {
  return [
    SECTION_START(concert.id),
    `**${concert.title}** (synced by Moomie from the website's [concerts.json](${sourceUrl}); edit the website, not this block)`,
    '',
    ...concertSummaryLines(concert, venues, siteUrl),
    SECTION_END,
  ].join('\n');
}

/** Replace this concert's managed block in an issue body, or append one. */
export function upsertManagedSection(body: string, concertId: string, section: string): string {
  const start = SECTION_START(concertId);
  const startAt = body.indexOf(start);
  if (startAt >= 0) {
    const endAt = body.indexOf(SECTION_END, startAt);
    if (endAt >= 0) return body.slice(0, startAt) + section + body.slice(endAt + SECTION_END.length);
  }
  const trimmed = body.trimEnd();
  return trimmed ? `${trimmed}\n\n${section}` : section;
}

export function renderPinnedSummary(concert: Concert, venues: Venues, siteUrl: string): string {
  return [
    `📌 **${concert.title}**`,
    ...concertSummaryLines(concert, venues, siteUrl),
    '',
    "-# Kept in sync by Moomie from the website. To change a detail, ask Moomie to update the website and everything else follows.",
  ].join('\n');
}

export interface IssueLike {
  number: number;
  title: string;
  body?: string | null;
}

/**
 * Find the Roadmap issue for a concert: an existing managed block wins,
 * otherwise a single issue whose text mentions one of the show dates as M/D
 * (how the Roadmap issues are written, e.g. "Thursday 4/1 and Saturday 4/3").
 */
export function matchRoadmapIssue(issues: IssueLike[], concertId: string, showDates: string[]): IssueLike | undefined {
  const marked = issues.find((i) => i.body?.includes(SECTION_START(concertId)));
  if (marked) return marked;
  const patterns = [...new Set(showDates)].map((d) => {
    const [yyyy, mm, dd] = d.split('-').map(Number);
    return { year: yyyy, re: new RegExp(`(?<![\\d/])${mm}/${dd}(?![\\d])`) };
  });
  const claimedByOther = (i: IssueLike) => /<!-- moomie:concert-sync id=/.test(i.body ?? '');
  // Roadmap text usually omits the year ("4/1"); when it does name years, one must match.
  const yearOk = (text: string, year: number) => {
    const years = text.match(/\b20\d{2}\b/g);
    return !years || years.includes(String(year));
  };
  const hits = issues.filter((i) => {
    if (claimedByOther(i)) return false;
    const text = `${i.title}\n${i.body ?? ''}`;
    return patterns.some((p) => p.re.test(text) && yearOk(text, p.year));
  });
  return hits.length === 1 ? hits[0] : undefined;
}

/** Compact, chat-friendly view of a concert (used by the get_concerts tool). */
export function describeConcert(concert: Concert, venues: Venues, siteUrl: string): Record<string, unknown> {
  const venue = venueFor(concert, venues);
  return {
    id: concert.id,
    title: concert.title,
    status: concert.status,
    category: concert.category,
    shows: parseShows(concert).map((s) => s.label),
    venue: venue?.name,
    address: venue ? formatVenue(venue) : undefined,
    tickets: concert.ticketsUrl ?? concert.pricing,
    program_url: concert.programUrl ? absoluteUrl(concert.programUrl, siteUrl) : undefined,
    recordings_url: concert.recordingsUrl,
    description: concert.description,
    program: concert.program?.map((p) => `${p.composer}: ${p.pieces.join(', ')}`),
  };
}

export interface ScheduledEventLike {
  id: string;
  /** Local (Pacific) date of the event's start. */
  date: string;
}

/**
 * Pair each show with an existing Discord scheduled event: a previously linked
 * event first, then one on the show's old date (before this change), then one
 * on its new date. Each Discord event is used at most once.
 */
export function matchEventsToShows(events: ScheduledEventLike[], shows: Show[], previousShows: Show[], linkedIds: (string | null | undefined)[]): (string | undefined)[] {
  const used = new Set<string>();
  // Date matches must be unambiguous: a rehearsal on concert day shouldn't get edited.
  const take = (pred: (e: ScheduledEventLike) => boolean) => {
    const hits = events.filter((e) => !used.has(e.id) && pred(e));
    if (hits.length !== 1) return undefined;
    used.add(hits[0].id);
    return hits[0].id;
  };
  return shows.map((show, i) => {
    const linked = linkedIds[i];
    return (linked ? take((e) => e.id === linked) : undefined)
      ?? (previousShows[i] ? take((e) => e.date === previousShows[i].date) : undefined)
      ?? take((e) => e.date === show.date);
  });
}

export interface TrackerEventLike {
  id: number;
  date: string | null;
  end_date: string | null;
  channel_id: string | null;
  archived: number;
}

/** The tracker event (performance channel) whose date range covers one of the show dates. */
export function matchTrackerEvent<T extends TrackerEventLike>(events: T[], showDates: string[]): T | undefined {
  const candidates = events.filter((e) => e.channel_id && !e.archived && e.date
    && showDates.some((d) => d >= e.date! && d <= (e.end_date ?? e.date!)));
  const span = (e: T) => Date.parse(e.end_date ?? e.date!) - Date.parse(e.date!);
  return candidates.sort((a, b) => span(a) - span(b))[0];
}
