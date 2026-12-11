const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  C_LOCALE_ENV,
  commitRebaseEnv,
  isCommitReachableFromHead,
  isGpgSigningEnabled,
  isWorkingTreeDirty,
  readCommitParents,
  readCurrentAttachedBranch,
  resolveVerifiedCommit,
  runCommitGit,
} = require('../out/commitGitHelpers');

function git(cwd, ...args) {
  return cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function withTempRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lgvs-commit-helpers-'));
  try {
    git(dir, 'init', '-b', 'main');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test User');
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => {
  const env = commitRebaseEnv({ PATH: process.env.PATH });
  assert.strictEqual(env.GIT_EDITOR, 'true');
  assert.strictEqual(env.LANG, C_LOCALE_ENV.LANG);
  assert.strictEqual(env.LC_ALL, C_LOCALE_ENV.LC_ALL);

  await withTempRepo(async dir => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    assert.strictEqual(await isWorkingTreeDirty(dir), true);
    git(dir, 'add', 'a.txt');
    assert.strictEqual(await isWorkingTreeDirty(dir), true);
    git(dir, 'commit', '-m', 'root');
    assert.strictEqual(await isWorkingTreeDirty(dir), false);

    const rootSha = await resolveVerifiedCommit(dir, 'HEAD');
    assert.match(rootSha, /^[0-9a-f]{40}$/);
    assert.deepStrictEqual(await readCommitParents(dir, rootSha), [rootSha]);
    assert.strictEqual(await readCurrentAttachedBranch(dir), 'main');

    git(dir, 'checkout', '-b', 'feat/nested-branch');
    assert.strictEqual(await readCurrentAttachedBranch(dir), 'feat/nested-branch');

    fs.writeFileSync(path.join(dir, 'b.txt'), 'two\n');
    git(dir, 'add', 'b.txt');
    git(dir, 'commit', '-m', 'second');
    const secondSha = await resolveVerifiedCommit(dir, 'HEAD');
    assert.deepStrictEqual(await readCommitParents(dir, secondSha), [secondSha, rootSha]);
    assert.strictEqual(await isCommitReachableFromHead(dir, rootSha), true);

    git(dir, 'checkout', '-b', 'side', rootSha);
    fs.writeFileSync(path.join(dir, 'side.txt'), 'side\n');
    git(dir, 'add', 'side.txt');
    git(dir, 'commit', '-m', 'side commit');
    const sideSha = await resolveVerifiedCommit(dir, 'HEAD');

    git(dir, 'checkout', 'feat/nested-branch');
    assert.strictEqual(await isCommitReachableFromHead(dir, sideSha), false);

    assert.strictEqual(await isGpgSigningEnabled(dir), false);
    git(dir, 'config', 'commit.gpgSign', 'true');
    assert.strictEqual(await isGpgSigningEnabled(dir), true);
    git(dir, 'config', 'commit.gpgSign', 'false');

    git(dir, 'checkout', '--detach', secondSha);
    assert.strictEqual(await readCurrentAttachedBranch(dir), undefined);

    await assert.rejects(() => resolveVerifiedCommit(dir, 'nonexistent-ref-xyz'));
    await assert.rejects(() => runCommitGit(dir, ['rev-parse', '--verify', 'definitely-missing-ref']));
  });

  console.log('commitGitHelpers tests passed');
})();
