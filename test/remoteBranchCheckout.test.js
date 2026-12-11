const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const extensionSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8');
const remoteSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'remoteBranchCheckout.ts'), 'utf8');
const {
  AUTOSTASH_PROMPT,
  AUTOSTASH_TITLE,
  branchIdentityIndex,
  remoteCheckoutMenu,
  runRemoteBranchCheckout,
  runRemoteBranchCheckoutController,
  strippedRemoteBranchName,
} = require('../out/remoteBranchCheckout');

function sh(command, cwd) {
  return cp.execFileSync(command[0], command.slice(1), {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
function git(cwd, ...args) { return sh(['git', ...args], cwd); }
function runGit(calls) {
  return (args, cwd) => new Promise((resolve, reject) => {
    calls.push([...args]);
    cp.execFile('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error((stderr || stdout || error.message).trim()));
      else resolve(stdout);
    });
  });
}
function fixture(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `lgvs-remote-${name}-`));
  const repo = path.join(root, 'repo');
  const bare = path.join(root, 'origin.git');
  fs.mkdirSync(repo);
  try {
    git(repo, 'init');
    git(repo, 'config', 'user.email', 'lgvs@example.test');
    git(repo, 'config', 'user.name', 'LazyGitVS Test');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'base1\nbase2\nbase3\n');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-m', 'base');
    git(repo, 'branch', 'feature');
    git(repo, 'checkout', '-b', 'origin-work');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'feature1\nbase2\nbase3\n');
    git(repo, 'commit', '-am', 'feature');
    git(repo, 'init', '--bare', bare);
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'push', 'origin', 'origin-work:feature');
    git(repo, 'fetch', 'origin');
    git(repo, 'checkout', 'master');
    git(repo, 'branch', '-D', 'feature');
    return { root, repo, bare };
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
function localBranches(repo) {
  return git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').trim().split('\n').filter(Boolean);
}
function cleanup(fixtureRoot) { fs.rmSync(fixtureRoot, { recursive: true, force: true }); }
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

assert.equal(strippedRemoteBranchName('origin/feature'), 'feature');
assert.deepEqual(remoteCheckoutMenu('origin/feature'), {
  title: 'Checkout origin/feature',
  prompt: 'How would you like to check out this branch?',
  items: [
    { label: 'New local branch', detail: 'Checkout the remote branch as a local branch, tracking the remote branch.', mode: 'tracking' },
    { label: 'Detached head', detail: 'Checkout the remote branch as a detached head, which can be useful if you just want to test the branch but not work on it yourself. You can still create a local branch from it later.', mode: 'detached' },
  ],
});
assert.equal(AUTOSTASH_TITLE, 'Autostash?');
assert.equal(AUTOSTASH_PROMPT, 'You must stash and pop your changes to bring them across. Do this automatically? (enter/esc)');
assert.equal(branchIdentityIndex([{ kind: 'worktree', name: 'other' }, { kind: 'local', name: 'feature' }], { kind: 'local', name: 'feature' }), 1, 'worktree rows must not shift identity-based selection');
assert(extensionSource.includes('runRemoteBranchCheckoutController'), 'Branches must delegate remote checkout to the focused remote checkout seam');
assert(extensionSource.includes("const locale = { LC_ALL: 'C', LANG: 'C', LC_MESSAGES: 'C' }") && extensionSource.includes('git(args, cwd, locale)'), 'Remote checkout errors must use a stable English Git locale for overwrite detection');
assert(extensionSource.includes('selectionEpoch: this.selectionEpoch') && remoteSource.includes('HEAD changed while choosing a remote branch action'), 'Remote actions must freeze and revalidate repository, HEAD, and selection before mutation');
assert(extensionSource.includes('getActiveRepository: getActiveWorkspaceRoot') && remoteSource.includes('const getLocalBranches = async () =>'), 'Remote actions must keep the captured repository and re-query local branches after async UI');
assert(remoteSource.includes('const liveBranches = await options.refreshBranchesStrict(options.loadBranches)') && extensionSource.includes('refreshBranchesStrict: loadBranches => this.refreshBranchesStrict(loadBranches)'), 'Production remote checkout must use the strict branch-refresh seam before publishing');
assert(remoteSource.includes('if (options.publishBranchesAndSelect(liveBranches, identity) < 0)'), 'Remote strict refresh must fail closed when the target identity is missing');
assert(extensionSource.includes('finally { if (this.ownsModeStatus) await this.focusPanel(this.activeViewPanel()).catch(() => undefined); }') && extensionSource.includes('await this.restorePanelFocusAfterModal(viewPanel, () => this.ownsModeStatus);') && !remoteSource.includes('restorePanelFocusAfterModal'), 'Direct and Help command boundaries must restore focus only while LGVS retains ownership');
assert(!remoteSource.includes('tooltip: item.tooltip') && remoteSource.includes('detail: item.detail'), 'Remote checkout QuickPick must use stable detail text, never the proposed QuickPickItem.tooltip API');
assert(remoteSource.includes("showWarningMessage(title, { modal: true, detail: prompt }, 'Yes')"), 'Autostash must render its short title as the primary modal text and the long prompt as detail');
assert(extensionSource.includes("remoteBranchAction: 'checkout'") && extensionSource.includes("remoteBranchAction: 'new'"), 'Remote Space and n must use distinct remote-aware routes');
assert(extensionSource.includes('if (!item.remoteBranchAction) await this.refresh(false);'), 'Remote checkout must own its single refresh path so cancellation does not refresh twice');
assert(extensionSource.includes('if (!this.activeModalDepth) await this.focusPanel(\'status\', undefined, true);'), 'Repository switches during an open modal/QuickPick must not steal focus to Status before user confirmation');


