import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';
import type { InstallationAccessTokenAuthentication } from '@octokit/auth-app';
import fs from 'node:fs';
import path from 'node:path';
import { GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_OWNER, GITHUB_REPO } from '../../config.js';

let octokitInstance: Octokit | null = null;

function getAppCredentials() {
  const privateKeyPath = process.env.GITHUB_APP_PRIVATE_KEY_PATH;
  if (!privateKeyPath) {
    throw new Error('Missing GITHUB_APP_PRIVATE_KEY_PATH');
  }
  const privateKey = fs.readFileSync(path.resolve(privateKeyPath), 'utf-8');
  return { appId: GITHUB_APP_ID, privateKey, installationId: Number(GITHUB_APP_INSTALLATION_ID) };
}

export function getOctokit(): Octokit {
  if (!octokitInstance) {
    const creds = getAppCredentials();
    octokitInstance = new Octokit({
      authStrategy: createAppAuth,
      auth: creds,
      request: {
        // Bound installation authentication as well as requests carrying a job signal.
        fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) => fetch(input, {
          ...init,
          signal: init?.signal
            ? AbortSignal.any([init.signal, AbortSignal.timeout(60_000)])
            : AbortSignal.timeout(60_000),
        }),
      },
    });
  }
  return octokitInstance;
}

/**
 * Generate a short-lived installation access token for git operations.
 * Tokens expire after ~1 hour.
 */
export async function getInstallationToken(signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const octokit = getOctokit();
  const auth = await octokit.auth({ type: 'installation' }) as InstallationAccessTokenAuthentication;
  signal?.throwIfAborted();
  return auth.token;
}

interface CreateIssueOptions {
  title: string;
  body: string;
}

export async function createIssue({ title, body }: CreateIssueOptions) {
  const octokit = getOctokit();
  const { data: issue } = await octokit.issues.create({
    owner: GITHUB_OWNER,
    repo: GITHUB_REPO,
    title,
    body,
    labels: ['moomie-bot'],
  });
  return issue;
}

export async function isOrgMember(username: string): Promise<boolean> {
  const octokit = getOctokit();
  try {
    await octokit.orgs.checkMembershipForUser({
      org: GITHUB_OWNER,
      username,
    });
    return true; // 204 = member, 302 = redirected (not a member)
  } catch {
    return false;
  }
}

interface PullRequestInfo {
  number: number;
  title: string;
  body: string;
  htmlUrl: string;
  headRef: string;
  baseRef: string;
  authorLogin: string;
  state: 'open' | 'closed';
}

