import { commitRangeBounds, type CommitRangeSelection } from './commitCherryPick';
import {
  isCommitReachableFromHead,
  isWorkingTreeDirty,
  readCommitParents,
  readCurrentAttachedBranch,
  resolveVerifiedCommit,
} from './commitGitHelpers';
import { detectGitOperationState } from './gitOperationState';
import { rewriteSelectedPickTodo, runSelectedCommitRebase } from './commitRebaseTodo';

export const SQUASH_COMMIT_TITLE = 'Squash';
export const SQUASH_COMMIT_PROMPT = 'Are you sure you want to squash the selected commit(s) into the commit below?';

export type CommitSquashBlockReason = 'active-operation' | 'empty-selection' | 'invalid-selection' | 'dirty-worktree' | 'detached-head' | 'branch-mismatch' | 'unreachable' | 'merge-commit' | 'no-target' | 'target-mismatch' | 'drift';
export type CommitSquashOutcome =
  | { kind: 'success'; startIndex: number; hashes: string[] }
  | { kind: 'cancelled' }
  | { kind: 'blocked'; reason: CommitSquashBlockReason; message: string }
  | { kind: 'rebase-active'; message: string };

export type CommitSquashInput = {
  repoPath: string;
  visibleHashes: readonly string[];
  selectedIndex: number;
  range: CommitRangeSelection;
  viewBranch?: string;
  confirm: (title: string, prompt: string) => Promise<boolean>;
  onStart?: () => void;
};

type SelectedCommit = { todoHash: string; hash: string; parent?: string };
type PreparedSquash = { branch: string; head: string; startIndex: number; commits: SelectedCommit[]; targetTodoHash: string; target: string; base?: string; useRoot: boolean };
type Preflight = PreparedSquash | { kind: 'blocked'; reason: CommitSquashBlockReason; message: string };

function blocked(reason: CommitSquashBlockReason, message: string): Extract<CommitSquashOutcome, { kind: 'blocked' }> {
  return { kind: 'blocked', reason, message };
}

function selection(input: CommitSquashInput): { startIndex: number; hashes: string[]; targetTodoHash: string } | Extract<CommitSquashOutcome, { kind: 'blocked' }> {
  const [startIndex, endIndex] = commitRangeBounds(input.range, input.selectedIndex, input.visibleHashes.length);
  const hashes = endIndex >= startIndex ? input.visibleHashes.slice(startIndex, endIndex + 1).map(hash => hash.trim()) : [];
  if (!hashes.length) return blocked('empty-selection', 'LazyGitVS: no visible commit is selected to squash.');
  if (hashes.some(hash => !hash) || new Set(hashes).size !== hashes.length) return blocked('invalid-selection', 'LazyGitVS: selected commits must be distinct valid hashes.');
  const targetTodoHash = input.visibleHashes[endIndex + 1]?.trim();
  if (!targetTodoHash) return blocked('no-target', "LazyGitVS: There's no commit below to squash into.");
  return { startIndex, hashes, targetTodoHash };
}

async function preflight(input: CommitSquashInput): Promise<Preflight> {
  const selected = selection(input);
  if ('kind' in selected) return selected;
  const operation = detectGitOperationState(input.repoPath);
  if (operation) return blocked('active-operation', `LazyGitVS: cannot squash commits while ${operation.label}. Resolve it from Status first.`);
  if (await isWorkingTreeDirty(input.repoPath)) return blocked('dirty-worktree', 'LazyGitVS: Squash requires a clean working tree including staged, unstaged, and untracked changes; dirty-tree auto-stash is not supported.');
  const branch = await readCurrentAttachedBranch(input.repoPath);
  if (!branch) return blocked('detached-head', 'LazyGitVS: Squash requires an attached HEAD on the current local branch.');
  if (input.viewBranch && input.viewBranch !== branch) return blocked('branch-mismatch', `LazyGitVS: this Commits view is for ${input.viewBranch}, but HEAD is on ${branch}.`);
  const head = await resolveVerifiedCommit(input.repoPath, 'HEAD');
  const commits: SelectedCommit[] = [];
  for (const todoHash of selected.hashes) {
    const hash = await resolveVerifiedCommit(input.repoPath, todoHash);
    if (!await isCommitReachableFromHead(input.repoPath, hash)) return blocked('unreachable', `LazyGitVS: selected commit ${todoHash} is no longer reachable from HEAD.`);
    const parents = await readCommitParents(input.repoPath, hash);
    if (parents.length > 2) return blocked('merge-commit', 'LazyGitVS: Cannot squash or fixup a merge commit.');
    commits.push({ todoHash, hash, parent: parents[1] });
  }
  const target = await resolveVerifiedCommit(input.repoPath, selected.targetTodoHash);
  if (!await isCommitReachableFromHead(input.repoPath, target)) return blocked('unreachable', `LazyGitVS: commit below the selection ${selected.targetTodoHash} is no longer reachable from HEAD.`);
  const oldest = commits[commits.length - 1];
  if (oldest.parent !== target || commits.some((commit, index) => index + 1 < commits.length && commit.parent !== commits[index + 1].hash)) {
    return blocked('target-mismatch', 'LazyGitVS: selected commits must form one contiguous history above the commit below.');
  }
  const targetParents = await readCommitParents(input.repoPath, target);
  const base = targetParents[1];
  return { branch, head, startIndex: selected.startIndex, commits, targetTodoHash: selected.targetTodoHash, target, base, useRoot: !base };
}

function samePreparedSquash(initial: PreparedSquash, final: PreparedSquash): boolean {
  return initial.branch === final.branch && initial.head === final.head && initial.targetTodoHash === final.targetTodoHash && initial.target === final.target && initial.base === final.base && initial.useRoot === final.useRoot && initial.commits.length === final.commits.length && initial.commits.every((commit, index) => commit.hash === final.commits[index].hash && commit.todoHash === final.commits[index].todoHash && commit.parent === final.commits[index].parent);
}

export function rewriteSquashTodo(todo: string, hashes: readonly string[]): string {
  return rewriteSelectedPickTodo(todo, hashes, 'squash');
}

export async function squashSelectedCommits(input: CommitSquashInput): Promise<CommitSquashOutcome> {
  const initial = await preflight(input);
  if ('kind' in initial) return initial;
  if (!await input.confirm(SQUASH_COMMIT_TITLE, SQUASH_COMMIT_PROMPT)) return { kind: 'cancelled' };
  const final = await preflight(input);
  if ('kind' in final) return final;
  if (!samePreparedSquash(initial, final)) return blocked('drift', 'LazyGitVS: repository changed while confirmation was open; Squash was not started.');
  const hashes = initial.commits.map(commit => commit.todoHash);
  input.onStart?.();
  try {
    await runSelectedCommitRebase({ repoPath: input.repoPath, hashes, action: 'squash', base: initial.base, useRoot: initial.useRoot, temporaryDirectoryPrefix: 'lazygitvs-squash-' });
    return { kind: 'success', startIndex: initial.startIndex, hashes };
  } catch (error) {
    const activeOperation = detectGitOperationState(input.repoPath); if (activeOperation) return { kind: 'rebase-active', message: `LazyGitVS: Squash left ${activeOperation.label} active. Resolve, continue, skip, or abort it from Status.` };
    throw error;
  }
}