test('remote-only detached checkout uses the explicit detached route', async () => {
  const fixtureRoot = fixture('detached');
  try {
    const calls = [];
    let chosenMenu;
    let refreshes = 0;
    let selected;
    const result = await runRemoteBranchCheckout({
      action: 'checkout', remoteRef: 'origin/feature', cwd: fixtureRoot.repo,
      localBranches: localBranches(fixtureRoot.repo), runGit: runGit(calls),
      ui: {
        chooseCheckoutMode: async menu => { chosenMenu = menu; return 'detached'; },
        confirmAutostash: async () => false,
        promptBranchName: async () => undefined,
      },
      refreshAndSelect: async identity => { refreshes++; selected = identity; },
    });
    assert.equal(result, true);
    assert.equal(chosenMenu.title, 'Checkout origin/feature');
    assert.deepEqual(calls.filter(args => args[0] === 'checkout'), [['checkout', 'origin/feature']]);
    assert.equal(git(fixtureRoot.repo, 'branch', '--show-current').trim(), '');
    assert(!localBranches(fixtureRoot.repo).includes('feature'));
    assert.deepEqual(selected, { kind: 'remote', name: 'origin/feature' });
    assert.equal(refreshes, 1);
  } finally { cleanup(fixtureRoot.root); }
});

test('remote-only tracking checkout creates upstream then checks out by identity', async () => {
  const fixtureRoot = fixture('tracking');
  try {
    const calls = [];
    let selected, branchRefreshes = 0;
    const result = await runRemoteBranchCheckout({
      action: 'checkout', remoteRef: 'origin/feature', cwd: fixtureRoot.repo,
      localBranches: localBranches(fixtureRoot.repo), runGit: runGit(calls),
      ui: { chooseCheckoutMode: async () => 'tracking', confirmAutostash: async () => false, promptBranchName: async () => undefined },
      refreshBranches: async () => { branchRefreshes++; },
      refreshAndSelect: async identity => { selected = identity; },
    });
    assert.equal(result, true);
    const trackIndex = calls.findIndex(args => args.join('\0') === 'branch\0--track\0feature\0origin/feature');
    const checkoutIndex = calls.findIndex(args => args.join('\0') === 'checkout\0feature');
    assert(trackIndex >= 0 && checkoutIndex > trackIndex, 'track must precede checkout');
    assert.equal(git(fixtureRoot.repo, 'branch', '--show-current').trim(), 'feature');
    assert.equal(git(fixtureRoot.repo, 'rev-parse', '--abbrev-ref', 'feature@{upstream}').trim(), 'origin/feature');
    assert.deepEqual(selected, { kind: 'local', name: 'feature' });
    assert.equal(branchRefreshes, 1, 'tracking ref must be synchronously refreshed before checkout');
  } finally { cleanup(fixtureRoot.root); }
});

