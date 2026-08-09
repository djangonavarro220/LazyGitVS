export type PerformanceGitOrigin = 'discovery' | 'refresh' | 'other';
export type PerformanceRenderKind = 'all' | 'active' | 'focused';

export type PerformanceSnapshot = Readonly<{
  schemaVersion: 1;
  discovery: Readonly<{
    calls: number;
    completedCalls: number;
    repositoriesObserved: number;
    maxRepositoriesObserved: number;
  }>;
  git: Readonly<{
    calls: number;
    subprocessElapsedSumMs: number;
    byCommand: Readonly<Record<string, number>>;
    byOrigin: Readonly<Record<PerformanceGitOrigin, number>>;
  }>;
  refresh: Readonly<{
    requests: number;
    runs: number;
    coalescedRequests: number;
    previewRequests: number;
  }>;
  render: Readonly<{
    allCalls: number;
    activeCalls: number;
    focusedCalls: number;
    requestedPanelRenders: number;
    panelRenders: number;
    byPanel: Readonly<Record<string, number>>;
  }>;
  input: Readonly<{
    messages: number;
    byType: Readonly<Record<string, number>>;
    byPanel: Readonly<Record<string, number>>;
  }>;
}>;

type MutablePerformanceState = {
  discovery: {
    calls: number;
    completedCalls: number;
    repositoriesObserved: number;
    maxRepositoriesObserved: number;
  };
  git: {
    calls: number;
    subprocessElapsedSumMs: number;
    byCommand: Record<string, number>;
    byOrigin: Record<PerformanceGitOrigin, number>;
  };
  refresh: {
    requests: number;
    runs: number;
    coalescedRequests: number;
    previewRequests: number;
  };
  render: {
    allCalls: number;
    activeCalls: number;
    focusedCalls: number;
    requestedPanelRenders: number;
    panelRenders: number;
    byPanel: Record<string, number>;
  };
  input: {
    messages: number;
    byType: Record<string, number>;
    byPanel: Record<string, number>;
  };
};

function freshState(): MutablePerformanceState {
  return {
    discovery: { calls: 0, completedCalls: 0, repositoriesObserved: 0, maxRepositoriesObserved: 0 },
    git: { calls: 0, subprocessElapsedSumMs: 0, byCommand: {}, byOrigin: { discovery: 0, refresh: 0, other: 0 } },
    refresh: { requests: 0, runs: 0, coalescedRequests: 0, previewRequests: 0 },
    render: { allCalls: 0, activeCalls: 0, focusedCalls: 0, requestedPanelRenders: 0, panelRenders: 0, byPanel: {} },
    input: { messages: 0, byType: {}, byPanel: {} }
  };
}

let state = freshState();

function increment(map: Record<string, number>, key: string, amount = 1) {
  map[key] = (map[key] ?? 0) + amount;
}

function sortedCounts(map: Record<string, number>): Readonly<Record<string, number>> {
  return Object.freeze(Object.fromEntries(Object.keys(map).sort().map(key => [key, map[key]])));
}

export function recordDiscoveryStarted() {
  state.discovery.calls++;
}

export function recordDiscoveryCompleted(repositoryCount: number) {
  const count = Math.max(0, Math.trunc(repositoryCount));
  state.discovery.completedCalls++;
  state.discovery.repositoriesObserved += count;
  state.discovery.maxRepositoriesObserved = Math.max(state.discovery.maxRepositoriesObserved, count);
}

export function recordGitCall(command: string, origin: PerformanceGitOrigin, elapsedMs = 0) {
  state.git.calls++;
  state.git.subprocessElapsedSumMs += Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : 0;
  increment(state.git.byCommand, command || '<empty>');
  state.git.byOrigin[origin]++;
}

export function recordRefreshRequest(updatePreview: boolean, coalesced: boolean) {
  state.refresh.requests++;
  if (updatePreview) state.refresh.previewRequests++;
  if (coalesced) state.refresh.coalescedRequests++;
}

export function recordRefreshRun() {
  state.refresh.runs++;
}

export function recordRenderFanout(kind: PerformanceRenderKind, requestedPanelRenders: number) {
  if (kind === 'all') state.render.allCalls++;
  else if (kind === 'active') state.render.activeCalls++;
  else state.render.focusedCalls++;
  state.render.requestedPanelRenders += Math.max(0, Math.trunc(requestedPanelRenders));
}

export function recordPanelRender(panel: string) {
  state.render.panelRenders++;
  increment(state.render.byPanel, panel);
}

export function recordInputMessage(type: string, panel: string) {
  state.input.messages++;
  increment(state.input.byType, type || '<empty>');
  increment(state.input.byPanel, panel || '<empty>');
}

export function performanceSnapshot(): PerformanceSnapshot {
  const snapshot = {
    schemaVersion: 1 as const,
    discovery: Object.freeze({ ...state.discovery }),
    git: Object.freeze({
      calls: state.git.calls,
      subprocessElapsedSumMs: state.git.subprocessElapsedSumMs,
      byCommand: sortedCounts(state.git.byCommand),
      byOrigin: Object.freeze({ ...state.git.byOrigin })
    }),
    refresh: Object.freeze({ ...state.refresh }),
    render: Object.freeze({
      ...state.render,
      byPanel: sortedCounts(state.render.byPanel)
    }),
    input: Object.freeze({
      messages: state.input.messages,
      byType: sortedCounts(state.input.byType),
      byPanel: sortedCounts(state.input.byPanel)
    })
  };
  return Object.freeze(snapshot);
}

export function resetPerformanceMetricsForTest() {
  state = freshState();
}
