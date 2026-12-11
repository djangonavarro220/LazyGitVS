const IGNORED_PATH_SEGMENTS = new Set([
  'node_modules',
  'out',
  'dist',
  'coverage',
  '.vscode-test',
  'dogfood-output',
  '.nyc_output',
]);

const IGNORED_FILE_SUFFIXES = ['.vsix', '.log', '.tmp', '.swp', '.swo'];

const RELEVANT_GIT_TOP_ENTRIES = new Set([
  'head',
  'index',
  'merge_head',
  'cherry_pick_head',
  'revert_head',
  'orig_head',
  'fetch_head',
  'bisect_start',
  'bisect_terms',
  'bisect_expected_rev',
  'packed-refs',
  'refs',
  'rebase-merge',
  'rebase-apply',
  'worktrees',
]);

/** Filters out build/test/internal Git churn so the workspace watcher only schedules meaningful refreshes. */
export function shouldTriggerWatcherRefresh(fsPath: string): boolean {
  if (!fsPath) return false;
  const segments = fsPath.replace(/\\/g, '/').toLowerCase().split('/').filter(Boolean);
  if (!segments.length) return false;

  const gitIndex = segments.lastIndexOf('.git');
  if (gitIndex >= 0) {
    const insideGit = segments.slice(gitIndex + 1);
    if (!insideGit.length) return true;
    if (!RELEVANT_GIT_TOP_ENTRIES.has(insideGit[0])) return false;
    return !insideGit[insideGit.length - 1].endsWith('.lock');
  }

  for (let i = 0; i < segments.length - 1; i++) {
    if (IGNORED_PATH_SEGMENTS.has(segments[i])) return false;
  }
  const base = segments[segments.length - 1];
  if (IGNORED_PATH_SEGMENTS.has(base)) return false;
  if (base.endsWith('~')) return false;
  return !IGNORED_FILE_SUFFIXES.some(suffix => base.endsWith(suffix));
}
