'use strict';

const assert = require('assert');
const {
  BranchesWebviewResolutionError,
  CdpSessionCleanupError,
  resolveBranches,
  resolveBranchesFromDirectTargets,
  withTargetSession
} = require('../scripts/dogfood/cdp-webview-target');

function target(targetId, type, title) {
  return { targetId, type, title: title || targetId, url: `vscode-webview://${targetId}` };
}

function panelSnapshot({ label = 'Branches', rows = [], hasFocus = true } = {}) {
  return {
    matched: label === 'Branches',
    reason: label === 'Branches' ? undefined : 'missing-exact-branches-body',
    bodyAriaLabel: label,
    hasFocus,
    rows,
    selected: rows.find(row => row.selected) || null
  };
}

function row(identity, kind, index, selected = false) {
  return { identity, kind, index: String(index), selected };
}

function never() { return new Promise(() => {}); }

function fakeRoot(targetLists, snapshots, hooks = {}) {
  let listIndex = 0;
  let sessionCounter = 0;
  const sessions = new Map();
  const calls = [];
  const root = {
    Target: {
      async setDiscoverTargets(params) {
        calls.push({ method: 'Target.setDiscoverTargets', params });
      },
      async getTargets() {
        calls.push({ method: 'Target.getTargets' });
        const targets = targetLists[Math.min(listIndex++, targetLists.length - 1)] || [];
        return { targetInfos: targets };
      },
      async attachToTarget(params) {
        calls.push({ method: 'Target.attachToTarget', params });
        const sessionId = `session-${++sessionCounter}`;
        sessions.set(sessionId, params.targetId);
        if (hooks.attach) await hooks.attach(params.targetId, sessionId);
        return { sessionId };
      },
      async detachFromTarget(params) {
        calls.push({ method: 'Target.detachFromTarget', params });
        if (hooks.detach) await hooks.detach(params.sessionId, sessions.get(params.sessionId));
        sessions.delete(params.sessionId);
      }
    },
    async send(method, params, sessionId) {
      calls.push({ method, params, sessionId });
      const targetId = sessions.get(sessionId);
      if (hooks.send) return hooks.send(targetId, params, sessionId, method);
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: `${targetId}-root` } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: `${targetId}-context` };
      assert.strictEqual(method, 'Runtime.evaluate');
      return { result: { value: snapshots[targetId] } };
    }
  };
  root.calls = calls;
  root.sessions = sessions;
  return root;
}

function fakeClock() {
  let time = 0;
  return {
    now: () => time,
    sleep: async ms => { time += ms; }
  };
}

function controlledTimers() {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  return {
    setTimeoutFn(callback, delay) {
      const id = ++nextId;
      timers.set(id, { callback, dueAt: now + delay });
      return id;
    },
    clearTimeoutFn(id) {
      timers.delete(id);
    },
    async advance(ms) {
      now += ms;
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.dueAt <= now)
        .sort(([, left], [, right]) => left.dueAt - right.dueAt);
      for (const [id, timer] of due) {
        if (!timers.delete(id)) continue;
        timer.callback();
        await Promise.resolve();
      }
    }
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let index = 0; index < 20; index++) await Promise.resolve();
}