test('dirty tracking checkout creates tracking branch, then autostashes only after checkout conflict', async () => {
  const fixtureRoot = fixture('dirty-tracking');
  try {
    fs.writeFileSync(path.join(fixtureRoot.repo, 'a.txt'), 'base1\nbase2\ndirty3\n');
    const calls = [];
    let refreshes = 0, branchRefreshes = 0;
    const result = await runRemoteBranchCheckout({
      action: 'checkout', remoteRef: 'origin/feature', cwd: fixtureRoot.repo,
      localBranches: localBranches(fixtureRoot.repo), runGit: runGit(calls),
      ui: { chooseCheckoutMode: async () => 'tracking', confirmAutostash: async () => true, promptBranchName: async () => undefined },
      refreshBranches: async () => { branchRefreshes++; },
      refreshAndSelect: async () => { refreshes++; },
    });
    assert.equal(result, true);
    assert.equal(git(fixtureRoot.repo, 'branch', '--show-current').trim(), 'feature');
    assert.equal(git(fixtureRoot.repo, 'rev-parse', '--abbrev-ref', 'feature@{upstream}').trim(), 'origin/feature');
    assert.equal(fs.readFileSync(path.join(fixtureRoot.repo, 'a.txt'), 'utf8'), 'feature1\nbase2\ndirty3\n');
    assert.equal(git(fixtureRoot.repo, 'stash', 'list').trim(), '');
    assert.equal(refreshes, 1);
    assert.equal(branchRefreshes, 1);
    assert.deepEqual(calls.filter(args => args[0] === 'stash' || args[0] === 'branch' || args[0] === 'checkout'), [
      ['branch', '--track', 'feature', 'origin/feature'],
      ['checkout', 'feature'],
      ['stash', 'push', '-m', 'Auto-stashing changes for checking out feature'],
      ['checkout', 'feature'],
      ['stash', 'pop', 'refs/stash@{0}'],
    ]);

    git(fixtureRoot.repo, 'restore', '--source=HEAD', '--', 'a.txt');
    git(fixtureRoot.repo, 'checkout', 'master');
    git(fixtureRoot.repo, 'branch', '-D', 'feature');
    fs.writeFileSync(path.join(fixtureRoot.repo, 'a.txt'), 'base1\nbase2\ndirty3\n');
    const cancelledCalls = [];
    const cancelled = await runRemoteBranchCheckout({
      action: 'checkout', remoteRef: 'origin/feature', cwd: fixtureRoot.repo,
      localBranches: localBranches(fixtureRoot.repo), runGit: runGit(cancelledCalls),
      ui: { chooseCheckoutMode: async () => 'tracking', confirmAutostash: async () => false, promptBranchName: async () => undefined },
      refreshBranches: async () => { branchRefreshes++; },
      refreshAndSelect: async () => { refreshes++; },
    });
    assert.equal(cancelled, false);
    assert.equal(git(fixtureRoot.repo, 'branch', '--show-current').trim(), 'master');
    assert(localBranches(fixtureRoot.repo).includes('feature'), 'upstream creates the tracking ref before checkout and leaves it when Autostash is cancelled');
    assert.equal(git(fixtureRoot.repo, 'stash', 'list').trim(), '');
    assert.deepEqual(cancelledCalls.filter(args => args[0] === 'branch' || args[0] === 'checkout' || args[0] === 'stash'), [
      ['branch', '--track', 'feature', 'origin/feature'],
      ['checkout', 'feature'],
    ]);
    assert.equal(refreshes, 1);
    assert.equal(branchRefreshes, 2, 'cancelled Autostash still leaves the created tracking branch visible');
  } finally { cleanup(fixtureRoot.root); }
});