/** Fetch metadata for a PR. Returns undefined if not found. */
export async function getPullRequest(repo: string, prNumber: number, signal?: AbortSignal): Promise<PullRequestInfo | undefined> {
  const octokit = getOctokit();
  try {
    const { data } = await octokit.pulls.get({ owner: GITHUB_OWNER, repo, pull_number: prNumber, request: { signal } });
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? '',
      htmlUrl: data.html_url,
      headRef: data.head.ref,
      baseRef: data.base.ref,
      authorLogin: data.user?.login ?? '',
      state: data.state as 'open' | 'closed',
    };
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

/** List inline review comments associated with a specific review. */
export async function listReviewComments(repo: string, prNumber: number, reviewId: number): Promise<{ path: string; line: number | null; body: string }[]> {
  const octokit = getOctokit();
  try {
    const { data } = await octokit.pulls.listCommentsForReview({
      owner: GITHUB_OWNER,
      repo,
      pull_number: prNumber,
      review_id: reviewId,
    });
    return data.map((c) => ({
      path: c.path,
      line: c.line ?? c.original_line ?? null,
      body: c.body ?? '',
    }));
  } catch {
    return [];
  }
}

/** Post a comment on a PR (uses the issues API since PR comments are issue comments). */
export async function commentOnPR(repo: string, prNumber: number, body: string): Promise<void> {
  const octokit = getOctokit();
  await octokit.issues.createComment({
    owner: GITHUB_OWNER,
    repo,
    issue_number: prNumber,
    body,
  });
}

/**
 * Create a comment on a PR and return its id, so it can later be edited in
 * place via {@link updateComment} (e.g. a live "working on it…" status comment).
 */
export async function createComment(repo: string, prNumber: number, body: string): Promise<number> {
  const octokit = getOctokit();
  const { data } = await octokit.issues.createComment({
    owner: GITHUB_OWNER,
    repo,
    issue_number: prNumber,
    body,
  });
  return data.id;
}

/** Edit an existing issue/PR comment in place. */
export async function updateComment(repo: string, commentId: number, body: string): Promise<void> {
  const octokit = getOctokit();
  await octokit.issues.updateComment({
    owner: GITHUB_OWNER,
    repo,
    comment_id: commentId,
    body,
  });
}

export interface PullRequestMergeability {
  state: 'open' | 'closed';
  merged: boolean;
  mergeable: boolean | null;
  /** GitHub's combined readiness signal: `clean`, `blocked`, `behind`, `dirty`, `unstable`, `unknown`. */
  mergeableState: string;
  headSha: string;
}

/** Fetch just the bits needed to decide if a PR is safe to merge. */
export async function getPullRequestMergeability(repo: string, prNumber: number): Promise<PullRequestMergeability | undefined> {
  const octokit = getOctokit();
  try {
    const { data } = await octokit.pulls.get({ owner: GITHUB_OWNER, repo, pull_number: prNumber });
    return {
      state: data.state as 'open' | 'closed',
      merged: data.merged,
      mergeable: data.mergeable,
      mergeableState: data.mergeable_state,
      headSha: data.head.sha,
    };
  } catch {
    return undefined;
  }
}

/** Submit an APPROVE review on a PR as the bot. */
export async function approvePullRequest(repo: string, prNumber: number, body: string): Promise<void> {
  const octokit = getOctokit();
  await octokit.pulls.createReview({
    owner: GITHUB_OWNER,
    repo,
    pull_number: prNumber,
    event: 'APPROVE',
    body,
  });
}

export interface MergeOptions {
  mergeMethod?: 'merge' | 'squash' | 'rebase';
  commitTitle?: string;
  commitMessage?: string;
}

/** Merge a PR. Returns the merge commit SHA on success. Throws on failure. */
export async function mergePullRequest(repo: string, prNumber: number, opts: MergeOptions = {}): Promise<string> {
  const octokit = getOctokit();
  const { data } = await octokit.pulls.merge({
    owner: GITHUB_OWNER,
    repo,
    pull_number: prNumber,
    merge_method: opts.mergeMethod ?? 'squash',
    commit_title: opts.commitTitle,
    commit_message: opts.commitMessage,
  });
  return data.sha;
}

/** Read a UTF-8 file from an org repo at `ref` (default branch when omitted). Undefined if missing. */
export async function getRepoFileText(repo: string, filePath: string, ref?: string): Promise<string | undefined> {
  const octokit = getOctokit();
  try {
    const { data } = await octokit.repos.getContent({ owner: GITHUB_OWNER, repo, path: filePath, ref });
    if (Array.isArray(data) || data.type !== 'file' || !('content' in data)) return undefined;
    return Buffer.from(data.content, 'base64').toString('utf-8');
  } catch (err) {
    if ((err as { status?: number }).status === 404) return undefined;
    throw err;
  }
}

/** First parent SHA of a commit (the pre-merge state for a merge/squash commit). */
export async function getCommitParentSha(repo: string, sha: string): Promise<string | undefined> {
  const octokit = getOctokit();
  const { data } = await octokit.repos.getCommit({ owner: GITHUB_OWNER, repo, ref: sha });
  return data.parents[0]?.sha;
}

/** File paths changed by a PR (first 300, which is plenty for content PRs). */
export async function listPullRequestFiles(repo: string, prNumber: number): Promise<string[]> {
  const octokit = getOctokit();
  const files = await octokit.paginate(octokit.pulls.listFiles, { owner: GITHUB_OWNER, repo, pull_number: prNumber, per_page: 100 });
  return files.map((f) => f.filename);
}

export interface RepoIssue {
  number: number;
  title: string;
  body: string | null;
  state: string;
  htmlUrl: string;
}

/** All issues (not PRs) in an org repo, open and closed. */
export async function listRepoIssues(repo: string): Promise<RepoIssue[]> {
  const octokit = getOctokit();
  const issues = await octokit.paginate(octokit.issues.listForRepo, { owner: GITHUB_OWNER, repo, state: 'all', per_page: 100 });
  return issues
    .filter((i) => !i.pull_request)
    .map((i) => ({ number: i.number, title: i.title, body: i.body ?? null, state: i.state, htmlUrl: i.html_url }));
}

export async function updateIssueBody(repo: string, issueNumber: number, body: string): Promise<void> {
  const octokit = getOctokit();
  await octokit.issues.update({ owner: GITHUB_OWNER, repo, issue_number: issueNumber, body });
}

/**
 * Set a DATE field on the org Project (v2) item for an issue. Returns false
 * when the issue isn't on that project or the field doesn't exist. Throws on
 * permission errors (needs the App's "Organization projects" permission).
 */
export async function setProjectIssueDate(repo: string, issueNumber: number, projectNumber: number, fieldName: string, date: string): Promise<boolean> {
  const octokit = getOctokit();
  const found = await octokit.graphql<{
    repository: { issue: { projectItems: { nodes: { id: string; project: { id: string; number: number; field: { id: string } | null } }[] } } | null };
  }>(`
    query($owner: String!, $repo: String!, $number: Int!, $field: String!) {
      repository(owner: $owner, name: $repo) {
        issue(number: $number) {
          projectItems(first: 20) {
            nodes { id project { id number field(name: $field) { ... on ProjectV2Field { id } } } }
          }
        }
      }
    }
  `, { owner: GITHUB_OWNER, repo, number: issueNumber, field: fieldName });
  const item = found.repository.issue?.projectItems.nodes.find((n) => n.project.number === projectNumber);
  if (!item?.project.field?.id) return false;
  await octokit.graphql(`
    mutation($project: ID!, $item: ID!, $field: ID!, $date: Date!) {
      updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { date: $date } }) {
        projectV2Item { id }
      }
    }
  `, { project: item.project.id, item: item.id, field: item.project.field.id, date });
  return true;
}


