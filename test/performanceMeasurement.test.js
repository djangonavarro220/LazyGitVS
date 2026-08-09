const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const metrics = require('../out/performanceMetrics');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const extension = fs.readFileSync(path.join(root, 'src', 'extension.ts'), 'utf8');
const gitService = fs.readFileSync(path.join(root, 'src', 'gitService.ts'), 'utf8');
const benchmark = fs.readFileSync(path.join(root, 'scripts', 'benchmark-performance.js'), 'utf8');

metrics.resetPerformanceMetricsForTest();
metrics.recordDiscoveryStarted();
metrics.recordDiscoveryCompleted(4);
metrics.recordGitCall('status', 'discovery', 1.5);
metrics.recordGitCall('status', 'refresh', 2.5);
metrics.recordRefreshRequest(false, false);
metrics.recordRefreshRequest(true, true);
metrics.recordRefreshRun();
metrics.recordRenderFanout('all', 8);
metrics.recordRenderFanout('active', 1);
metrics.recordPanelRender('files');
metrics.recordPanelRender('branches');
metrics.recordInputMessage('move', 'files');
metrics.recordInputMessage('move', 'files');

const snapshot = metrics.performanceSnapshot();
assert.deepStrictEqual(snapshot.discovery, {
  calls: 1,
  completedCalls: 1,
  repositoriesObserved: 4,
  maxRepositoriesObserved: 4
});
assert.deepStrictEqual(snapshot.git, {
  calls: 2,
  subprocessElapsedSumMs: 4,
  byCommand: { status: 2 },
  byOrigin: { discovery: 1, other: 0, refresh: 1 }
});
assert.deepStrictEqual(snapshot.refresh, {
  requests: 2,
  runs: 1,
  coalescedRequests: 1,
  previewRequests: 1
});
assert.deepStrictEqual(snapshot.render, {
  allCalls: 1,
  activeCalls: 1,
  focusedCalls: 0,
  requestedPanelRenders: 9,
  panelRenders: 2,
  byPanel: { branches: 1, files: 1 }
});
assert.deepStrictEqual(snapshot.input, {
  messages: 2,
  byType: { move: 2 },
  byPanel: { files: 2 }
});
assert(Object.isFrozen(snapshot));
assert(Object.isFrozen(snapshot.git.byCommand));

assert.strictEqual(pkg.version, '0.1.104');
assert.strictEqual(pkg.scripts['benchmark:performance'], 'npm run compile && node scripts/benchmark-performance.js');
assert(extension.includes("performance: performanceSnapshot()"), 'health dump must expose performance counters');
assert(extension.includes('recordInputMessage(type, panel);'), 'webview input messages must be counted at the host boundary');
assert(gitService.includes("recordGitCall(args[0] ?? '<empty>', 'discovery'"), 'discovery Git subprocesses must be attributable separately');
assert(gitService.includes("origin: PerformanceGitOrigin = 'other'"), 'non-refresh Git operations must not be mislabeled as refresh work');
assert(gitService.includes("return git(args, cwd, envOverrides, 'refresh');"), 'refresh query batch must be attributable as refresh work');
assert(benchmark.includes("wallClock: 'informational only; no wall-clock gate in this benchmark'"), 'the benchmark must use deterministic count gates instead of a fragile wall-clock budget');

console.log('performanceMeasurement tests passed');
