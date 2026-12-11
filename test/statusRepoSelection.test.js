const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const path = require('path');
const { createWorkspaceRepos, cleanupFixture } = require('./helpers/gitFixtures');

const vscodeMock = {
  workspace: {
    workspaceFolders: [],
    getWorkspaceFolder: uri => vscodeMock.workspace.workspaceFolders.find(folder => folder.uri.fsPath === uri.fsPath),
    getConfiguration: () => ({ get: (_key, fallback) => fallback }),
    findFiles: async () => []
  },
  extensions: { getExtension: () => undefined },
  RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } }
};
const originalLoad = Module._load;
Module._load = function mockVscode(request, parent, isMain) {
  if (request === 'vscode') return vscodeMock;
  return originalLoad.call(this, request, parent, isMain);
};

const { changedFiles, discoverWorkspaceRepositories, getActiveWorkspaceRoot, setActiveWorkspaceRoot, workspaceRoot } = require('../out/gitService');

const root = path.join(__dirname, '..');
const extension = fs.readFileSync(path.join(root, 'src', 'extension.ts'), 'utf8');
const controllerSource = fs.readFileSync(path.join(root, 'src', 'commitFilesController.ts'), 'utf8');
const commitFileHunkSource = fs.readFileSync(path.join(root, 'src', 'commitFileHunk.ts'), 'utf8');
const formatting = fs.readFileSync(path.join(root, 'src', 'viewFormatting.ts'), 'utf8');
const gitService = fs.readFileSync(path.join(root, 'src', 'gitService.ts'), 'utf8');
const lazygitConfig = fs.readFileSync(path.join(root, 'src', 'lazygitConfig.ts'), 'utf8');
const pkg = fs.readFileSync(path.join(root, 'package.json'), 'utf8');

