const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

function git(cwd, ...args) {
  return cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function loadGitServiceWithMockVscode() {
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') {
      return {
        workspace: {
          workspaceFolders: [],
          getConfiguration: () => ({ get: (_k, d) => d }),
        },
        extensions: { getExtension: () => undefined },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve('../out/gitService')];
    return require('../out/gitService');
  } finally {
    Module._load = originalLoad;
  }
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lgvs-tags-remotes-'));
  try {
    git(dir, 'init', '-b', 'main');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test User');
    for (let i = 1; i <= 95; i++) {
      fs.writeFileSync(path.join(dir, 'log.txt'), `entry ${i}\n`);
      git(dir, 'add', 'log.txt');
      git(dir, 'commit', '-m', `commit ${i}`);
      if (i === 5) git(dir, 'tag', 'v0.5');
    }

    const { commits, compactRefs, conflictsFromChangedFiles, setActiveWorkspaceRoot, tags } = loadGitServiceWithMockVscode();
    setActiveWorkspaceRoot(dir);
    assert.strictEqual(compactRefs('HEAD -> main, tag: v1.0'), 'main');
    assert.strictEqual(compactRefs('tag: v1.0, origin/main'), '🏷 v1.0');
    assert.deepStrictEqual(
      conflictsFromChangedFiles([
        { path: 'a.txt', xy: 'UU', staged: false, unstaged: true, untracked: false },
        { path: 'b.txt', xy: 'AA', staged: true, unstaged: true, untracked: false },
        { path: 'c.txt', xy: ' M', staged: false, unstaged: true, untracked: false },
      ]).map(c => c.path),
      ['a.txt', 'b.txt']
    );

    const defaultBatch = await commits();
    assert.strictEqual(defaultBatch.length, 80, 'default commits query caps at 80');
    const largerBatch = await commits(undefined, 280);
    assert.strictEqual(largerBatch.length, 95, 'paginated commits query loads more than 80 commits');

    const tagList = await tags();
    assert.strictEqual(tagList.some(t => t.name === 'v0.5'), true);
    const tagCommits = await commits('v0.5', 80);
    assert.strictEqual(tagCommits.length, 5, 'Tag-scoped commits return reachable history up to tag');
    assert.strictEqual(tagCommits[0].subject, 'commit 5');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const extension = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8');
  const extras = fs.readFileSync(path.join(__dirname, '..', 'src', 'panelExtras.ts'), 'utf8');

  assert(extension.includes("if (panel === 'tags') return this.enterTagCommits();"));
  assert(extension.includes("if (panel === 'remotes') return this.enterRemote();"));
  assert(extension.includes('if (this.remoteBranchesFor)'), 'Remotes panel must render drilled-in remote branches');
  assert(extension.includes('No branches for this remote. Press f to fetch.'), 'Empty remote branches must give actionable feedback');
  assert(extension.includes('this.commitListForTag'), 'Tags <enter> must track tag-scoped commit log');
  assert(extension.includes("key: '+', label: '$(history) Load more commits'"), 'Commits must expose + pagination');
  assert(extension.includes('pickAndShowDiffAgainstRef('), 'Diffing menu must expose Diff against ref');
  assert(extras.includes('Delete remote branch'), 'Remote branch subview must allow remote branch deletion');
  assert(extras.includes('pickAndShowDiffAgainstRef'), 'Diff against ref helper must exist');

  // Exercise panelExtras helpers with a mock vscode host.
  const origLoad = Module._load;
  let pickedOptions;
  Module._load = function mockExtrasVscode(request, parent, isMain) {
    if (request === 'vscode') {
      return {
        Uri: { file: p => ({ fsPath: p, scheme: 'file' }) },
        window: {
          showQuickPick: async items => { pickedOptions = items; return items[1]; },
          showInputBox: async () => undefined,
          showInformationMessage: async () => undefined,
          showWarningMessage: async () => undefined,
        },
        workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
        env: { openExternal: async () => true },
        extensions: { getExtension: () => undefined },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  let panelExtras;
  try {
    delete require.cache[require.resolve('../out/panelExtras')];
    panelExtras = require('../out/panelExtras');
  } finally {
    Module._load = origLoad;
  }

  const gitCfg = { diffContextSize: 99, ignoreWhitespaceInDiffView: false, renameSimilarityThreshold: 0, branchLogCmd: '', autoFetch: true };
  let lastStatus = '';
  const diffItems = panelExtras.buildDiffingMenuItems({
    gitConfig: gitCfg,
    universalKeymap: {},
    keyLabel: () => '',
    setStatus: s => { lastStatus = s; },
    diffAgainstRef: async () => {},
  });
  await diffItems[1].run(); // increase context capped at 99
  assert.strictEqual(gitCfg.diffContextSize, 99);
  assert.strictEqual(lastStatus, 'Diff context: 99');
  await diffItems[4].run(); // decrease rename threshold clamped at 0
  assert.strictEqual(gitCfg.renameSimilarityThreshold, 0);
  await diffItems[0].run(); // toggle whitespace
  assert.strictEqual(gitCfg.ignoreWhitespaceInDiffView, true);

  const fileSort = await panelExtras.pickFileSortMode();
  assert.strictEqual(fileSort.mode, 'name');
  assert.strictEqual(pickedOptions.length, 3);
  const branchSort = await panelExtras.pickBranchSortMode();
  assert.strictEqual(branchSort.mode, 'name');

  const tagMenu = panelExtras.buildTagCommandCatalog({
    tag: { name: 'v0.5', date: 'now' },
    keys: { createTag: 'T', select: '<space>', new: 'n', pushTag: 'P', remove: 'd', enter: '<enter>' },
    enterTagCommits: async () => {},
  });
  assert.strictEqual(tagMenu[0].key, '<enter>');

  console.log('tagsRemotesWorkflows tests passed');
})();