test('existing local remote-name collision short-circuits without opening the mode menu', async () => {
  const fixtureRoot = fixture('existing-local');
  try {
    git(fixtureRoot.repo, 'branch', 'feature');
    const calls = [];
    let menuCalls = 0;
    const result = await runRemoteBranchCheckout({
      action: 'checkout', remoteRef: 'origin/feature', cwd: fixtureRoot.repo,
      localBranches: localBranches(fixtureRoot.repo), runGit: runGit(calls),
      ui: { chooseCheckoutMode: async () => { menuCalls++; return 'detached'; }, confirmAutostash: async () => false, promptBranchName: async () => undefined },
    });
    assert.equal(result, true);
    assert.equal(menuCalls, 0);
    assert.deepEqual(calls.filter(args => args[0] === 'checkout'), [['checkout', 'feature']]);
    assert.equal(git(fixtureRoot.repo, 'branch', '--show-current').trim(), 'feature');
  } finally { cleanup(fixtureRoot.root); }
});

test('remote n tracks unchanged default and uses no-track for a changed name', async () => {
  const fixtureRoot = fixture('new-branch');
  try {
    const unchangedCalls = [];
    await runRemoteBranchCheckout({
      action: 'new', remoteRef: 'origin/feature', cwd: fixtureRoot.repo,
      localBranches: localBranches(fixtureRoot.repo), runGit: runGit(unchangedCalls),
      ui: { chooseCheckoutMode: async () => undefined, confirmAutostash: async () => false, promptBranchName: async prompt => { assert.equal(prompt.title, "New branch name (branch is off of 'origin/feature')"); assert.equal(prompt.value, 'feature'); return 'feature'; } },
    });
    assert.deepEqual(unchangedCalls.filter(args => args[0] === 'checkout'), [['checkout', '-b', 'feature', 'origin/feature']]);
    assert.equal(git(fixtureRoot.repo, 'rev-parse', '--abbrev-ref', 'feature@{upstream}').trim(), 'origin/feature');

    git(fixtureRoot.repo, 'checkout', 'master');
    git(fixtureRoot.repo, 'branch', '-D', 'feature');
    const changedCalls = [];
    await runRemoteBranchCheckout({
      action: 'new', remoteRef: 'origin/feature', cwd: fixtureRoot.repo,
      localBranches: localBranches(fixtureRoot.repo), runGit: runGit(changedCalls),
      ui: { chooseCheckoutMode: async () => undefined, confirmAutostash: async () => false, promptBranchName: async () => 'renamed' },
    });
    assert.deepEqual(changedCalls.filter(args => args[0] === 'checkout'), [['checkout', '-b', 'renamed', 'origin/feature', '--no-track']]);
    assert.equal(git(fixtureRoot.repo, 'branch', '--show-current').trim(), 'renamed');
    assert.throws(() => git(fixtureRoot.repo, 'rev-parse', '--abbrev-ref', 'renamed@{upstream}'));
  } finally { cleanup(fixtureRoot.root); }
});