async function resolvesExactBranchesTargetAndRemoteIdentity() {
  const workbench = target('workbench', 'page', 'Extension Development Host');
  const files = target('files-webview', 'iframe', 'LazyGitVS Files');
  const branches = target('branches-webview-a', 'iframe', 'LazyGitVS Branches');
  const root = fakeRoot([[workbench, files, branches]], {
    [files.targetId]: panelSnapshot({ label: 'Files', rows: [row('first-files-row', 'local', 0, true)] }),
    [branches.targetId]: panelSnapshot({ rows: [
      row('main', 'local', 0),
      row('origin/remote-dogfood', 'remote', 1, true),
      row('origin/help-dogfood', 'remote', 2)
    ] })
  });

  const snapshot = await resolveBranches(root, {
    expectedRemoteIdentity: 'origin/remote-dogfood',
    timeoutMs: 100,
    operationTimeoutMs: 20
  });
  assert.deepStrictEqual(snapshot, {
    targetId: 'branches-webview-a',
    bodyAriaLabel: 'Branches',
    hasFocus: true,
    selected: { identity: 'origin/remote-dogfood', kind: 'remote', index: '1' },
    rows: [
      { identity: 'main', kind: 'local', index: '0' },
      { identity: 'origin/remote-dogfood', kind: 'remote', index: '1' },
      { identity: 'origin/help-dogfood', kind: 'remote', index: '2' }
    ]
  });

  const attachCalls = root.calls.filter(call => call.method === 'Target.attachToTarget');
  assert.strictEqual(root.calls[0].method, 'Target.setDiscoverTargets');
  assert.deepStrictEqual(root.calls[0].params, { discover: true });
  assert.strictEqual(root.calls[1].method, 'Target.getTargets');
  const evaluateCalls = root.calls.filter(call => call.method === 'Runtime.evaluate');
  const detachCalls = root.calls.filter(call => call.method === 'Target.detachFromTarget');
  assert.deepStrictEqual(attachCalls.map(call => call.params.targetId), ['files-webview', 'branches-webview-a'], 'workbench is never probed and wrong panel is rejected');
  assert(evaluateCalls.length >= 3, 'resolver probes exact workbench frames before exact OOPIF frames');
  assert.strictEqual(evaluateCalls.at(-1).sessionId, detachCalls[1].params.sessionId);
  assert(evaluateCalls.at(-1).params.expression.includes('body[aria-label='), 'probe uses the exact Branches body selector');
  assert(evaluateCalls.at(-1).params.expression.includes('element.shadowRoot') && evaluateCalls.at(-1).params.expression.includes('element.contentDocument'), 'probe traverses nested shadow and same-origin iframe roots inside the owning OOPIF');
  assert(evaluateCalls.at(-1).params.expression.includes("body?.getAttribute('aria-label')"), 'probe reports the matched nested Branches body label, not the outer wrapper label');
  assert(evaluateCalls.at(-1).params.expression.includes('.row.branch-row'), 'probe scopes rows to branch rows');
  assert(evaluateCalls.at(-1).params.expression.includes('.branch-name'), 'probe reads branch identity from branch-name');
  assert(evaluateCalls.at(-1).params.expression.includes("classList.contains('remote')"), 'probe classifies remote rows by the remote class');
  assert(evaluateCalls.at(-1).params.expression.includes("getAttribute('aria-selected')"), 'probe reads selection from aria-selected');
  assert(evaluateCalls.at(-1).params.expression.includes("getAttribute('data-index')"), 'probe reads the exact data-index');
  assert(!evaluateCalls.at(-1).params.expression.includes('document.body.innerText'), 'probe never falls back to workbench text');
  assert.strictEqual(root.sessions.size, 0, 'successful resolution leaves no attached session');
}

async function reacquiresReplacementTargetOnEveryResolve() {
  const workbench = target('workbench', 'page');
  const stale = target('branches-webview-old', 'iframe', 'LazyGitVS Branches');
  const replacement = target('branches-webview-new', 'iframe', 'LazyGitVS Branches');
  const snapshots = {
    [stale.targetId]: panelSnapshot({ rows: [row('origin/old', 'remote', 0, true)] }),
    [replacement.targetId]: panelSnapshot({ rows: [row('origin/new', 'remote', 3, true)] })
  };
  const root = fakeRoot([[workbench, stale], [workbench, replacement]], snapshots);

  const first = await resolveBranches(root, { timeoutMs: 100, operationTimeoutMs: 20 });
  const second = await resolveBranches(root, { timeoutMs: 100, operationTimeoutMs: 20 });
  assert.strictEqual(first.targetId, stale.targetId);
  assert.strictEqual(second.targetId, replacement.targetId);
  assert.deepStrictEqual(second.selected, { identity: 'origin/new', kind: 'remote', index: '3' });
  assert.strictEqual(root.calls.filter(call => call.method === 'Target.getTargets').length, 2, 'target enumeration is not cached');
  assert.strictEqual(root.sessions.size, 0);
}

