const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { shouldTriggerWatcherRefresh } = require('../out/workspaceRefreshFilter');

// Ignored build/dependency directories & noisy artifact suffixes
assert.strictEqual(shouldTriggerWatcherRefresh(''), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/node_modules/pkg/index.js'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/out/extension.js'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/dist/bundle.js'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/coverage/.v8/cov.json'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.vscode-test/user-data/prefs.json'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/dogfood-output/shot.png'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.nyc_output/data.json'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('C:\\repo\\node_modules\\x\\y.ts'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/release.vsix'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/debug.log'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/scratch.tmp'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.file.swp'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.file.swo'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/file.ts~'), false);

// Internal Git noise vs real Git state transitions
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/objects/ab/cdef123'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/logs/HEAD'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/COMMIT_EDITMSG'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/index.lock'), false);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/refs/heads/main.lock'), false);

assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git'), true);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/HEAD'), true);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/index'), true);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/MERGE_HEAD'), true);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/CHERRY_PICK_HEAD'), true);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/REVERT_HEAD'), true);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/FETCH_HEAD'), true);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/packed-refs'), true);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/refs/heads/feature'), true);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/rebase-merge/git-rebase-todo'), true);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/rebase-apply/next'), true);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/.git/worktrees/wt1/HEAD'), true);

// Real source files
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/src/extension.ts'), true);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/README.md'), true);
assert.strictEqual(shouldTriggerWatcherRefresh('/repo/out-of-box.ts'), true);

const extensionSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8');
assert(extensionSource.includes('shouldTriggerWatcherRefresh(uri.fsPath)'), 'extension watcher must filter events before scheduling refresh');

console.log('workspaceRefreshFilter tests passed');