test('menu and input cancellation do not mutate or refresh', async () => {
  const fixtureRoot = fixture('cancel');
  try {
    const beforeHead = git(fixtureRoot.repo, 'rev-parse', 'HEAD').trim();
    const calls = [];
    let refreshes = 0;
    assert.equal(await runRemoteBranchCheckout({
      action: 'checkout', remoteRef: 'origin/feature', cwd: fixtureRoot.repo,
      localBranches: localBranches(fixtureRoot.repo), runGit: runGit(calls),
      ui: { chooseCheckoutMode: async () => undefined, confirmAutostash: async () => false, promptBranchName: async () => undefined },
      refreshAndSelect: async () => { refreshes++; },
    }), false);
    assert.equal(await runRemoteBranchCheckout({
      action: 'new', remoteRef: 'origin/feature', cwd: fixtureRoot.repo,
      localBranches: localBranches(fixtureRoot.repo), runGit: runGit(calls),
      ui: { chooseCheckoutMode: async () => undefined, confirmAutostash: async () => false, promptBranchName: async () => undefined },
      refreshAndSelect: async () => { refreshes++; },
    }), false);
    assert.equal(git(fixtureRoot.repo, 'rev-parse', 'HEAD').trim(), beforeHead);
    assert.equal(calls.length, 0);
    assert.equal(refreshes, 0);
  } finally { cleanup(fixtureRoot.root); }
});

test('stale selection after the asynchronous checkout menu fails before any Git mutation', async () => {
  const calls = [];
  let validations = 0;
  await assert.rejects(() => runRemoteBranchCheckout({
    action: 'checkout', remoteRef: 'origin/feature', cwd: '/captured/repo', localBranches: [],
    runGit: async args => { calls.push(args); return ''; },
    revalidateTarget: async () => { validations++; if (validations === 2) throw new Error('stale remote selection'); },
    ui: { chooseCheckoutMode: async () => 'detached', confirmAutostash: async () => false, promptBranchName: async () => undefined },
  }), /stale remote selection/);
  assert.equal(validations, 2);
  assert.deepEqual(calls, []);
});

test('a local-branch change during the checkout menu fails closed before mutation', async () => {
  const calls = [];
  let reads = 0;
  await assert.rejects(() => runRemoteBranchCheckout({
    action: 'checkout', remoteRef: 'origin/feature', cwd: '/captured/repo', localBranches: [],
    getLocalBranches: async () => ++reads === 1 ? [] : ['feature'],
    runGit: async args => { calls.push(args); return ''; },
    ui: { chooseCheckoutMode: async () => 'detached', confirmAutostash: async () => false, promptBranchName: async () => undefined },
  }), /local branches changed/);
  assert.equal(reads, 2, 'local refs must be read before and after the asynchronous menu');
  assert.deepEqual(calls, []);
});

test('a strict refresh failure surfaces instead of returning checkout success', async () => {
  const calls = [];
  await assert.rejects(() => runRemoteBranchCheckout({
    action: 'checkout', remoteRef: 'origin/feature', cwd: '/captured/repo', localBranches: [],
    runGit: async args => { calls.push(args); return ''; },
    ui: { chooseCheckoutMode: async () => 'detached', confirmAutostash: async () => false, promptBranchName: async () => undefined },
    refreshAndSelect: async () => { throw new Error('strict refresh target missing'); },
  }), /strict refresh target missing/);
  assert.deepEqual(calls, [['checkout', 'origin/feature']]);
});

test('controller rejects a repository switch before checkout reaches Git', async () => {
  let checkoutCalls = 0;
  await assert.rejects(() => runRemoteBranchCheckoutController({
    action: 'checkout', branch: { kind: 'remote', name: 'origin/feature' },
    context: { repoPath: '/repo/a', head: Promise.resolve({ value: 'abc\n' }), selectionEpoch: 4 },
    getActiveRepository: () => '/repo/b', getSelectionEpoch: () => 4,
    getSelectedBranch: () => ({ kind: 'remote', name: 'origin/feature' }),
    runGit: async () => { throw new Error('Git must not run after repo switch'); },
    refreshBranchesStrict: async loadBranches => loadBranches(), loadBranches: async () => [], publishBranchesAndSelect: () => -1,
    runCheckout: async input => { checkoutCalls++; return runRemoteBranchCheckout({ ...input, ui: { chooseCheckoutMode: async () => 'detached', confirmAutostash: async () => false, promptBranchName: async () => undefined } }); },
  }), /repository changed/);
  assert.equal(checkoutCalls, 1, 'controller must route through the real checkout seam before its first fail-closed guard');
});

