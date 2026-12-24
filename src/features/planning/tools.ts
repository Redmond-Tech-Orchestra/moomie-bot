import { tool, type Tool } from 'ai';
import { z } from 'zod';
import { localDate } from '../org-knowledge/concerts.js';
import { getPlanningBoard, isPlanningBoardEnabled } from './board.js';
import {
  dueLabel, isDone, matchConcert, planningConcerts, summarizePlanning, UPCOMING_DAYS, type PlanningItem,
} from './summary.js';

const LIST_LIMIT = 25;

function describe(item: PlanningItem, today: string) {
  return {
    number: item.number,
    title: item.title,
    url: item.url,
    concert: item.milestone,
    team: item.team,
    assignees: item.assignees,
    status: item.status,
    start: item.start,
    due: item.due,
    when: dueLabel(item, today),
  };
}

export function buildPlanningTools(): Record<string, Tool> {
  if (!isPlanningBoardEnabled()) return {};
  return {
    get_planning_board: tool({
      description: 'Read the Concert Planning GitHub board: the concert deliverables (one GitHub issue each in the planning repo) with team, assignees, start and due dates. Returns overdue, active, and upcoming deliverables, or searches all of them with `query`. Read-only.',
      inputSchema: z.object({
        concert: z.string().optional().describe('Concert milestone or part of its name, e.g. "Pathétique" or "2027-04". Omit for all concerts.'),
        query: z.string().optional().describe('Search deliverable titles, teams, and assignees, including later and finished ones.'),
        upcoming_days: z.number().int().min(1).max(90).optional().describe(`Upcoming window in days. Defaults to ${UPCOMING_DAYS}.`),
      }),
      execute: async ({ concert, query, upcoming_days }) => {
        try {
          const board = await getPlanningBoard();
          const today = localDate(new Date());
          const concerts = planningConcerts(board.items);
          const milestone = concert ? matchConcert(concert, concerts) : undefined;
          if (concert && !milestone) {
            return JSON.stringify({ error: `No single open concert matches "${concert}".`, concerts });
          }
          const base = { board: board.title, url: board.url, today, concerts, concert: milestone, hidden_items: board.hidden || undefined };
          if (query?.trim()) {
            const words = query.toLowerCase().split(/\s+/).filter(Boolean);
            const matches = board.items.filter((item) => (!milestone || item.milestone === milestone)
              && words.every((w) => [item.title, item.team, ...item.assignees].join(' ').toLowerCase().includes(w)));
            return JSON.stringify({
              ...base,
              matches: matches.slice(0, LIST_LIMIT).map((item) => ({ ...describe(item, today), done: isDone(item) })),
              truncated: matches.length > LIST_LIMIT || undefined,
            });
          }
          const summary = summarizePlanning(board.items, today, { concert: milestone, upcomingDays: upcoming_days });
          return JSON.stringify({
            ...base,
            overdue: summary.overdue.slice(0, LIST_LIMIT).map((item) => describe(item, today)),
            active: summary.active.slice(0, LIST_LIMIT).map((item) => describe(item, today)),
            upcoming: summary.upcoming.slice(0, LIST_LIMIT).map((item) => describe(item, today)),
            later_count: summary.later,
          });
        } catch (err) {
          return JSON.stringify({ error: `Could not read the Concert Planning board: ${err instanceof Error ? err.message : String(err)}` });
        }
      },
    }),
  };
}
