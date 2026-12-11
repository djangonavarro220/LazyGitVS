import * as cp from 'child_process';

export type CommitGitFailure = Error & { code?: number | string };

export const C_LOCALE_ENV: Readonly<Record<string, string>> = Object.freeze({
  LANG: 'C',
  LC_ALL: 'C',
  LC_MESSAGES: 'C',
});

/** Standard non-interactive C-locale environment for commit history rebase steps. */
export function commitRebaseEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, GIT_EDITOR: 'true', ...C_LOCALE_ENV };
}

/** Runs Git via execFile with argv arrays and preserves numeric exit codes for preflight callers. */
export function runCommitGit(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  maxBuffer = 16 * 1024 * 1024,
): Promise<string> {
  return new Promise((resolve, reject) => {
    cp.execFile('git', args, { cwd, encoding: 'utf8', maxBuffer, env }, (error, stdout, stderr) => {
      if (error) {
        const failure = new Error((stderr || stdout || error.message).trim()) as CommitGitFailure;
        failure.code = (error as CommitGitFailure).code ?? undefined;
        reject(failure);
        return;
      }
      resolve(String(stdout ?? ''));
    });
  });
}

/** Returns the attached local branch name, or undefined when HEAD is detached. */
export async function readCurrentAttachedBranch(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  try {
    const ref = (await runCommitGit(cwd, ['symbolic-ref', '--quiet', 'HEAD'], env)).trim();
    return ref.startsWith('refs/heads/') ? ref.slice(11) : undefined;
  } catch (error) {
    if ((error as CommitGitFailure).code === 1) return undefined;
    throw error;
  }
}

/** Checks whether ancestor is reachable from HEAD. */
export async function isCommitReachableFromHead(cwd: string, ancestor: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    await runCommitGit(cwd, ['merge-base', '--is-ancestor', ancestor, 'HEAD'], env);
    return true;
  } catch (error) {
    if ((error as CommitGitFailure).code === 1) return false;
    throw error;
  }
}

/** Returns whether Git commit signing is explicitly enabled for this repository. */
export async function isGpgSigningEnabled(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    return (await runCommitGit(cwd, ['config', '--bool', '--get', 'commit.gpgSign'], env)).trim().toLowerCase() === 'true';
  } catch (error) {
    if ((error as CommitGitFailure).code === 1) return false;
    throw error;
  }
}

/** Reads `[commitHash, ...parentHashes]` for a commit via rev-list. */
export async function readCommitParents(cwd: string, hash: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  return (await runCommitGit(cwd, ['rev-list', '--parents', '-n', '1', hash], env)).trim().split(/\s+/).filter(Boolean);
}

/** Checks whether the worktree has any staged, unstaged, or untracked modifications. */
export async function isWorkingTreeDirty(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const status = await runCommitGit(cwd, ['status', '--porcelain=v1', '--untracked-files=all'], env);
  return status.trim().length > 0;
}

/** Resolves a ref or short hash to a full commit SHA, or throws if invalid/missing. */
export async function resolveVerifiedCommit(cwd: string, ref: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return (await runCommitGit(cwd, ['rev-parse', '--verify', `${ref}^{commit}`], env)).trim();
}
