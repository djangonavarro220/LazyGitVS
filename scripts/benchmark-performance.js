#!/usr/bin/env node
const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const BASELINE_VERSION = '0.1.104';
const FIXTURE_REPOSITORIES = 1;
const EXPECTED_DISCOVERY_GIT_CALLS = 3;
const EXPECTED_REFRESH_GIT_CALLS = 7;
const EXPECTED_TOTAL_GIT_CALLS = EXPECTED_DISCOVERY_GIT_CALLS + EXPECTED_REFRESH_GIT_CALLS;

assert.strictEqual(pkg.version, BASELINE_VERSION, `benchmark is pinned to LazyGitVS ${BASELINE_VERSION}`);

function runGit(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed:\n${result.stderr}`);
  return result.stdout;
}

function makeFixture() {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'lgvs-perf-baseline-'));
  runGit(fixture, 'init');
  runGit(fixture, 'config', 'user.email', 'lgvs@example.test');
  runGit(fixture, 'config', 'user.name', 'LazyGitVS benchmark');
  for (let index = 0; index < 12; index++) {
    const file = path.join(fixture, 'src', `file-${String(index).padStart(2, '0')}.ts`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `export const value${index} = ${index};\n`);
  }
  runGit(fixture, 'add', '.');
  runGit(fixture, 'commit', '-m', 'performance baseline');
  fs.appendFileSync(path.join(fixture, 'src', 'file-00.ts'), 'export const changed = true;\n');
  runGit(fixture, 'branch', 'feature/benchmark');
  runGit(fixture, 'tag', 'v0.1.104-benchmark');
  runGit(fixture, 'remote', 'add', 'origin', 'https://example.invalid/lazygitvs-benchmark.git');
  return fixture;
}

function installVscodeStub(fixture) {
  const vscode = {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: fixture }, name: 'benchmark' }],
      getWorkspaceFolder: () => ({ name: 'benchmark' }),
      getConfiguration: () => ({ get: (_key, fallback) => fallback }),
      findFiles: async () => []
    },
    extensions: { getExtension: () => undefined },
    RelativePattern: class RelativePattern {
      constructor(base, pattern) { this.base = base; this.pattern = pattern; }
    }
  };
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain);
  };
  return () => { Module._load = originalLoad; };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function measureRefreshComponents(fixture, performanceApi, gitService) {
  const started = performance.now();
  const discovered = await gitService.discoverWorkspaceRepositories();
  assert.strictEqual(discovered.length, FIXTURE_REPOSITORIES);
  const [files, branches, tags, remotes, commits, stashes] = await Promise.all([
    gitService.changedFiles(),
    gitService.branches(),
    gitService.tags(),
    gitService.remotes(),
    gitService.commits(),
    gitService.stashes()
  ]);
  assert(files.length > 0 && branches.length > 0 && tags.length > 0 && remotes.length > 0 && commits.length > 0);
  void stashes;
  const snapshot = performanceApi.performanceSnapshot();
  assert.deepStrictEqual(snapshot.discovery, {
    calls: 1,
    completedCalls: 1,
    repositoriesObserved: FIXTURE_REPOSITORIES,
    maxRepositoriesObserved: FIXTURE_REPOSITORIES
  });
  assert.strictEqual(snapshot.git.calls, EXPECTED_TOTAL_GIT_CALLS);
  assert.strictEqual(snapshot.git.byOrigin.discovery, EXPECTED_DISCOVERY_GIT_CALLS);
  assert.strictEqual(snapshot.git.byOrigin.refresh, EXPECTED_REFRESH_GIT_CALLS);
  assert.strictEqual(snapshot.git.byOrigin.other, 0);
  assert.deepStrictEqual(snapshot.git.byCommand, {
    'branch': 2,
    'for-each-ref': 1,
    'log': 1,
    'remote': 1,
    'rev-parse': 1,
    'stash': 1,
    'status': 2,
    'worktree': 1
  });
  return { elapsedMs: performance.now() - started, snapshot };
}

async function measureRefreshBurst(performanceApi, RefreshCoordinator) {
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
  const initial = coordinator.request(false, run);
  await firstStarted.promise;
  const burst = Array.from({ length: 8 }, (_unused, index) => coordinator.request(index === 7, run));
  releaseFirst.resolve();
  await Promise.all([initial, ...burst]);
  const snapshot = performanceApi.performanceSnapshot();
  assert.deepStrictEqual(coordinator.stats(), {
    requests: 9,
    runs: 2,
    coalescedRequests: 8,
    previewRequests: 1
  });
  assert.deepStrictEqual({ requests: snapshot.refresh.requests, runs: snapshot.refresh.runs, coalescedRequests: snapshot.refresh.coalescedRequests, previewRequests: snapshot.refresh.previewRequests }, {
    requests: 9,
    runs: 2,
    coalescedRequests: 8,
    previewRequests: 1
  });
  assert.deepStrictEqual(runs, [false, true]);
  return { runs, stats: coordinator.stats() };
}

async function main() {
  const fixture = makeFixture();
  const restoreVscode = installVscodeStub(fixture);
  try {
    const performanceApi = require(path.join(root, 'out', 'performanceMetrics'));
    const gitService = require(path.join(root, 'out', 'gitService'));
    const { RefreshCoordinator } = require(path.join(root, 'out', 'refreshCoordinator'));
    performanceApi.resetPerformanceMetricsForTest();
    gitService.setActiveWorkspaceRoot(fixture);
    const refresh = await measureRefreshComponents(fixture, performanceApi, gitService);
    performanceApi.resetPerformanceMetricsForTest();
    const burst = await measureRefreshBurst(performanceApi, RefreshCoordinator);
    const result = {
      benchmark: 'lazygitvs-refresh-performance-baseline',
      baselineVersion: BASELINE_VERSION,
      fixture: { repositories: FIXTURE_REPOSITORIES, trackedFiles: 12, changedFiles: 1 },
      measurements: {
        discoveryAndGitComponents: {
          discovery: {
            calls: refresh.snapshot.discovery.calls,
            completedCalls: refresh.snapshot.discovery.completedCalls,
            repositoriesObserved: refresh.snapshot.discovery.repositoriesObserved,
            gitCalls: refresh.snapshot.git.byOrigin.discovery
          },
          gitBatch: {
            totalCalls: refresh.snapshot.git.calls,
            refreshCalls: refresh.snapshot.git.byOrigin.refresh,
            byCommand: refresh.snapshot.git.byCommand
          },
          componentBatchWallMs: refresh.elapsedMs,
          subprocessElapsedSumMs: refresh.snapshot.git.subprocessElapsedSumMs
        },
        burstCoalescing: burst.stats
      },
      budgets: {
        discoveryCalls: 1,
        discoveryGitCalls: EXPECTED_DISCOVERY_GIT_CALLS,
        refreshGitCalls: EXPECTED_REFRESH_GIT_CALLS,
        totalGitCalls: EXPECTED_TOTAL_GIT_CALLS,
        burstRefreshRuns: 2,
        burstCoalescedRequests: 8,
        wallClock: 'informational only; no wall-clock gate in this benchmark'
      }
    };
    console.log(JSON.stringify(result, null, 2));
  } finally {
    restoreVscode();
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