test('controller strict refresh publishes the live identity after a preceding worktree row', async () => {
  const calls = [];
  let publishedIndex = -1, refreshes = 0;
  const result = await runRemoteBranchCheckoutController({
    action: 'checkout', branch: { kind: 'remote', name: 'origin/feature' },
    context: { repoPath: '/repo/a', head: Promise.resolve({ value: 'abc\n' }), selectionEpoch: 4 },
    getActiveRepository: () => '/repo/a', getSelectionEpoch: () => 4,
    getSelectedBranch: () => ({ kind: 'remote', name: 'origin/feature' }),
    runGit: async args => { calls.push(args); if (args[0] === 'rev-parse') return 'abc\n'; return ''; },
    refreshBranchesStrict: async loadBranches => { refreshes++; return loadBranches(); },
    loadBranches: async () => [{ kind: 'worktree', name: 'other' }, { kind: 'remote', name: 'origin/feature' }],
    publishBranchesAndSelect: (live, identity) => (publishedIndex = branchIdentityIndex(live, identity)),
    runCheckout: async input => runRemoteBranchCheckout({ ...input, ui: { chooseCheckoutMode: async () => 'detached', confirmAutostash: async () => false, promptBranchName: async () => undefined } }),
  });
  assert.equal(result, true);
  assert.equal(refreshes, 1);
  assert.equal(publishedIndex, 1);
  assert.deepEqual(calls.filter(args => args[0] === 'checkout'), [['checkout', 'origin/feature']]);
});

test('controller surfaces an uncaught strict branch reload failure', async () => {
  let refreshCalls = 0;
  let publishCalls = 0;
  await assert.rejects(() => runRemoteBranchCheckoutController({
    action: 'checkout', branch: { kind: 'remote', name: 'origin/feature' },
    context: { repoPath: '/repo/a', head: Promise.resolve({ value: 'abc\n' }), selectionEpoch: 4 },
    getActiveRepository: () => '/repo/a', getSelectionEpoch: () => 4,
    getSelectedBranch: () => ({ kind: 'remote', name: 'origin/feature' }),
    runGit: async args => args[0] === 'rev-parse' ? 'abc\n' : '',
    refreshBranchesStrict: async loadBranches => { refreshCalls++; return loadBranches(); },
    loadBranches: async () => { throw new Error('strict branches failed'); }, publishBranchesAndSelect: () => { publishCalls++; return -1; },
    runCheckout: async input => runRemoteBranchCheckout({ ...input, ui: { chooseCheckoutMode: async () => 'detached', confirmAutostash: async () => false, promptBranchName: async () => undefined } }),
  }), /strict branches failed/);
  assert.equal(refreshCalls, 1, 'the strict refresh seam must be used');
  assert.equal(publishCalls, 0, 'a failed strict branch load must not publish an empty model');
});

test('dirty detached checkout autostashes, retries, pops, and restores the worktree', async () => {
  const fixtureRoot = fixture('dirty');
  try {
    fs.writeFileSync(path.join(fixtureRoot.repo, 'a.txt'), 'base1\nbase2\ndirty3\n');
    const calls = [];
    let confirmation;
    let refreshes = 0;
    const result = await runRemoteBranchCheckout({
      action: 'checkout', remoteRef: 'origin/feature', cwd: fixtureRoot.repo,
      localBranches: localBranches(fixtureRoot.repo), runGit: runGit(calls),
      ui: { chooseCheckoutMode: async () => 'detached', confirmAutostash: async (title, prompt) => { confirmation = { title, prompt }; return true; }, promptBranchName: async () => undefined },
      refreshAndSelect: async () => { refreshes++; },
    });
    assert.equal(result, true);
    assert.deepEqual(confirmation, { title: AUTOSTASH_TITLE, prompt: AUTOSTASH_PROMPT });
    assert.deepEqual(calls.filter(args => args[0] === 'stash' || args[0] === 'checkout'), [
      ['checkout', 'origin/feature'],
      ['stash', 'push', '-m', 'Auto-stashing changes for checking out origin/feature'],
      ['checkout', 'origin/feature'],
      ['stash', 'pop', 'refs/stash@{0}'],
    ]);
    assert.equal(fs.readFileSync(path.join(fixtureRoot.repo, 'a.txt'), 'utf8'), 'feature1\nbase2\ndirty3\n');
    assert.equal(git(fixtureRoot.repo, 'stash', 'list').trim(), '');
    assert.equal(refreshes, 1);
  } finally { cleanup(fixtureRoot.root); }
});

