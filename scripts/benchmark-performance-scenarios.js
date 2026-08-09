#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const TEMP_PREFIX = 'lgvs-perf-scenarios-';
const LARGE_TRACKED_FILES = 2500;
const HISTORY_COMMITS = 120;
const HISTORY_BRANCHES = 80;
const HISTORY_TAGS = 80;
const MULTI_REPO_COUNTS = [1, 4, 16];
const WARM_SAMPLES = 5;
const STORM_BURST_REQUESTS = 120;
const tempFixtures = new Set();
const DISCOVERY_SCAN_MAX_DEPTH = 2;
const DISCOVERY_IGNORED_FOLDERS = ['ignored-repositories'];

function roundMs(value) {
  return Number(value.toFixed(3));
}

function runGit(cwd, ...args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0'
    }
  });
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || 'git failed').trim();
    throw new Error(`git ${args[0] ?? '<empty>'} failed: ${detail}`);
  }
  return String(result.stdout || '');
}

function makeTempDirectory(label = 'fixture') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `${TEMP_PREFIX}${label}-`));
  tempFixtures.add(directory);
  return directory;
}

function initializeRepository(directory) {
  fs.mkdirSync(directory, { recursive: true });
  runGit(directory, '-c', 'init.defaultBranch=main', 'init', '--quiet');
  runGit(directory, 'config', '--local', 'user.email', 'lgvs@example.test');
  runGit(directory, 'config', '--local', 'user.name', 'LazyGitVS benchmark');
  runGit(directory, 'config', '--local', 'core.autogc', 'false');
}

