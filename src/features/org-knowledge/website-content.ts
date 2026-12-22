import { tool, type Tool } from 'ai';
import { z } from 'zod';
import { getRepoFileText } from '../coding/github-client.js';
import { GITHUB_REPO, WEBSITE_CONTENT_DIR, WEBSITE_URL } from '../../config.js';
import { describeConcert, parseShows, type Concert, type Venues } from './concerts.js';

export interface ConcertContent {
  concerts: Concert[];
  venues: Venues;
}

const CACHE_MS = 5 * 60_000;
let cache: { at: number; content: ConcertContent } | undefined;

export const CONCERTS_PATH = `${WEBSITE_CONTENT_DIR}/concerts.json`;
export const VENUES_PATH = `${WEBSITE_CONTENT_DIR}/venues.json`;

/** Load concerts.json + venues.json from the website repo at `ref` (cached for the default branch). */
export async function loadConcertContent(ref?: string): Promise<ConcertContent> {
  if (!ref && cache && Date.now() - cache.at < CACHE_MS) return cache.content;
  const [concertsText, venuesText] = await Promise.all([
    getRepoFileText(GITHUB_REPO, CONCERTS_PATH, ref),
    getRepoFileText(GITHUB_REPO, VENUES_PATH, ref),
  ]);
  const content: ConcertContent = {
    concerts: concertsText ? JSON.parse(concertsText) as Concert[] : [],
    venues: venuesText ? JSON.parse(venuesText) as Venues : {},
  };
  if (!ref) cache = { at: Date.now(), content };
  return content;
}

export function invalidateConcertCache(): void {
  cache = undefined;
}

export function buildOrgKnowledgeTools(): Record<string, Tool> {
  return {
    get_concerts: tool({
      description: "Look up concert details from the orchestra website, the source of truth for concerts: titles, show dates and times, venue name and address, tickets, program, recordings. Use for any question about when or where a concert is, or what's on the program.",
      inputSchema: z.object({
        query: z.string().optional().describe('Optional text to match against concert title, id, venue or month (e.g. "April", "Pathetique").'),
        include_past: z.boolean().optional().describe('Include past concerts. Defaults to false unless a query is given.'),
      }),
      execute: async ({ query, include_past }) => {
        try {
          const { concerts, venues } = await loadConcertContent();
          const q = query?.trim().toLowerCase();
          const includePast = include_past ?? !!q;
          const matches = concerts.filter((c) => {
            if (!includePast && c.status === 'past') return false;
            if (!q) return true;
            const described = describeConcert(c, venues, WEBSITE_URL);
            const haystack = [c.id, c.title, described.venue, described.address, ...parseShows(c).map((s) => s.label)].join(' ').toLowerCase();
            return q.split(/\s+/).every((word) => haystack.includes(word));
          });
          return JSON.stringify({
            source: `${WEBSITE_URL}/concerts (website repo ${CONCERTS_PATH})`,
            concerts: matches.slice(0, 15).map((c) => describeConcert(c, venues, WEBSITE_URL)),
            truncated: matches.length > 15 || undefined,
          });
        } catch (err) {
          return JSON.stringify({ error: `Could not read website concert content: ${err instanceof Error ? err.message : String(err)}` });
        }
      },
    }),
  };
}
