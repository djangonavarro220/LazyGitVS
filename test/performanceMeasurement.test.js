const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const metrics = require('../out/performanceMetrics');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const extension = fs.readFileSync(path.join(root, 'src', 'extension.ts'), 'utf8');
const gitService = fs.readFileSync(path.join(root, 'src', 'gitService.ts'), 'utf8');
const benchmark = fs.readFileSync(path.join(root, 'scripts', 'benchmark-performance.js'), 'utf8');
const scenarioRunnerPath = path.join(root, 'scripts', 'benchmark-performance-scenarios.js');
const scenarioRunner = fs.readFileSync(scenarioRunnerPath, 'utf8');
const workflowDir = path.join(root, '.github', 'workflows');
const workflowFiles = fs.readdirSync(workflowDir).filter(file => /\.(?:yml|yaml)$/.test(file)).sort();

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
assert.strictEqual(pkg.scripts['benchmark:performance:scenarios'], 'npm run compile && node scripts/benchmark-performance-scenarios.js');
assert(!pkg.scripts.test.includes('benchmark:performance:scenarios'), 'the heavy scenario matrix must stay out of npm test');
assert(workflowFiles.includes('ci.yml'), 'the CI workflow must be inspected');
assert(workflowFiles.includes('publish.yml'), 'the publish workflow must be inspected');
for (const workflowFile of workflowFiles) {
  const workflow = fs.readFileSync(path.join(workflowDir, workflowFile), 'utf8');
  assert(!workflow.includes('benchmark:performance:scenarios'), `the heavy scenario matrix must stay out of ${workflowFile}`);
}
assert(scenarioRunner.includes("process.on(signal, handler)"), 'scenario cleanup must install process signal handlers');
assert(scenarioRunner.includes("const signalCode = { SIGINT: 2, SIGTERM: 15 }"), 'scenario cleanup must cover SIGINT and SIGTERM');
assert(scenarioRunner.includes('process.exit(128 + signalCode[signal])'), 'signal cleanup must use conventional nonzero exit codes');
assert(scenarioRunner.includes("process.argv.includes('--probe-failure-privacy')"), 'privacy probe must remain directly runnable');
assert(extension.includes("performance: performanceSnapshot()"), 'health dump must expose performance counters');
assert(extension.includes('recordInputMessage(type, panel);'), 'webview input messages must be counted at the host boundary');
assert(gitService.includes("recordGitCall(args[0] ?? '<empty>', 'discovery'"), 'discovery Git subprocesses must be attributable separately');
assert(gitService.includes("origin: PerformanceGitOrigin = 'other'"), 'non-refresh Git operations must not be mislabeled as refresh work');
assert(gitService.includes("return git(args, cwd, envOverrides, 'refresh');"), 'refresh query batch must be attributable as refresh work');
assert(benchmark.includes("wallClock: 'informational only; no wall-clock gate in this benchmark'"), 'the benchmark must use deterministic count gates instead of a fragile wall-clock budget');

const privacyProbeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lgvs-custom-tmp-'));
try {
  const probe = spawnSync(process.execPath, [scenarioRunnerPath, '--probe-failure-privacy'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: privacyProbeRoot, TMP: privacyProbeRoot, TEMP: privacyProbeRoot }
  });
  const probeOutput = `${probe.stdout || ''}${probe.stderr || ''}`;
  assert.strictEqual(probe.status, 1, 'forced privacy probe must fail deterministically');
  assert(!probeOutput.includes(root), 'failure output must not contain the repository root');
  assert(!probeOutput.includes(privacyProbeRoot), 'failure output must not contain the custom TMPDIR');
  assert(!/(?:^|[\s("'=])(?:\/|[A-Za-z]:[\\/])/.test(probeOutput), 'failure output must not contain an absolute path');
} finally {
  fs.rmSync(privacyProbeRoot, { recursive: true, force: true });
}

console.log('performanceMeasurement tests passed');
