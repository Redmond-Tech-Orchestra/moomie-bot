import { getItemById, markItemDone, isClosedItemStatus } from './store.js';

/** Bare #123 references are ambiguous with GitHub issues and PRs. */
export function referencedTrackerItemIds(text: string): number[] {
  const prose = text.replace(/<!--[\s\S]*?-->|^```[\s\S]*?^```[^\n]*|^>.*$/gm, '');
  const ids = [...prose.matchAll(/\bitem[ \t]+`?#(\d+)\b/gi)]
    .map((match) => Number(match[1]))
    .filter((id) => Number.isSafeInteger(id) && id > 0);
  return [...new Set(ids)];
}

interface PullRequestEvent {
  action?: string;
  repository?: { owner?: { login?: string }; default_branch?: string };
  pull_request?: { merged?: boolean; base?: { ref?: string }; title?: string; body?: string | null };
}

export function resolveMergedTrackerItems(payload: PullRequestEvent, owner: string): number[] {
  const pr = payload.pull_request;
  const repo = payload.repository;
  if (payload.action !== 'closed' || pr?.merged !== true ||
      repo?.owner?.login?.toLowerCase() !== owner.toLowerCase() ||
      !repo.default_branch || pr.base?.ref !== repo.default_branch) return [];

  const closed: number[] = [];
  for (const id of referencedTrackerItemIds(`${pr.title ?? ''}\n${pr.body ?? ''}`)) {
    const item = getItemById(id);
    if (!item || isClosedItemStatus(item.status)) continue;
    markItemDone(id);
    closed.push(id);
  }
  return closed;
}