async function detachesAfterEvaluationError() {
  const targetId = 'branches-error';
  const detach = [];
  const root = fakeRoot([[target(targetId, 'iframe')]], {}, {
    send: () => { throw new Error('Runtime connection broke'); },
    detach: (sessionId, detachedTargetId) => detach.push({ sessionId, targetId: detachedTargetId })
  });

  await assert.rejects(
    () => withTargetSession(root, targetId, ({ evaluate }) => evaluate('(() => { throw new Error(\'boom\') })()'), { operationTimeoutMs: 20 }),
    error => error.message === 'Runtime connection broke'
  );
  assert.deepStrictEqual(detach, [{ sessionId: 'session-1', targetId }]);
  assert.strictEqual(root.sessions.size, 0);
}

async function detachesAfterDetachFailureAndPreservesCleanupEvidence() {
  const targetId = 'branches-detach-error';
  const root = fakeRoot([[target(targetId, 'iframe')]], {}, {
    send: () => ({ result: { value: 'done' } }),
    detach: () => { throw new Error('detach socket closed'); }
  });

  await assert.rejects(
    () => withTargetSession(root, targetId, ({ evaluate }) => evaluate('1'), { operationTimeoutMs: 20 }),
    error => error instanceof CdpSessionCleanupError && error.code === 'CDP_SESSION_DETACH_FAILED'
  );
}

async function missingExactTargetTimesOutWithEvidence() {
  const clock = fakeClock();
  const workbench = target('workbench', 'page', 'Extension Development Host');
  const wrong = target('wrong-webview', 'iframe', 'LazyGitVS Files');
  const root = fakeRoot([[workbench, wrong]], {
    [wrong.targetId]: panelSnapshot({ label: 'Files', rows: [row('first-row', 'local', 0, true)] })
  });

  await assert.rejects(
    () => resolveBranches(root, {
      timeoutMs: 60,
      pollIntervalMs: 10,
      operationTimeoutMs: 10,
      now: clock.now,
      sleep: clock.sleep
    }),
    error => {
      assert(error instanceof BranchesWebviewResolutionError);
      assert.strictEqual(error.code, 'BRANCHES_WEBVIEW_TARGET_TIMEOUT');
      assert.strictEqual(error.timeoutMs, 60);
      assert(error.attempts >= 6);
      assert(error.evidence.observedTargets.some(item => item.targetId === 'wrong-webview'));
      assert(error.evidence.attemptedTargetIds.every(id => id === 'wrong-webview'));
      assert(error.failures.some(item => item.bodyAriaLabel === 'Files'));
      assert.match(error.message, /observed targets/);
      return true;
    }
  );
  assert.strictEqual(root.sessions.size, 0, 'timeout polling also detaches every probe');
}

async function missingExactRemoteTimesOutWithEvidence() {
  const clock = fakeClock();
  const branches = target('branches-without-exact-remote', 'iframe', 'LazyGitVS Branches');
  const root = fakeRoot([[branches]], {
    [branches.targetId]: panelSnapshot({ rows: [
      row('main', 'local', 0, true),
      row('origin/other-remote', 'remote', 1)
    ] })
  });

  await assert.rejects(
    () => resolveBranches(root, {
      expectedRemoteIdentity: 'origin/remote-dogfood',
      timeoutMs: 30,
      pollIntervalMs: 10,
      operationTimeoutMs: 10,
      now: clock.now,
      sleep: clock.sleep
    }),
    error => {
      assert(error instanceof BranchesWebviewResolutionError);
      assert(error.failures.some(item => item.reason === 'missing-exact-remote' && item.expectedRemoteIdentity === 'origin/remote-dogfood'));
      return true;
    }
  );
  assert.strictEqual(root.sessions.size, 0);
}

