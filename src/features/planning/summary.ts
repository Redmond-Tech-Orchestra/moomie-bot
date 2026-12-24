/**
 * Pure helpers for the Concert Planning org Project: grouping deliverables into
 * overdue, active, and upcoming, and rendering the Discord card. I/O-free so it
 * can be unit tested.
 */

export interface PlanningItem {
  number: number;
  title: string;
  url: string;
  repo: string;
  open: boolean;
  status: string | null;
  team: string | null;
  /** YYYY-MM-DD */
  start: string | null;
  /** YYYY-MM-DD */
  due: string | null;
  /** Concert milestone title, e.g. "2027-04 Pathétique". */
  milestone: string | null;
  /** Milestone due date (the show date), YYYY-MM-DD. */
  milestoneDue: string | null;
  assignees: string[];
}

export interface PlanningSummary {
  overdue: PlanningItem[];
  active: PlanningItem[];
  upcoming: PlanningItem[];
  /** Open items starting and due after the upcoming window, or with no dates. */
  later: number;
}

export interface PlanningCard {
  title: string;
  description: string;
  url: string;
  color: number;
}

export const UPCOMING_DAYS = 14;
const SECTION_LIMIT = 8;
const DESCRIPTION_MAX = 4096;

const normalize = (value: string | null | undefined) => (value ?? '').normalize('NFKD').replace(/\p{M}/gu, '')
  .toLowerCase().replace(/\s+/g, ' ').trim();

export const isDone = (item: PlanningItem) => !item.open || normalize(item.status) === 'done';
export const isInProgress = (item: PlanningItem) => normalize(item.status) === 'in progress';

export function addDays(date: string, days: number): string {
  const ms = Date.parse(`${date}T00:00:00Z`) + days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Concert milestones that still have open deliverables, ordered by show date. */
export function planningConcerts(items: PlanningItem[]): string[] {
  const due = new Map<string, string>();
  for (const item of items) {
    if (!item.milestone || isDone(item)) continue;
    due.set(item.milestone, item.milestoneDue ?? due.get(item.milestone) ?? '9999-12-31');
  }
  return [...due.entries()].sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0])).map(([title]) => title);
}

/**
 * Resolve free text ("pathetique", "2027-04") to a single concert milestone.
 * Exact matches win; otherwise the query must match exactly one milestone.
 */
export function matchConcert(query: string, concerts: string[]): string | undefined {
  const q = normalize(query);
  if (!q) return undefined;
  const exact = concerts.find((c) => normalize(c) === q);
  if (exact) return exact;
  const partial = concerts.filter((c) => normalize(c).includes(q));
  return partial.length === 1 ? partial[0] : undefined;
}

const byDue = (a: PlanningItem, b: PlanningItem) =>
  (a.due ?? '9999-12-31').localeCompare(b.due ?? '9999-12-31') || a.number - b.number;

/**
 * Group open deliverables. Overdue: due before today. Active: in progress, or
 * its Start date has arrived. Upcoming: starts or is due within the window.
 */
export function summarizePlanning(
  items: PlanningItem[],
  today: string,
  opts: { concert?: string; upcomingDays?: number } = {},
): PlanningSummary {
  const horizon = addDays(today, opts.upcomingDays ?? UPCOMING_DAYS);
  const summary: PlanningSummary = { overdue: [], active: [], upcoming: [], later: 0 };
  for (const item of items) {
    if (isDone(item) || (opts.concert && item.milestone !== opts.concert)) continue;
    if (item.due && item.due < today) summary.overdue.push(item);
    else if (isInProgress(item) || (item.start && item.start <= today)) summary.active.push(item);
    else if ((item.due && item.due <= horizon) || (item.start && item.start <= horizon)) summary.upcoming.push(item);
    else summary.later++;
  }
  summary.overdue.sort(byDue);
  summary.active.sort(byDue);
  summary.upcoming.sort(byDue);
  return summary;
}

const shortDate = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
const dateLabel = (date: string) => shortDate.format(new Date(`${date}T00:00:00Z`));
const plain = (text: string) => text.replace(/\s+/g, ' ').replace(/[\\`*_~|[\]<>@]/g, '\\$&');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function dueLabel(item: Pick<PlanningItem, 'due'>, today: string): string {
  if (!item.due) return 'no due date';
  const days = daysBetween(today, item.due);
  if (days < 0) return `due ${dateLabel(item.due)} (${plural(-days, 'day')} late)`;
  if (days === 0) return 'due today';
  if (days === 1) return 'due tomorrow';
  return `due ${dateLabel(item.due)} (in ${plural(days, 'day')})`;
}

function itemLine(item: PlanningItem, today: string, showConcert: boolean): string {
  const who = item.assignees.length ? item.assignees.map(plain).join(', ') : '**unassigned**';
  const parts = [
    `[#${item.number} ${plain(item.title)}](${item.url})`,
    item.team ? plain(item.team) : null,
    who,
    dueLabel(item, today),
    showConcert && item.milestone ? plain(item.milestone) : null,
  ].filter(Boolean);
  return `- ${parts.join(' · ')}`;
}

export function formatPlanningCard(summary: PlanningSummary, opts: {
  today: string;
  boardUrl: string;
  boardTitle: string;
  concert?: string;
  hidden?: number;
  upcomingDays?: number;
}): PlanningCard {
  const window = opts.upcomingDays ?? UPCOMING_DAYS;
  const sections: Array<[string, PlanningItem[]]> = [
    ['Overdue', summary.overdue],
    ['Active', summary.active],
    [`Upcoming (next ${window} days)`, summary.upcoming],
  ];
  const footer: string[] = [];
  if (summary.later) footer.push(`${plural(summary.later, 'more deliverable')} due later.`);
  if (opts.hidden) footer.push(`${plural(opts.hidden, 'item')} hidden because Moomie can't read that repo.`);
  footer.push(`Read-only from [${plain(opts.boardTitle)}](${opts.boardUrl}). Update deliverables in GitHub.`);
  const tail = `\n\n${footer.join('\n')}`;

  let description = '';
  if (sections.every(([, list]) => list.length === 0)) {
    description = `Nothing overdue, active, or due in the next ${window} days.`;
  }
  for (const [label, list] of sections) {
    if (!list.length) continue;
    const block = [`**${label}: ${list.length}**`];
    let omitted = Math.max(0, list.length - SECTION_LIMIT);
    for (const item of list.slice(0, SECTION_LIMIT)) {
      const line = itemLine(item, opts.today, !opts.concert);
      // Leave room for this section's "...and N more" line and the footer.
      const length = description.length + 2 + [...block, line].join('\n').length + tail.length + 40;
      if (length > DESCRIPTION_MAX) omitted++;
      else block.push(line);
    }
    if (omitted > 0) block.push(`- ...and ${omitted} more on the board`);
    description += `${description ? '\n\n' : ''}${block.join('\n')}`;
  }

  const color = summary.overdue.length ? 0xd73a49 : summary.active.length ? 0xdbab09 : 0x2da44e;
  return {
    title: `Concert planning: ${opts.concert ?? 'all concerts'}`.slice(0, 256),
    description: description + tail,
    url: opts.boardUrl,
    color,
  };
}
