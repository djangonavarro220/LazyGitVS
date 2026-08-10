const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return { workspace: { workspaceFolders: [] }, window: {}, commands: {} };
  return originalLoad.call(this, request, parent, isMain);
};
const { branches, setActiveWorkspaceRoot } = require('../out/gitService');
Module._load = originalLoad;

function git(cwd, ...args) { return cp.execFileSync('git', args, { cwd, encoding: 'utf8' }).trim(); }

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lgvs-branch-classification-'));
  const repo = path.join(root, 'repo');
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(repo);
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.name', 'LGVS Test');
    git(repo, 'config', 'user.email', 'lgvs@example.test');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\n');
    git(repo, 'add', 'tracked.txt');
    git(repo, 'commit', '-qm', 'initial');
    const head = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'update-ref', 'refs/remotes/origin/remote-only', head);
    git(repo, 'worktree', 'add', '-q', '-b', 'worktree-branch', worktree);
    setActiveWorkspaceRoot(repo);
    const rows = await branches();
    assert(rows.some(row => row.kind === 'local' && row.name === git(repo, 'branch', '--show-current')), 'current local branch must stay local');
    assert(rows.some(row => row.kind === 'remote' && row.name === 'origin/remote-only'), 'full refs/remotes identity must produce a remote row');
    const remote = rows.find(row => row.name === 'origin/remote-only');
    assert(!rows.some(row => row.kind === 'local' && row.name === 'origin/remote-only'), 'remote refs must never be mislabeled local');
    assert(rows.some(row => row.kind === 'worktree' && row.name === 'worktree-branch'), 'real linked worktree must remain a worktree row');
    assert.equal(remote.label, 'origin/remote-only');
    console.log('branch classification tests passed');
  } finally {
    try { git(repo, 'worktree', 'remove', '--force', worktree); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