async function noSelectedRowDoesNotFallbackToFirstRow() {
  const branches = target('branches-no-selection', 'iframe', 'LazyGitVS Branches');
  const root = fakeRoot([[branches]], {
    [branches.targetId]: panelSnapshot({ rows: [row('first-row', 'local', 0), row('second-row', 'remote', 1)] })
  });

  const snapshot = await resolveBranches(root, { timeoutMs: 100, operationTimeoutMs: 20 });
  assert.strictEqual(snapshot.selected, null, 'selection is sourced only from aria-selected=true');
  assert.deepStrictEqual(snapshot.rows[0], { identity: 'first-row', kind: 'local', index: '0' });
}

async function resolvesBranchesInChildFrameExecutionContext() {
  const branches = target('branches-wrapper', 'iframe', 'LazyGitVS webview wrapper');
  const root = fakeRoot([[branches]], {}, {
    send: (targetId, params, sessionId, method) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'wrapper' }, childFrames: [{ frame: { id: 'active-frame' } }] } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: params.frameId === 'active-frame' ? 42 : 41 };
      if (method === 'Runtime.evaluate') {
        const value = params.contextId === 42
          ? panelSnapshot({ rows: [row('origin/remote-dogfood', 'remote', 7, true)] })
          : panelSnapshot({ label: null, rows: [], hasFocus: false });
        return { result: { value } };
      }
      throw new Error(`Unexpected method ${method}`);
    }
  });
  const snapshot = await resolveBranches(root, { expectedRemoteIdentity: 'origin/remote-dogfood', timeoutMs: 100, operationTimeoutMs: 20 });
  assert.strictEqual(snapshot.selected.identity, 'origin/remote-dogfood');
  assert(root.calls.some(call => call.method === 'Runtime.evaluate' && call.params.contextId === 42), 'resolver evaluates the child frame execution context, not only the wrapper document');
}

async function resolvesBranchesInWorkbenchChildFrame() {
  const workbench = target('workbench-page', 'page', 'Extension Development Host');
  const root = fakeRoot([[workbench]], {}, {
    send: (targetId, params, sessionId, method) => {
      assert.strictEqual(sessionId, undefined, 'workbench frame probe uses the existing root CDP session');
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'workbench' }, childFrames: [{ frame: { id: 'branches-frame' } }] } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: params.frameId === 'branches-frame' ? 52 : 51 };
      if (method === 'Runtime.evaluate') {
        const value = params.contextId === 52
          ? panelSnapshot({ rows: [row('origin/remote-dogfood', 'remote', 8, true)] })
          : panelSnapshot({ label: null, rows: [], hasFocus: false });
        return { result: { value } };
      }
      throw new Error(`Unexpected method ${method}`);
    }
  });
  const snapshot = await resolveBranches(root, { expectedRemoteIdentity: 'origin/remote-dogfood', timeoutMs: 100, operationTimeoutMs: 20 });
  assert.strictEqual(snapshot.targetId, 'workbench-page');
  assert.strictEqual(snapshot.selected.identity, 'origin/remote-dogfood');
  assert.strictEqual(root.calls.filter(call => call.method === 'Target.attachToTarget').length, 0, 'exact workbench child-frame match needs no OOPIF attachment');
}