function writeFixtureFile(directory, relativePath, content) {
  const file = path.join(directory, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function createRepository(directory, trackedFiles = 12) {
  initializeRepository(directory);
  for (let index = 0; index < trackedFiles; index++) {
    const fileName = `tracked-${String(index).padStart(4, '0')}.txt`;
    writeFixtureFile(directory, path.join('src', fileName), `fixture value ${index}\n`);
  }
  runGit(directory, 'add', '--all');
  runGit(directory, 'commit', '--quiet', '-m', 'fixture commit');
  return directory;
}

function addBaselineMetadata(directory) {
  runGit(directory, 'branch', 'fixture-branch');
  runGit(directory, 'tag', 'fixture-tag');
  runGit(directory, 'remote', 'add', 'origin', 'https://example.invalid/lazygitvs-fixture.git');
}

function modifyOneFile(directory, index = 0) {
  const fileName = `tracked-${String(index).padStart(4, '0')}.txt`;
  fs.appendFileSync(path.join(directory, 'src', fileName), 'fixture modification\n');
}

function installVscodeStub() {
  let folders = [];
  let gitConfiguration = {
    repositoryScanMaxDepth: 1,
    repositoryScanIgnoredFolders: ['node_modules']
  };
  const vscode = {
    workspace: {
      get workspaceFolders() {
        return folders;
      },
      getWorkspaceFolder(uri) {
        const match = folders.find(folder => uri?.fsPath === folder.uri.fsPath || uri?.fsPath?.startsWith(`${folder.uri.fsPath}${path.sep}`));
        return match ? { name: match.name, uri: match.uri } : undefined;
      },
      getConfiguration(section) {
        return {
          get(key, fallback) {
            if (section === 'git' && Object.prototype.hasOwnProperty.call(gitConfiguration, key)) return gitConfiguration[key];
            return fallback;
          }
        };
      },
      findFiles: async (pattern, exclude, maxResults) => {
        const basePath = pattern?.base?.uri?.fsPath ?? pattern?.base?.fsPath ?? pattern?.base;
        const requestedPattern = String(pattern?.pattern ?? '').replaceAll('\\', '/');
        const configuredDepth = Number(gitConfiguration.repositoryScanMaxDepth);
        const patternDepth = (requestedPattern.match(/\*\//g) ?? []).length;
        if (!basePath || patternDepth > configuredDepth || requestedPattern !== `${'*/'.repeat(patternDepth)}.git/HEAD`) return [];
        const ignoredFolders = new Set([
          ...(Array.isArray(gitConfiguration.repositoryScanIgnoredFolders) ? gitConfiguration.repositoryScanIgnoredFolders : []),
          'node_modules', '.vscode-test', 'out', 'dist', 'dogfood-output',
          ...(String(exclude ?? '').match(/\{([^}]+)\}/)?.[1]?.split(',') ?? [])
        ].map(entry => entry.trim()).filter(Boolean));
        const candidates = [];
        const isIgnored = relativePath => relativePath.split(path.sep).filter(Boolean).some(segment => ignoredFolders.has(segment));
        const visit = directory => {
          const relativeDirectory = path.relative(basePath, directory);
          if (relativeDirectory && isIgnored(relativeDirectory)) return;
          const relativeHead = path.relative(basePath, path.join(directory, '.git', 'HEAD')).split(path.sep).join('/');
          const relativeParts = relativeHead.split('/');
          const matchesRequestedDepth = relativeParts.length === patternDepth + 2 && relativeParts.at(-2) === '.git' && relativeParts.at(-1) === 'HEAD';
          if (matchesRequestedDepth && fs.existsSync(path.join(directory, '.git', 'HEAD'))) {
            candidates.push({ fsPath: path.join(directory, '.git', 'HEAD') });
          }
          for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.name === '.git') continue;
            visit(path.join(directory, entry.name));
          }
        };
        try { visit(basePath); } catch { return []; }
        return candidates.sort((a, b) => a.fsPath.localeCompare(b.fsPath)).slice(0, maxResults ?? candidates.length);
      }
    },
    extensions: { getExtension: () => undefined },
    RelativePattern: class RelativePattern {
      constructor(base, pattern) {
        this.base = base;
        this.pattern = pattern;
      }
    }
  };
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain);
  };
  return {
    setWorkspaceFolders(nextFolders) {
      folders = nextFolders.map(folder => ({
        uri: { fsPath: folder.path },
        name: folder.name
      }));
    },
    setGitConfiguration(nextConfiguration) {
      gitConfiguration = { ...gitConfiguration, ...nextConfiguration };
    },
    restore() {
      Module._load = originalLoad;
    }
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function timingReport(started, snapshot) {
  return {
    batchWallMs: roundMs(performance.now() - started),
    subprocessElapsedSumMs: roundMs(snapshot.git.subprocessElapsedSumMs)
  };
}

function gitAttribution(snapshot) {
  return {
    calls: snapshot.git.calls,
    byCommand: snapshot.git.byCommand,
    byOrigin: snapshot.git.byOrigin
  };
}

function assertRefreshBatch(snapshot, outputs, requireChangedFiles = true) {
  assert.strictEqual(snapshot.git.byOrigin.discovery, 0);
  assert.strictEqual(snapshot.git.byOrigin.other, 0);
  assert.strictEqual(snapshot.git.byOrigin.refresh, 7);
  assert.strictEqual(snapshot.git.calls, 7);
  if (requireChangedFiles) assert.strictEqual(outputs.files.length > 0, true);
  assert.strictEqual(outputs.branches.length > 0, true);
  assert.strictEqual(outputs.tags.length > 0, true);
  assert.strictEqual(outputs.remotes.length > 0, true);
  assert.strictEqual(outputs.commits.length > 0, true);
  assert.deepStrictEqual(Object.keys(snapshot.git.byCommand).sort(), ['branch', 'for-each-ref', 'log', 'remote', 'stash', 'status', 'worktree'].sort());
}

async function runSelectedRefreshBatch(gitService, metrics, repository, requireChangedFiles = true) {
  gitService.setActiveWorkspaceRoot(repository);
  metrics.resetPerformanceMetricsForTest();
  const started = performance.now();
  const [files, branches, tags, remotes, commits, stashes] = await Promise.all([
    gitService.changedFiles(),
    gitService.branches(),
    gitService.tags(),
    gitService.remotes(),
    gitService.commits(),
    gitService.stashes()
  ]);
  const snapshot = metrics.performanceSnapshot();
  const outputs = { files, branches, tags, remotes, commits, stashes };
  assertRefreshBatch(snapshot, outputs, requireChangedFiles);
  return {
    outputs,
    timing: timingReport(started, snapshot),
    git: gitAttribution(snapshot)
  };
}

async function runDiscovery(gitService, metrics, vscodeStub, { workspaceRoot, includedRepositories, ignoredRepositories }) {
  vscodeStub.setWorkspaceFolders([{ path: workspaceRoot, name: 'matrix-workspace' }]);
  vscodeStub.setGitConfiguration({
    repositoryScanMaxDepth: DISCOVERY_SCAN_MAX_DEPTH,
    repositoryScanIgnoredFolders: DISCOVERY_IGNORED_FOLDERS
  });
  gitService.setActiveWorkspaceRoot(undefined);
  metrics.resetPerformanceMetricsForTest();
  const started = performance.now();
  const discovered = await gitService.discoverWorkspaceRepositories();
  const snapshot = metrics.performanceSnapshot();
  const expectedNames = includedRepositories.map(repository => path.basename(repository)).sort();
  const ignoredNames = ignoredRepositories.map(repository => path.basename(repository)).sort();
  assert.deepStrictEqual(discovered.map(repository => repository.name), expectedNames);
  assert.strictEqual(discovered.length, includedRepositories.length);
  assert(discovered.every(repository => repository.workspaceFolder === 'matrix-workspace'));
  assert(discovered.every(repository => !ignoredNames.includes(repository.name)), 'ignored repositories must not be discovered');
  assert(discovered.every(repository => repository.branch === 'main'));
  assert(discovered.every(repository => repository.changeCount === 1));
  assert.deepStrictEqual(snapshot.discovery, {
    calls: 1,
    completedCalls: 1,
    repositoriesObserved: includedRepositories.length,
    maxRepositoriesObserved: includedRepositories.length
  });
  assert.strictEqual(snapshot.git.byOrigin.discovery, 1 + includedRepositories.length * 3);
  assert.strictEqual(snapshot.git.byOrigin.refresh, 0);
  assert.strictEqual(snapshot.git.byOrigin.other, 0);
  return {
    repositoryCount: includedRepositories.length,
    discoveredCount: discovered.length,
    discoveredNames: discovered.map(repository => repository.name),
    ignoredRepositoryNames: ignoredNames,
    timing: timingReport(started, snapshot),
    git: gitAttribution(snapshot)
  };
}

async function runSmallBaseline(gitService, metrics, vscodeStub) {
  const workspaceRoot = makeTempDirectory('small-workspace');
  const repository = path.join(workspaceRoot, 'included-repositories', 'repo-00');
  createRepository(repository, 12);
  addBaselineMetadata(repository);
  modifyOneFile(repository);
  const discovery = await runDiscovery(gitService, metrics, vscodeStub, {
    workspaceRoot,
    includedRepositories: [repository],
    ignoredRepositories: []
  });
  const refresh = await runSelectedRefreshBatch(gitService, metrics, repository);
  assert.deepStrictEqual(refresh.outputs.files.map(file => file.xy), [' M']);
  return {
    fixture: { repositories: 1, trackedFiles: 12, modifiedFiles: 1 },
    discovery: {
      repositoryCount: discovery.repositoryCount,
      discoveredCount: discovery.discoveredCount,
      timing: discovery.timing,
      git: discovery.git
    },
    refresh: {
      parsedChangedFiles: refresh.outputs.files.length,
      timing: refresh.timing,
      git: refresh.git
    }
  };
}

async function runMixedStatus(gitService, metrics) {
  const repository = createRepository(makeTempDirectory('mixed'), 5);
  modifyOneFile(repository, 0);
  runGit(repository, 'add', '--', 'src/tracked-0000.txt');
  modifyOneFile(repository, 1);
  fs.unlinkSync(path.join(repository, 'src', 'tracked-0002.txt'));
  runGit(repository, 'mv', 'src/tracked-0003.txt', 'src/renamed-0003.txt');
  writeFixtureFile(repository, 'src/untracked.txt', 'untracked fixture\n');
  gitService.setActiveWorkspaceRoot(repository);
  metrics.resetPerformanceMetricsForTest();
  const started = performance.now();
  const files = await gitService.changedFiles();
  const snapshot = metrics.performanceSnapshot();
  const expectedEntries = [
    { path: 'src/renamed-0003.txt', xy: 'R ', staged: true, untracked: false },
    { path: 'src/tracked-0000.txt', xy: 'M ', staged: true, untracked: false },
    { path: 'src/tracked-0001.txt', xy: ' M', staged: false, untracked: false },
    { path: 'src/tracked-0002.txt', xy: ' D', staged: false, untracked: false },
    { path: 'src/untracked.txt', xy: '??', staged: false, untracked: true }
  ].sort((a, b) => a.path.localeCompare(b.path));
  const actualEntries = files.map(file => ({ path: file.path, xy: file.xy, staged: file.staged, untracked: file.untracked })).sort((a, b) => a.path.localeCompare(b.path));
  assert.deepStrictEqual(actualEntries, expectedEntries);
  assert.strictEqual(snapshot.git.byOrigin.refresh, 1);
  assert.strictEqual(snapshot.git.byOrigin.discovery, 0);
  assert.strictEqual(snapshot.git.byOrigin.other, 0);
  return {
    fixture: { repositories: 1, trackedFiles: 5, statusEntries: expectedEntries.length },
    semanticStatusEntries: expectedEntries,
    parsedChangedFiles: actualEntries.length,
    timing: timingReport(started, snapshot),
    git: gitAttribution(snapshot),
    conflictCoverage: 'excluded: this scenario has no active merge/rebase operation and makes no conflict-status claim'
  };
}

async function runLargeChangeSet(gitService, metrics) {
  const repository = createRepository(makeTempDirectory('large'), LARGE_TRACKED_FILES);
  for (let index = 0; index < LARGE_TRACKED_FILES; index++) {
    const fileName = `tracked-${String(index).padStart(4, '0')}.txt`;
    fs.appendFileSync(path.join(repository, 'src', fileName), `changed ${index}\n`);
  }
  gitService.setActiveWorkspaceRoot(repository);
  metrics.resetPerformanceMetricsForTest();
  const started = performance.now();
  const files = await gitService.changedFiles();
  const snapshot = metrics.performanceSnapshot();
  const expectedPaths = Array.from({ length: LARGE_TRACKED_FILES }, (_unused, index) => `src/tracked-${String(index).padStart(4, '0')}.txt`);
  const actualEntries = files.map(file => ({ path: file.path, xy: file.xy, staged: file.staged, untracked: file.untracked })).sort((a, b) => a.path.localeCompare(b.path));
  assert.strictEqual(new Set(files.map(file => file.path)).size, LARGE_TRACKED_FILES);
  assert.deepStrictEqual(actualEntries, expectedPaths.map(filePath => ({ path: filePath, xy: ' M', staged: false, untracked: false })));
  assert.strictEqual(snapshot.git.calls, 1);
  assert.strictEqual(snapshot.git.byOrigin.refresh, 1);
  return {
    fixture: { repositories: 1, trackedFiles: LARGE_TRACKED_FILES, changedFiles: LARGE_TRACKED_FILES },
    parsedChangedFiles: actualEntries.length,
    exactPathSetVerified: true,
    statusMapping: 'every generated tracked path maps to unstaged status M with staged=false and untracked=false',
    timing: timingReport(started, snapshot),
    git: gitAttribution(snapshot)
  };
}

async function runMultiRepoDiscovery(gitService, metrics, vscodeStub) {
  const workloads = [];
  for (const count of MULTI_REPO_COUNTS) {
    const workspace = makeTempDirectory(`multi-${count}-workspace`);
    const repositories = [];
    const ignoredRepositories = [];
    for (let index = 0; index < count; index++) {
      const repository = path.join(workspace, 'included-repositories', `repo-${String(index).padStart(2, '0')}`);
      createRepository(repository, 3);
      addBaselineMetadata(repository);
      modifyOneFile(repository);
      repositories.push(repository);
      const ignoredRepository = path.join(workspace, 'ignored-repositories', `ignored-${String(index).padStart(2, '0')}`);
      createRepository(ignoredRepository, 3);
      modifyOneFile(ignoredRepository);
      ignoredRepositories.push(ignoredRepository);
    }
    const discovery = await runDiscovery(gitService, metrics, vscodeStub, {
      workspaceRoot: workspace,
      includedRepositories: repositories,
      ignoredRepositories
    });
    const selectedIndex = Math.floor(count / 2);
    const selected = repositories[selectedIndex];
    const refresh = await runSelectedRefreshBatch(gitService, metrics, selected);
    assert.strictEqual(refresh.outputs.files.length, 1);
    workloads.push({
      workspaceRepositories: count,
      deterministicDiscovery: {
        discoveredCount: discovery.discoveredCount,
        sortedNames: discovery.discoveredNames,
        ignoredNames: discovery.ignoredRepositoryNames
      },
      selectedRepository: 'fixture-selected-by-deterministic-index',
      selectedRepoRefresh: {
        parsedChangedFiles: refresh.outputs.files.length,
        timing: refresh.timing,
        git: refresh.git
      },
      discovery: {
        timing: discovery.timing,
        git: discovery.git
      }
    });
  }
  return { workloads };
}

async function runRefHistoryHeavy(gitService, metrics) {
  const repository = createRepository(makeTempDirectory('history'), 1);
  for (let index = 0; index < HISTORY_COMMITS; index++) {
    runGit(repository, 'commit', '--quiet', '--allow-empty', '-m', `history fixture ${String(index).padStart(3, '0')}`);
  }
  for (let index = 0; index < HISTORY_BRANCHES; index++) {
    runGit(repository, 'branch', `fixture-branch-${String(index).padStart(3, '0')}`);
  }
  for (let index = 0; index < HISTORY_TAGS; index++) {
    runGit(repository, 'tag', `fixture-tag-${String(index).padStart(3, '0')}`);
  }
  for (let index = 0; index < 3; index++) {
    runGit(repository, 'remote', 'add', `fixture-remote-${index}`, `https://example.invalid/lazygitvs-remote-${index}.git`);
  }
  const refCount = runGit(repository, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean).length;
  const refresh = await runSelectedRefreshBatch(gitService, metrics, repository, false);
  assert.strictEqual(refresh.outputs.branches.length, HISTORY_BRANCHES + 2);
  assert.strictEqual(refresh.outputs.tags.length, HISTORY_TAGS);
  assert.strictEqual(refresh.outputs.remotes.length, 3);
  assert.strictEqual(refresh.outputs.commits.length, 80);
  assert.strictEqual(refCount, HISTORY_BRANCHES + 1 + HISTORY_TAGS);
  return {
    fixture: {
      repositories: 1,
      commits: HISTORY_COMMITS + 1,
      localBranches: HISTORY_BRANCHES + 1,
      tags: HISTORY_TAGS,
      remotes: 3,
      refs: refCount
    },
    parsed: {
      branches: refresh.outputs.branches.length,
      tags: refresh.outputs.tags.length,
      remotes: refresh.outputs.remotes.length,
      commits: refresh.outputs.commits.length
    },
    timing: refresh.timing,
    git: refresh.git
  };
}

async function runColdWarm(gitService, metrics) {
  const repository = createRepository(makeTempDirectory('cold-warm'), 12);
  addBaselineMetadata(repository);
  modifyOneFile(repository);
  const cold = await runSelectedRefreshBatch(gitService, metrics, repository);
  const warm = [];
  for (let index = 0; index < WARM_SAMPLES; index++) {
    warm.push(await runSelectedRefreshBatch(gitService, metrics, repository));
  }
  const warmWallTimes = warm.map(sample => sample.timing.batchWallMs).sort((a, b) => a - b);
  const medianIndex = Math.floor(warmWallTimes.length / 2);
  const p95Index = Math.max(0, Math.ceil(warmWallTimes.length * 0.95) - 1);
  assert.strictEqual(warm.length, WARM_SAMPLES);
  return {
    fixture: { repositories: 1, trackedFiles: 12, modifiedFiles: 1 },
    samples: {
      cold: cold.timing,
      warm: warm.map(sample => sample.timing)
    },
    informational: {
      warmSampleCount: WARM_SAMPLES,
      warmBatchWallMedianMs: warmWallTimes[medianIndex],
      warmBatchWallP95Ms: warmWallTimes[p95Index],
      wallClockAcceptance: 'informational only; no machine-time pass/fail budget'
    }
  };
}

async function runRefreshStorm(metrics, RefreshCoordinator) {
  metrics.resetPerformanceMetricsForTest();
  const coordinator = new RefreshCoordinator();
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const runs = [];
  const run = async updatePreview => {
    runs.push(updatePreview);
    if (runs.length === 1) {
      firstStarted.resolve();
      await releaseFirst.promise;
    }
  };
  const started = performance.now();
  const requests = [coordinator.request(false, run)];
  await firstStarted.promise;
  for (let index = 0; index < STORM_BURST_REQUESTS; index++) {
    requests.push(coordinator.request(index % 10 === 0, run));
  }
  releaseFirst.resolve();
  await Promise.all(requests);
  const snapshot = metrics.performanceSnapshot();
  const stats = coordinator.stats();
  assert.deepStrictEqual(stats, {
    requests: STORM_BURST_REQUESTS + 1,
    runs: 2,
    coalescedRequests: STORM_BURST_REQUESTS,
    previewRequests: 12
  });
  assert.deepStrictEqual(runs, [false, true]);
  assert.deepStrictEqual(snapshot.refresh, stats);
  assert.strictEqual(snapshot.git.calls, 0);
  assert.strictEqual(snapshot.git.subprocessElapsedSumMs, 0);
  assert.deepStrictEqual(snapshot.git.byCommand, {});
  for (const origin of Object.keys(snapshot.git.byOrigin)) assert.strictEqual(snapshot.git.byOrigin[origin], 0);
  return {
    requested: stats.requests,
    actualRuns: stats.runs,
    coalescedRequests: stats.coalescedRequests,
    avoidedRuns: stats.requests - stats.runs,
    previewRequests: stats.previewRequests,
    runPreviewArguments: runs,
    timing: {
      batchWallMs: roundMs(performance.now() - started),
      subprocessElapsedSumMs: 0
    },
    note: 'coordinator-only workload; no Git subprocesses are expected'
  };
}

function cleanupFixtures() {
  let removed = true;
  for (const fixture of tempFixtures) {
    try {
      fs.rmSync(fixture, { recursive: true, force: true });
      removed &&= !fs.existsSync(fixture);
    } catch {
      removed = false;
    }
  }
  return removed;
}

function sanitizeError(error) {
  let cause = String(error?.message || error).replace(/[\r\n]+/g, ' ');
  const scrubbers = [
    ...Array.from(tempFixtures, fixture => [fixture, '<temporary-fixture>']),
    [root, '<repository>'],
    [os.tmpdir(), '<temporary-root>']
  ].filter(([needle]) => needle).sort((a, b) => b[0].length - a[0].length);
  for (const [needle, replacement] of scrubbers) cause = cause.split(needle).join(replacement);
  const hasAbsolutePath = /(?:^|[\s("'=])(?:\/|[A-Za-z]:[\\/])/.test(cause);
  if (hasAbsolutePath) cause = '<sanitized cause>';
  return `scenario matrix failed: ${cause.slice(0, 240) || '<sanitized cause>'}`;
}

async function runForcedFailurePrivacyProbe() {
  const fixture = makeTempDirectory('privacy-probe');
  throw new Error(`forced failure repository=${root} fixture=${fixture} tmpdir=${os.tmpdir()}`);
}

async function runSignalCleanupProbe() {
  makeTempDirectory('sigterm-probe');
  process.stdout.write('sigterm-probe-ready\n');
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

function installSignalCleanup(vscodeStub) {
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return true;
    cleaned = true;
    let restored = true;
    try { vscodeStub.restore(); } catch { restored = false; }
    return restored && cleanupFixtures();
  };
  const signalCode = { SIGINT: 2, SIGTERM: 15 };
  const handlers = new Map();
  const uninstall = () => {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
    handlers.clear();
  };
  for (const signal of Object.keys(signalCode)) {
    const handler = () => {
      cleanup();
      uninstall();
      process.exit(128 + signalCode[signal]);
    };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
  return { cleanup, uninstall };
}

async function main(vscodeStub, lifecycle) {
  try {
    if (process.argv.includes('--probe-failure-privacy')) {
      await runForcedFailurePrivacyProbe();
      return undefined;
    }
    if (process.argv.includes('--probe-sigterm-cleanup')) {
      await runSignalCleanupProbe();
      return undefined;
    }
    const metrics = require(path.join(root, 'out', 'performanceMetrics'));
    const gitService = require(path.join(root, 'out', 'gitService'));
    const { RefreshCoordinator } = require(path.join(root, 'out', 'refreshCoordinator'));
    const scenarios = [];
    scenarios.push({ id: 'small-baseline', ...(await runSmallBaseline(gitService, metrics, vscodeStub)) });
    scenarios.push({ id: 'mixed-status', ...(await runMixedStatus(gitService, metrics)) });
    scenarios.push({ id: 'large-real-change-set', ...(await runLargeChangeSet(gitService, metrics)) });
    scenarios.push({ id: 'multi-repo-discovery', ...(await runMultiRepoDiscovery(gitService, metrics, vscodeStub)) });
    scenarios.push({ id: 'ref-history-heavy', ...(await runRefHistoryHeavy(gitService, metrics)) });
    scenarios.push({ id: 'refresh-storm', ...(await runRefreshStorm(metrics, RefreshCoordinator)) });
    scenarios.push({ id: 'cold-warm-selected-refresh', ...(await runColdWarm(gitService, metrics)) });
    const cleanupVerified = lifecycle.cleanup();
    assert.strictEqual(cleanupVerified, true);
    return JSON.stringify({
      schemaVersion: 1,
      benchmark: 'lazygitvs-git-performance-scenario-matrix',
      execution: {
        localOnly: true,
        includedInNpmTest: false,
        includedInCi: false,
        wallTimes: 'informational only; semantic/workload/cleanup/coalescing assertions are the gates'
      },
      scenarios,
      privacy: {
        temporaryFixtures: 'generated real Git repositories only',
        absolutePathsEmitted: false,
        userRepositoryFilenamesEmitted: false,
        commitContentEmitted: false,
        networkCalls: false
      },
      cleanup: { temporaryFixturesRemoved: cleanupVerified }
    }, null, 2);
  } finally {
    lifecycle.cleanup();
  }
}

const vscodeStub = installVscodeStub();
const lifecycle = installSignalCleanup(vscodeStub);
main(vscodeStub, lifecycle).then(output => {
  lifecycle.uninstall();
  if (output) console.log(output);
}).catch(error => {
  lifecycle.cleanup();
  lifecycle.uninstall();
  console.error(sanitizeError(error));
  process.exitCode = 1;
});