test('dirty checkout cancellation leaves the worktree untouched and does not refresh', async () => {
  const fixtureRoot = fixture('dirty-cancel');
  try {
    fs.writeFileSync(path.join(fixtureRoot.repo, 'a.txt'), 'base1\nbase2\ndirty3\n');
    const beforeHead = git(fixtureRoot.repo, 'rev-parse', 'HEAD').trim();
    const calls = [];
    let refreshes = 0;
    assert.equal(await runRemoteBranchCheckout({
      action: 'checkout', remoteRef: 'origin/feature', cwd: fixtureRoot.repo,
      localBranches: localBranches(fixtureRoot.repo), runGit: runGit(calls),
      ui: { chooseCheckoutMode: async () => 'detached', confirmAutostash: async () => false, promptBranchName: async () => undefined },
      refreshAndSelect: async () => { refreshes++; },
    }), false);
    assert.equal(git(fixtureRoot.repo, 'rev-parse', 'HEAD').trim(), beforeHead);
    assert.equal(git(fixtureRoot.repo, 'branch', '--show-current').trim(), 'master');
    assert.equal(fs.readFileSync(path.join(fixtureRoot.repo, 'a.txt'), 'utf8'), 'base1\nbase2\ndirty3\n');
    assert.equal(git(fixtureRoot.repo, 'stash', 'list').trim(), '');
    assert.equal(refreshes, 0);
  } finally { cleanup(fixtureRoot.root); }
});

test('stash creation failure surfaces without checkout or refresh', async () => {
  const fixtureRoot = fixture('stash-failure');
  try {
    fs.writeFileSync(path.join(fixtureRoot.repo, 'a.txt'), 'dirty1\nbase2\nbase3\n');
    const calls = [], realRunGit = runGit(calls);
    let refreshes = 0;
    await assert.rejects(() => runRemoteBranchCheckout({
      action: 'checkout', remoteRef: 'origin/feature', cwd: fixtureRoot.repo, localBranches: localBranches(fixtureRoot.repo),
      runGit: async (args, cwd) => { if (args[0] === 'stash' && args[1] === 'push') { calls.push([...args]); throw new Error('stash creation failed'); } return realRunGit(args, cwd); },
      ui: { chooseCheckoutMode: async () => 'detached', confirmAutostash: async () => true, promptBranchName: async () => undefined },
      refreshAndSelect: async () => { refreshes++; },
    }), /stash creation failed/);
    assert.equal(git(fixtureRoot.repo, 'branch', '--show-current').trim(), 'master');
    assert.equal(git(fixtureRoot.repo, 'stash', 'list').trim(), '');
    assert.equal(refreshes, 0);
  } finally { cleanup(fixtureRoot.root); }
});

test('checkout retry failure surfaces and preserves the created stash', async () => {
  const fixtureRoot = fixture('retry-failure');
  try {
    fs.writeFileSync(path.join(fixtureRoot.repo, 'a.txt'), 'dirty1\nbase2\nbase3\n');
    const calls = [], realRunGit = runGit(calls);
    let checkoutAttempts = 0, refreshes = 0;
    await assert.rejects(() => runRemoteBranchCheckout({
      action: 'checkout', remoteRef: 'origin/feature', cwd: fixtureRoot.repo, localBranches: localBranches(fixtureRoot.repo),
      runGit: async (args, cwd) => { if (args[0] === 'checkout' && ++checkoutAttempts === 2) { calls.push([...args]); throw new Error('checkout retry failed'); } return realRunGit(args, cwd); },
      ui: { chooseCheckoutMode: async () => 'detached', confirmAutostash: async () => true, promptBranchName: async () => undefined },
      refreshAndSelect: async () => { refreshes++; },
    }), /checkout retry failed/);
    assert.equal(git(fixtureRoot.repo, 'branch', '--show-current').trim(), 'master');
    assert.match(git(fixtureRoot.repo, 'stash', 'list'), /Auto-stashing changes/);
    assert.equal(refreshes, 0);
  } finally { cleanup(fixtureRoot.root); }
});