async function resolvesDirectInspectableTargetListAndClosesEveryClient() {
  const files = target('direct-files', 'iframe', 'Files wrapper');
  const branches = target('direct-branches', 'iframe', 'Branches wrapper');
  const closed = [];
  const snapshots = {
    [files.targetId]: panelSnapshot({ label: 'Files', rows: [] }),
    [branches.targetId]: panelSnapshot({ rows: [row('origin/remote-dogfood', 'remote', 9, true)] })
  };
  const snapshot = await resolveBranchesFromDirectTargets(
    async () => [target('workbench', 'page'), files, branches],
    async item => ({
      async send(method, params) {
        if (method === 'Runtime.evaluate') return { result: { value: snapshots[item.targetId] } };
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: `${item.targetId}-root` } } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
        throw new Error(`Unexpected method ${method}`);
      },
      async close() { closed.push(item.targetId); }
    }),
    { expectedRemoteIdentity: 'origin/remote-dogfood' }
  );
  assert.strictEqual(snapshot.targetId, 'direct-branches');
  assert.strictEqual(snapshot.selected.identity, 'origin/remote-dogfood');
  assert.deepStrictEqual(closed, ['direct-files', 'direct-branches'], 'every direct target client is closed on reject and success');
}

async function boundsDirectTargetListWithoutFallback() {
  let connectCalls = 0;
  await assert.rejects(
    () => resolveBranchesFromDirectTargets(() => never(), async () => { connectCalls++; return {}; }, { listTargetsTimeoutMs: 10 }),
    error => error.code === 'CDP_OPERATION_TIMEOUT' && error.stage === 'listTargets'
  );
  assert.strictEqual(connectCalls, 0, 'a hung direct target list must not fall back to a connector');
}

async function boundsDirectTargetConnectWithoutFallback() {
  const candidate = target('hung-connect', 'iframe', 'Branches wrapper');
  let connectCalls = 0;
  await assert.rejects(
    () => resolveBranchesFromDirectTargets(async () => [candidate], async () => { connectCalls++; return never(); }, { connectTargetTimeoutMs: 10 }),
    error => error.code === 'BRANCHES_DIRECT_TARGET_NOT_FOUND' && error.evidence.failures[0].code === 'CDP_OPERATION_TIMEOUT'
  );
  assert.strictEqual(connectCalls, 1, 'a hung connector must terminate without a second fallback path');
}

async function closesLateConnectClientAfterTimeout() {
  const candidate = target('late-connect', 'iframe', 'Branches wrapper');
  const connection = deferred();
  const timers = controlledTimers();
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  let closeCalls = 0;
  let sendCalls = 0;
  const lateClient = {
    send: async () => { sendCalls++; throw new Error('late client must not be used'); },
    close: () => {
      closeCalls++;
      return never();
    }
  };
  process.on('unhandledRejection', onUnhandled);

  try {
    const resolution = resolveBranchesFromDirectTargets(
      async () => [candidate],
      async () => connection.promise,
      {
        connectTargetTimeoutMs: 10,
        cleanupTimeoutMs: 7,
        timerOptions: { setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn }
      }
    );
    await flushMicrotasks();
    await timers.advance(10);
    await assert.rejects(
      resolution,
      error => error.code === 'BRANCHES_DIRECT_TARGET_NOT_FOUND' && error.evidence.failures[0].code === 'CDP_OPERATION_TIMEOUT'
    );

    connection.resolve(lateClient);
    await flushMicrotasks();
    assert.strictEqual(sendCalls, 0, 'a client resolved after timeout must never be used');
    assert.strictEqual(closeCalls, 1, 'a late client must be closed exactly once');
    await timers.advance(7);
    await flushMicrotasks();
    assert.strictEqual(closeCalls, 1, 'a hung late close must remain bounded and single-shot');
    assert.deepStrictEqual(unhandled, [], 'a hung late close must not create an unhandled rejection');
  } finally {
    await new Promise(resolve => setImmediate(resolve));
    process.removeListener('unhandledRejection', onUnhandled);
  }
}