assert(lazygitConfig.includes("recentRepos: '<enter>'") || extension.includes("key: '<enter>', label: '$(repo) Switch to workspace repository'"), 'Status repo switching must preserve lazygit Status recentRepos=<enter> behavior');
assert(gitService.includes('export async function discoverWorkspaceRepositories(): Promise<WorkspaceRepository[]>'), 'LGVS must discover available Git repositories inside the VS Code workspace');
assert(gitService.includes('changeCount: number'), 'Workspace repository discovery must expose a pending-change count for every repo');
assert(gitService.includes("['status', '--porcelain', '-z']"), 'Pending-change counts must come from real git status porcelain output per repo, not guessed UI state');
assert(gitService.includes('pendingChangeCountForRepo(repoPath)'), 'Repository discovery must populate change counts before Status renders rows');
assert(gitService.includes("vscode.extensions.getExtension('vscode.git')"), 'Status repository discovery must start from VS Code Git extension, matching the official SCM view');
assert(gitService.includes('gitExtension.activate()'), 'LGVS must activate VS Code Git before reading the official repository model');
assert(gitService.includes('api.repositories'), 'LGVS must include every repository known to VS Code Git SCM, not only workspace folder roots');
assert(gitService.includes("vscode.workspace.getConfiguration('git').get<number>('repositoryScanMaxDepth'"), 'Fallback repo discovery must use VS Code Git SCM repositoryScanMaxDepth instead of scanning unlimited nested repos');
assert(gitService.includes("vscode.workspace.getConfiguration('git').get<string[]>('repositoryScanIgnoredFolders'"), 'Fallback repo discovery must use VS Code Git SCM ignored folders');
assert(gitService.includes('repositoryScanHeadPatterns(maxDepth)'), 'Fallback repo discovery must build bounded .git/HEAD glob patterns from the native scan depth');
assert(gitService.includes("repoRootFor(folder.uri.fsPath)"), 'Workspace folder Git roots must remain as fallback when VS Code Git has not discovered repos yet');
assert(!gitService.includes("findFiles('**/.git/HEAD'"), 'Nested fallback discovery must not scan every depth; it must honor git.repositoryScanMaxDepth');
assert(extension.includes("if (panel === 'status') return this.recentReposMenu();"), 'Enter on 1 Status must open the repository selector, matching lazygit original recent repos behavior');
assert(extension.includes('for (const panel of PANEL_ORDER) context.subscriptions.push(vscode.window.registerWebviewViewProvider'), '1 Status must share the runtime keymap-aware webview provider with the other panels');
assert.strictEqual(JSON.parse(pkg).contributes.views.scm.find(view => view.id === 'lazygitvs.statusView').type, 'webview', '1 Status must support configured lazygit keys rather than static manifest bindings');
assert(pkg.includes('\"id\": \"lazygitvs.statusView\"') && pkg.includes('\"visibility\": \"hidden\"'), '1 Status should default hidden and materialize only when the user presses 1');
assert(pkg.includes('\"when\": \"lazygitvs.statusViewVisible\"'), '1 Status should disappear again when focus leaves panel 1');
assert(extension.includes("executeCommand('setContext', 'lazygitvs.statusViewVisible', viewPanel === 'status')"), 'LGVS must drive Status visibility from active focus panel, not leave 1 Status stuck open');
assert(extension.includes('await this.updateActiveViewContext();\n    this.requestWebviewAutoFocus();'), 'Panel focus must await active-view context before revealing Status');
assert(extension.includes('await Promise.all([\n      vscode.commands.executeCommand'), 'Status visibility context updates must be awaitable instead of fire-and-pray');
const keybindings = JSON.parse(pkg).contributes.keybindings;
assert(!keybindings.some(binding => ['lazygitvs.undoReflog', 'lazygitvs.redoReflog'].includes(binding.command)), 'Status must not retain static undo/redo keys that conflict with lazygit config');
assert(extension.includes('repoChangeDescription(repo)'), '1 Status rows must show pending-change counts next to each repository, like VS Code SCM badges');
assert(formatting.includes("repo.changeCount ? `${repo.changeCount} change${repo.changeCount === 1 ? '' : 's'}` : 'clean'"), 'Clean and dirty repositories must be distinguishable in the Status repository list');
assert(extension.includes('description: repoChangeDescription(repo)'), 'Repository QuickPick must also show pending-change counts before switching repos');

