import { GITHUB_OWNER, PLANNING_PROJECT_NUMBER, ROADMAP_REPO } from '../../config.js';
import { getOctokit } from '../coding/github-client.js';
import type { PlanningItem } from './summary.js';

export interface PlanningBoard {
  title: string;
  url: string;
  items: PlanningItem[];
  /** Items whose issue the GitHub App can't read (repo not installed). */
  hidden: number;
  fetchedAt: number;
}

const CACHE_TTL = 60_000;
let cached: PlanningBoard | undefined;
let inFlight: Promise<PlanningBoard> | undefined;

const QUERY = `
  query($org: String!, $number: Int!, $cursor: String) {
    organization(login: $org) {
      projectV2(number: $number) {
        title
        url
        items(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            isArchived
            status: fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
            content {
              __typename
              ... on Issue {
                number title url state
                repository { name }
                milestone { title dueOn }
                assignees(first: 10) { nodes { login } }
                issueFieldValues(first: 100) {
                  nodes {
                    __typename
                    ... on IssueFieldDateValue {
                      value
                      field { ... on IssueFieldDate { name } }
                    }
                    ... on IssueFieldSingleSelectValue {
                      name
                      field { ... on IssueFieldSingleSelect { name } }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

interface IssueFieldValue {
  __typename: string;
  field?: { name?: string } | null;
  value?: string;
  name?: string;
}

export function readPlanningIssueFields(
  fields: (IssueFieldValue | null)[] = [],
): Pick<PlanningItem, 'team' | 'start' | 'due'> {
  const result: Pick<PlanningItem, 'team' | 'start' | 'due'> = { team: null, start: null, due: null };
  for (const field of fields) {
    if (field?.__typename === 'IssueFieldDateValue') {
      if (field.field?.name === 'Start date') result.start = field.value ?? null;
      if (field.field?.name === 'Target date') result.due = field.value ?? null;
    }
    if (field?.__typename === 'IssueFieldSingleSelectValue' && field.field?.name === 'Team') {
      result.team = field.name ?? null;
    }
  }
  return result;
}

interface ItemNode {
  isArchived: boolean;
  status: { name?: string } | null;
  content: {
    __typename: string;
    number?: number;
    title?: string;
    url?: string;
    state?: string;
    repository?: { name: string };
    milestone?: { title: string; dueOn: string | null } | null;
    assignees?: { nodes: { login: string }[] };
    issueFieldValues?: { nodes: (IssueFieldValue | null)[] | null } | null;
  } | null;
}

interface QueryResult {
  organization: {
    projectV2: {
      title: string;
      url: string;
      items: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: (ItemNode | null)[] };
    } | null;
  } | null;
}

export function isPlanningBoardEnabled(): boolean {
  return Number(PLANNING_PROJECT_NUMBER) > 0;
}

async function fetchPlanningBoard(): Promise<PlanningBoard> {
  const number = Number(PLANNING_PROJECT_NUMBER);
  if (!(number > 0)) throw new Error('PLANNING_PROJECT_NUMBER is not set');
  const octokit = getOctokit();
  const items: PlanningItem[] = [];
  let hidden = 0;
  let title = '';
  let url = '';
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const data: QueryResult = await octokit.graphql<QueryResult>(QUERY, { org: GITHUB_OWNER, number, cursor });
    const project = data.organization?.projectV2;
    if (!project) throw new Error(`Org project #${number} not found or not readable by the GitHub App`);
    title = project.title;
    url = project.url;
    for (const node of project.items.nodes) {
      if (!node || node.isArchived) continue;
      const issue = node.content;
      if (!issue) {
        hidden++;
        continue;
      }
      if (issue.__typename !== 'Issue' || issue.number === undefined) continue;
      // The concert's Roadmap issue is the parent of its deliverables, not a deliverable.
      if (issue.repository?.name === ROADMAP_REPO) continue;
      items.push({
        number: issue.number,
        title: issue.title ?? '',
        url: issue.url ?? '',
        repo: issue.repository?.name ?? '',
        open: issue.state === 'OPEN',
        status: node.status?.name ?? null,
        ...readPlanningIssueFields(issue.issueFieldValues?.nodes ?? undefined),
        milestone: issue.milestone?.title ?? null,
        milestoneDue: issue.milestone?.dueOn?.slice(0, 10) ?? null,
        assignees: issue.assignees?.nodes.map((a) => a.login) ?? [],
      });
    }
    if (!project.items.pageInfo.hasNextPage) break;
    cursor = project.items.pageInfo.endCursor;
  }
  return { title, url, items, hidden, fetchedAt: Date.now() };
}

/** Read the Concert Planning board. Cached for a minute unless `fresh`. */
export async function getPlanningBoard(opts: { fresh?: boolean } = {}): Promise<PlanningBoard> {
  if (!opts.fresh && cached && Date.now() - cached.fetchedAt < CACHE_TTL) return cached;
  inFlight ??= fetchPlanningBoard().then((board) => {
    cached = board;
    return board;
  }).finally(() => {
    inFlight = undefined;
  });
  return inFlight;
}

export const PLANNING_READ_ERROR = "I couldn't read the Concert Planning board on GitHub. An admin may need to give the Moomie GitHub App "
  + '**Organization projects: Read** and access to the `planning` repo.';