async function consumesLateConnectCloseFailure() {
  const candidate = target('late-close-failure', 'iframe', 'Branches wrapper');
  const connection = deferred();
  const timers = controlledTimers();
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  const lateCloseError = new Error('late close failed');
  let closeCalls = 0;
  const lateClient = {
    send: async () => { throw new Error('late client must not be used'); },
    close: () => {
      closeCalls++;
      return Promise.reject(lateCloseError);
    }
  };
  process.on('unhandledRejection', onUnhandled);

  try {
    const resolution = resolveBranchesFromDirectTargets(
      async () => [candidate],
      async () => connection.promise,
      {
        connectTargetTimeoutMs: 10,
        cleanupTimeoutMs: 7,
        timerOptions: { setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn }
      }
    );
    await flushMicrotasks();
    await timers.advance(10);
    await assert.rejects(
      resolution,
      error => error.code === 'BRANCHES_DIRECT_TARGET_NOT_FOUND' && error.evidence.failures[0].code === 'CDP_OPERATION_TIMEOUT'
    );
    connection.resolve(lateClient);
    await flushMicrotasks();
    assert.strictEqual(closeCalls, 1, 'a late close failure still gets one cleanup attempt');
    assert.deepStrictEqual(unhandled, [], 'a late close failure must be consumed without replacing timeout evidence');
  } finally {
    await new Promise(resolve => setImmediate(resolve));
    process.removeListener('unhandledRejection', onUnhandled);
  }
}

async function boundsDirectTargetEvaluationAndClosesClient() {
  const candidate = target('hung-evaluate', 'iframe', 'Branches wrapper');
  let closeCalls = 0;
  await assert.rejects(
    () => resolveBranchesFromDirectTargets(async () => [candidate], async () => ({ send: () => never(), close: async () => { closeCalls++; } }), { evaluateTimeoutMs: 10, cleanupTimeoutMs: 10 }),
    error => error.code === 'BRANCHES_DIRECT_TARGET_NOT_FOUND' && error.evidence.failures[0].code === 'CDP_OPERATION_TIMEOUT'
  );
  assert.strictEqual(closeCalls, 1, 'an evaluation timeout must still close the direct client');
}

async function boundsDirectTargetCleanupAndPreservesPrimaryFailure() {
  const candidate = target('hung-close', 'iframe', 'Branches wrapper');
  const primary = new Error('Runtime.evaluate primary failure');
  let closeCalls = 0;
  await assert.rejects(
    () => resolveBranchesFromDirectTargets(async () => [candidate], async () => ({ send: async method => { if (method === 'Runtime.evaluate') throw primary; return {}; }, close: async () => { closeCalls++; return never(); } }), { evaluateTimeoutMs: 10, cleanupTimeoutMs: 10 }),
    error => {
      const failure = error.evidence.failures[0];
      assert.strictEqual(failure.error, primary.message, 'cleanup timeout must not replace the primary probe error');
      assert.strictEqual(failure.cleanupError.code, 'CDP_DIRECT_TARGET_CLOSE_FAILED');
      assert.strictEqual(failure.cleanupError.timeoutMs, 10);
      return true;
    }
  );
  assert.strictEqual(closeCalls, 1, 'cleanup must be attempted exactly once even when close never settles');
}

(async () => {
  await resolvesExactBranchesTargetAndRemoteIdentity();
  await reacquiresReplacementTargetOnEveryResolve();
  await detachesAfterEvaluationError();
  await detachesAfterDetachFailureAndPreservesCleanupEvidence();
  await missingExactTargetTimesOutWithEvidence();
  await missingExactRemoteTimesOutWithEvidence();
  await noSelectedRowDoesNotFallbackToFirstRow();
  await resolvesBranchesInChildFrameExecutionContext();
  await resolvesBranchesInWorkbenchChildFrame();
  await resolvesDirectInspectableTargetListAndClosesEveryClient();
  await boundsDirectTargetListWithoutFallback();
  await boundsDirectTargetConnectWithoutFallback();
  await closesLateConnectClientAfterTimeout();
  await consumesLateConnectCloseFailure();
  await boundsDirectTargetEvaluationAndClosesClient();
  await boundsDirectTargetCleanupAndPreservesPrimaryFailure();
  console.log('ok - target-aware Branches CDP resolver is exact, bounded, replacement-safe, direct-list-aware, mixed-frame-aware, and cleanup-safe');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