assert(extension.includes('const current = getActiveWorkspaceRoot();'), '1 Status must not visually mark the first repository as current before explicit Status selection');
assert(!extension.includes('const current = getActiveWorkspaceRoot() ?? repos[0]?.path'), '1 Status must not silently fall back to the first repo for visual current/check state');
assert(!extension.includes('path.basename(workspaceRoot()), vscode.TreeItemCollapsibleState.None'), '1 Status empty-state must not call workspaceRoot before the user can select a repo');
assert(extension.includes("new vscode.TreeItem('Select repository', vscode.TreeItemCollapsibleState.None)"), '1 Status empty-state should show a safe selection placeholder instead of resolving an ambiguous root');
assert(extension.includes('qp.activeItems = items.filter(item => item.repo.path === current).slice(0, 1);'), 'Repository QuickPick must open with the current repository selected so Enter confirms it');
assert(extension.includes("qp.title = 'Recent repositories';"), 'Repository selector title should mirror lazygit original wording');
assert(!gitService.includes("if (!activeWorkspaceRoot || !roots.has(activeWorkspaceRoot)) activeWorkspaceRoot = roots.keys().next().value"), 'Active repo must not silently fall back to the first discovered repository when multiple repos are open');
assert(extension.includes('setActiveWorkspaceRoot(repo.path)'), 'Selecting a repository must switch the active Git root used by LGVS commands');
assert(extension.includes('private async resetCommitFilesState(clearCommitList = true)') && extension.includes('this.commitFilesController.invalidate()'), 'Commit-files reset must delegate invalidation and drilldown clearing to one controller boundary');
assert.match(extension, /const isStatusView = this\.activeViewPanel\(\) === 'status';[\s\S]{0,180}const rowRepo = isStatusView \? this\.workspaceRepos\[this\.statusSelected\] : undefined;/, 'statusEnter invoked from outside 1 Status must not fall back to workspaceRepos[0] instead of opening the repository picker');
assert(!extension.includes('commitFilesRepoPath') && !extension.includes('commitFilesGeneration') && !extension.includes('commitFilesOwner ='), 'Commit-files authority must not retain parallel captured-repository/generation/owner fields in the controller');
assert(extension.includes('getActiveWorkspaceRoot()') && extension.includes('liveRootAfterDiscovery'), 'Discovery must compare the live active workspace root before publishing refreshed state');
assert(controllerSource.includes('beginLoad') && controllerSource.includes('liveRepo') && controllerSource.includes('selectionEpoch'), 'Commit-files controller must install a complete live-repository/selection token before awaiting Git');
assert(controllerSource.includes('loadIsCurrent') && controllerSource.includes('return false'), 'Stale or undefined loads must stop before rendering or opening a preview');
assert(extension.includes('commitFilesHostMessageAllowed') && controllerSource.includes("physicalPanel === 'commits'") && controllerSource.includes("activeViewPanel === 'commits'"), 'Host Commit-files messages must require normalized capability, physical commits panel, and active commits view');
assert(controllerSource.includes('validateContext: () => this.revalidateOwner(owner)') && controllerSource.includes('canMutate: () => this.ownerIsCurrent(owner)'), 'Mutation actions must finish async owner/ref/status validation, then perform a synchronous capability check before Git');
assert(controllerSource.includes('revalidateOwner: () => this.revalidateOwner(owner)') && commitFileHunkSource.includes('isHunkCurrent') && commitFileHunkSource.includes('await input.showText'), 'Commit-file HUNK work must use the controller/editor token before publication and focus');
assert(extension.indexOf('this.workspaceRepos = await discoverWorkspaceRepositories().catch(() => []);') < extension.indexOf('changedFiles(this.lazygitGit)'), 'Refresh must discover workspace repos before Git status so nested/non-root repos can become the active root');
const dogfoodUi = fs.readFileSync(path.join(root, 'scripts', 'dogfood-ui.js'), 'utf8');
const dogfoodFixtures = fs.readFileSync(path.join(root, 'scripts', 'dogfood', 'fixtures.js'), 'utf8');
const dogfoodSource = `${dogfoodUi}\n${dogfoodFixtures}`;
assert(dogfoodSource.includes('const secondaryRepo = `${dir}-other-repo`;'), 'Dogfood must create a second repository so Status selection is testable for real');
assert(dogfoodSource.includes("path.join(dir, 'workspace', 'level-one', 'level-two', 'deep-repo')"), 'Dogfood must create a nested repository that is only found through repositoryScanMaxDepth, not as a workspace folder');
assert(dogfoodUi.includes("'git.repositoryScanMaxDepth': 4"), 'Dogfood must configure VS Code Git native repository scan depth for nested repo discovery');
assert(dogfoodUi.includes('deepNestedFixtureRepo(fixture)'), 'Dogfood must verify nested repositories discovered through the native SCM scan-depth setting');
assert(dogfoodUi.includes('secondaryFixtureRepo(fixture)'), 'Dogfood must launch VS Code with the second repository as another workspace folder');
assert(dogfoodSource.includes("OTHER_REPO_SENTINEL.md"), 'Dogfood second repo must have a unique changed file that proves LGVS switched roots');
assert(dogfoodUi.includes("Status Enter switches from the current repository row to other-repo"), 'Dogfood must press 1, move to the other repo row, press Enter, and verify current repo changes');
assert(dogfoodUi.includes("Files panel shows the selected repository changes after Status Enter"), 'Dogfood must verify Files reflects the selected repository, not only the Status label');
assert(dogfoodUi.includes("Status shows nested repo discovered through git.repositoryScanMaxDepth"), 'Dogfood must prove nested repos from the VS Code Git scan-depth setting appear in Status');
assert(dogfoodUi.includes("Status shows pending-change counts for every repository"), 'Dogfood must prove the Status repository list shows change counts for dirty repos');
assert(dogfoodUi.includes("Status Enter switches to nested repo discovered by scan depth"), 'Dogfood must select the nested repo through Status and verify it becomes current');
assert(dogfoodUi.includes("Files panel shows nested scan-depth repository changes"), 'Dogfood must verify Files reflects the nested scan-depth repository, not only the Status label');
assert(dogfoodUi.includes("Moving from 1 Status to 2 Files hides Status again"), 'Dogfood must prove 1 Status disappears when focus leaves panel 1');
assert(extension.includes("new vscode.TreeItem('Select repository', vscode.TreeItemCollapsibleState.None)") || extension.includes("const item = new vscode.TreeItem(repo.name, vscode.TreeItemCollapsibleState.None);"), '1 Status must show compact rows without noisy enter text');
assert(!extension.includes("const item = new vscode.TreeItem('enter', vscode.TreeItemCollapsibleState.None);"), '1 Status must not render enter as visible row text');
assert(!extension.includes('<div class="lg-logo">lazygit</div>'), '1 Status must not render a large dashboard/logo in the sidebar');
assert(!extension.includes('All branches log'), '1 Status sidebar must not advertise a/A all-branches actions; lazygit original does not show those on-screen in Status');
assert(!extension.includes("row(false, staged ? 'staged' : '', 'staged', String(staged))"), '1 Status must not show invented staged/changed/new metrics');
assert(extension.includes("private activePanel: Panel = 'files';"), 'LazyGitVS should default to Files so 1 Status stays collapsed until explicitly focused');
assert(!extension.includes("row(false, '', 'gui'"), '1 Status must not dump internal gui config rows');