test('tracking checkout retry failure keeps the created branch and stash after post-refresh revalidation', async () => {
  const fixtureRoot = fixture('tracking-retry-failure');
  try {
    fs.writeFileSync(path.join(fixtureRoot.repo, 'a.txt'), 'dirty1\nbase2\nbase3\n');
    const calls = [], realRunGit = runGit(calls);
    let checkoutAttempts = 0, branchRefreshes = 0, repositoryValidations = 0;
    await assert.rejects(() => runRemoteBranchCheckout({
      action: 'checkout', remoteRef: 'origin/feature', cwd: fixtureRoot.repo, localBranches: localBranches(fixtureRoot.repo),
      runGit: async (args, cwd) => { if (args[0] === 'checkout' && ++checkoutAttempts === 2) { calls.push([...args]); throw new Error('tracking checkout retry failed'); } return realRunGit(args, cwd); },
      revalidateRepository: async () => { repositoryValidations++; },
      refreshBranches: async identity => { branchRefreshes++; assert.deepEqual(identity, { kind: 'local', name: 'feature' }); },
      ui: { chooseCheckoutMode: async () => 'tracking', confirmAutostash: async () => true, promptBranchName: async () => undefined },
    }), /tracking checkout retry failed/);
    assert.equal(git(fixtureRoot.repo, 'branch', '--show-current').trim(), 'master');
    assert(localBranches(fixtureRoot.repo).includes('feature'));
    assert.match(git(fixtureRoot.repo, 'stash', 'list'), /Auto-stashing changes/);
    assert.equal(branchRefreshes, 1);
    assert.equal(repositoryValidations, 3, 'must revalidate after tracking refresh, after confirmation, and after stash creation');
  } finally { cleanup(fixtureRoot.root); }
});

test('real stash-pop conflict refreshes, leaves conflict state and stash, and surfaces the Git error', async () => {
  const fixtureRoot = fixture('pop-failure');
  try {
    fs.writeFileSync(path.join(fixtureRoot.repo, 'a.txt'), 'dirty1\nbase2\nbase3\n');
    const calls = [];
    let refreshes = 0;
    await assert.rejects(() => runRemoteBranchCheckout({
      action: 'checkout', remoteRef: 'origin/feature', cwd: fixtureRoot.repo,
      localBranches: localBranches(fixtureRoot.repo), runGit: runGit(calls),
      ui: { chooseCheckoutMode: async () => 'detached', confirmAutostash: async () => true, promptBranchName: async () => undefined },
      refreshAndSelect: async () => { refreshes++; },
    }), /CONFLICT|needs merge|could not apply/i);
    assert.equal(refreshes, 1);
    assert.equal(git(fixtureRoot.repo, 'branch', '--show-current').trim(), '');
    assert.match(git(fixtureRoot.repo, 'status', '--porcelain'), /^UU a\.txt$/m);
    assert.match(git(fixtureRoot.repo, 'stash', 'list'), /Auto-stashing changes/);
  } finally { cleanup(fixtureRoot.root); }
});

(async () => {
  for (const { name, fn } of tests) {
    try { await fn(); console.log(`ok - ${name}`); }
    catch (error) { console.error(`not ok - ${name}`); console.error(error); process.exitCode = 1; }
  }
  if (!process.exitCode) console.log('remoteBranchCheckout tests passed');
})();