(async () => {
  const fixture = createWorkspaceRepos();
  try {
    setActiveWorkspaceRoot(undefined);
    vscodeMock.workspace.workspaceFolders = [
      { uri: { fsPath: fixture.primary }, name: 'primary-repo' }
    ];
    const singleRepo = await discoverWorkspaceRepositories();
    assert.equal(singleRepo.length, 1, 'single-repo discovery should find the workspace repository');
    assert.equal(getActiveWorkspaceRoot(), fixture.primary, 'single-repo discovery must retain the fallback target');
    assert.equal(workspaceRoot(), fixture.primary, 'single-repo Git actions must retain the fallback target');

    vscodeMock.workspace.workspaceFolders = [
      { uri: { fsPath: fixture.primary }, name: 'primary-repo' },
      { uri: { fsPath: fixture.secondary }, name: 'secondary-repo' }
    ];
    const repos = await discoverWorkspaceRepositories();
    assert.equal(repos.length, 2, 'fixture should expose two real Git repositories');
    assert.equal(getActiveWorkspaceRoot(), undefined, 'incremental multi-repo discovery must clear a prior implicit single-repo target');
    assert.throws(() => workspaceRoot(), /Select a Status repository/, 'Git actions must not silently target a prior implicit repo when several repos are open');

    setActiveWorkspaceRoot(fixture.secondary);
    await discoverWorkspaceRepositories();
    assert.equal(getActiveWorkspaceRoot(), fixture.secondary, 'an explicit Status selection must survive multi-repo refreshes');
    const files = await changedFiles();
    assert.deepEqual(files.map(file => file.path), ['secondary-only.txt'], 'after Status selection, Git actions/status are scoped to the selected repo');
  } finally {
    setActiveWorkspaceRoot(undefined);
    vscodeMock.workspace.workspaceFolders = [];
    cleanupFixture(fixture.root);
  }
  console.log('statusRepoSelection tests passed');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
