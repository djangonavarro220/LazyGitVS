'use strict';

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_POLL_INTERVAL_MS = 25;
const DEFAULT_OPERATION_TIMEOUT_MS = 500;
const BRANCHES_BODY_SELECTOR = 'body[aria-label="Branches"]';
const BRANCHES_SNAPSHOT_EXPRESSION = `(() => {
  function findBranchesBody(root, seen = new Set()) {
    if (!root || seen.has(root)) return null;
    seen.add(root);
    const exact = root.matches?.(${JSON.stringify(BRANCHES_BODY_SELECTOR)}) ? root : root.querySelector?.(${JSON.stringify(BRANCHES_BODY_SELECTOR)});
    if (exact) return exact;
    for (const element of Array.from(root.querySelectorAll?.('*') || [])) {
      if (element.shadowRoot) {
        const nested = findBranchesBody(element.shadowRoot, seen);
        if (nested) return nested;
      }
      if (element.tagName === 'IFRAME' && element.contentDocument) {
        const nested = findBranchesBody(element.contentDocument, seen);
        if (nested) return nested;
      }
    }
    return null;
  }
  const body = findBranchesBody(document);
  const bodyAriaLabel = body?.getAttribute('aria-label') || document.body?.getAttribute('aria-label') || null;
  const hasFocus = typeof document.hasFocus === 'function' ? Boolean(document.hasFocus()) : false;
  if (!body) {
    return {
      matched: false,
      reason: 'missing-exact-branches-body',
      bodyAriaLabel,
      hasFocus,
      rows: [],
      selected: null
    };
  }

  const rowNodes = Array.from(body.querySelectorAll('.row.branch-row'));
  const rows = rowNodes.map(row => {
    const name = row.querySelector('.branch-name');
    const identity = (name?.textContent || '').replace(/\\s+/g, ' ').trim();
    const kind = row.classList.contains('remote') ? 'remote' : 'local';
    return {
      identity,
      kind,
      index: row.getAttribute('data-index')
    };
  });
  const selectedIndex = rowNodes.findIndex(row => row.getAttribute('aria-selected') === 'true');
  const selected = selectedIndex < 0 ? null : rows[selectedIndex];
  const invalidIndex = rows.findIndex(row => !row.identity || row.index === null);
  if (invalidIndex >= 0) {
    return {
      matched: false,
      reason: 'invalid-branch-row',
      bodyAriaLabel,
      hasFocus,
      rows,
      selected,
      invalidIndex
    };
  }

  return {
    matched: true,
    bodyAriaLabel,
    hasFocus,
    rows,
    selected
  };
})()`;

class BranchesWebviewResolutionError extends Error {
  constructor({ timeoutMs, attempts, observedTargets, attemptedTargetIds, failures }) {
    const targetSummary = observedTargets.length
      ? observedTargets.map(target => `${target.targetId || '<missing-id>'}:${target.type || '<unknown>'}`).join(', ')
      : '<none>';
    super(`Exact LazyGitVS Branches webview target not found within ${timeoutMs}ms; observed targets: ${targetSummary}`);
    this.name = 'BranchesWebviewResolutionError';
    this.code = 'BRANCHES_WEBVIEW_TARGET_TIMEOUT';
    this.classification = 'exact-branches-webview-not-found';
    this.timeoutMs = timeoutMs;
    this.attempts = attempts;
    this.observedTargets = observedTargets;
    this.attemptedTargetIds = attemptedTargetIds;
    this.failures = failures;
    this.evidence = {
      timeoutMs,
      attempts,
      observedTargets,
      attemptedTargetIds,
      failures
    };
  }
}

class CdpSessionCleanupError extends Error {
  constructor(targetId, sessionId, cause) {
    super(`Failed to detach CDP session ${sessionId} for target ${targetId}: ${cause?.message || cause}`);
    this.name = 'CdpSessionCleanupError';
    this.code = 'CDP_SESSION_DETACH_FAILED';
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.cause = cause;
  }
}

class DirectTargetCleanupError extends Error {
  constructor(targetId, cause) {
    super(`Failed to close direct CDP target ${targetId}: ${cause?.message || cause}`);
    this.name = 'DirectTargetCleanupError';
    this.code = 'CDP_DIRECT_TARGET_CLOSE_FAILED';
    this.targetId = targetId;
    this.timeoutMs = cause?.timeoutMs;
    this.cause = cause;
  }
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function targetIdOf(target) {
  return target?.targetId || target?.id || null;
}

function normalizeTargets(response) {
  if (Array.isArray(response)) return response;
  if (Array.isArray(response?.targetInfos)) return response.targetInfos;
  if (Array.isArray(response?.targets)) return response.targets;
  return [];
}

function isWebviewCandidate(target) {
  const type = String(target?.type || '').toLowerCase();
  // VS Code's OOPIFs are reported as iframe targets. Accept webview aliases too,
  // but never probe the workbench page or a target without an identity.
  return Boolean(targetIdOf(target)) && (type === 'iframe' || type === 'webview');
}

function describeTarget(target) {
  return {
    targetId: targetIdOf(target),
    type: target?.type || null,
    title: target?.title || null,
    url: target?.url || null
  };
}

function timeoutError(timeoutMs, label) {
  const error = new Error(`${label} timed out after ${timeoutMs}ms`);
  error.code = 'CDP_OPERATION_TIMEOUT';
  error.timeoutMs = timeoutMs;
  return error;
}

function bounded(operation, timeoutMs, {
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  label = 'CDP operation',
  onLateResolve
} = {}) {
  const task = Promise.resolve().then(operation);
  // A timed-out CDP request cannot be cancelled by Promise.race. Consume a
  // later rejection so a dead socket cannot create an unhandled rejection.
  task.catch(() => undefined);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return task;
  let timedOut = false;
  if (typeof onLateResolve === 'function') {
    task.then(
      value => {
        if (timedOut) return onLateResolve(value);
        return undefined;
      },
      () => undefined
    ).catch(() => undefined);
  }
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeoutFn(() => {
      timedOut = true;
      reject(timeoutError(timeoutMs, label));
    }, timeoutMs);
  });
  return Promise.race([task, deadline]).finally(() => clearTimeoutFn(timer));
}

function remainingMs(startedAt, timeoutMs, now) {
  return timeoutMs - (now() - startedAt);
}

function ensureRootClient(root) {
  if (!root || !root.Target || typeof root.Target.getTargets !== 'function' || typeof root.Target.attachToTarget !== 'function' || typeof root.Target.detachFromTarget !== 'function' || typeof root.send !== 'function') {
    throw new TypeError('A root CDP client with Target.getTargets/attachToTarget/detachFromTarget and send is required');
  }
}

async function evaluateInSession(root, sessionId, expression = BRANCHES_SNAPSHOT_EXPRESSION, options = {}) {
  ensureRootClient(root);
  const request = {
    expression,
    returnByValue: options.returnByValue !== false
  };
  if (options.contextId !== undefined) request.contextId = options.contextId;
  const response = await root.send('Runtime.evaluate', request, sessionId);
  if (response?.exceptionDetails) {
    const error = new Error(response.exceptionDetails.text || 'Runtime.evaluate raised an exception');
    error.code = 'CDP_RUNTIME_EVALUATION_FAILED';
    error.exceptionDetails = response.exceptionDetails;
    throw error;
  }
  if (!response?.result || !Object.prototype.hasOwnProperty.call(response.result, 'value')) {
    const error = new Error('Runtime.evaluate returned no by-value result');
    error.code = 'CDP_RUNTIME_RESULT_MISSING';
    error.response = response;
    throw error;
  }
  return response.result.value;
}

async function withTargetSession(root, target, operation, options = {}) {
  ensureRootClient(root);
  if (typeof operation !== 'function') throw new TypeError('withTargetSession requires an operation callback');

  const targetId = targetIdOf(target) || target;
  if (!targetId) throw new TypeError('A targetId is required to attach a CDP session');
  const operationTimeoutMs = options.operationTimeoutMs || DEFAULT_OPERATION_TIMEOUT_MS;
  const timerOptions = options.timerOptions || {};
  let sessionId;
  let operationError;
  let value;

  try {
    const attached = await bounded(
      () => root.Target.attachToTarget.call(root.Target, { targetId, flatten: true }),
      operationTimeoutMs,
      timerOptions
    );
    sessionId = attached?.sessionId;
    if (!sessionId) {
      const error = new Error(`Target.attachToTarget returned no sessionId for ${targetId}`);
      error.code = 'CDP_SESSION_ID_MISSING';
      throw error;
    }

    const send = (method, params = {}, sendOptions = {}) => bounded(
      () => root.send(method, params, sessionId),
      sendOptions.timeoutMs || operationTimeoutMs,
      timerOptions
    );
    const evaluate = (expression, evaluateOptions = {}) => bounded(
      () => evaluateInSession(root, sessionId, expression, evaluateOptions),
      evaluateOptions.timeoutMs || operationTimeoutMs,
      timerOptions
    );
    try {
      value = await operation({ targetId, sessionId, evaluate, send });
    } catch (error) {
      operationError = error;
    }
  } catch (error) {
    operationError = error;
  } finally {
    if (sessionId) {
      try {
        await bounded(
          () => root.Target.detachFromTarget.call(root.Target, { sessionId }),
          operationTimeoutMs,
          timerOptions
        );
      } catch (detachError) {
        const cleanupError = new CdpSessionCleanupError(targetId, sessionId, detachError);
        if (operationError) {
          operationError.cleanupError = cleanupError;
        } else {
          operationError = cleanupError;
        }
      }
    }
  }

  if (operationError) throw operationError;
  return value;
}

function normalizeRow(row) {
  return {
    identity: String(row?.identity || ''),
    kind: row?.kind === 'remote' ? 'remote' : 'local',
    index: row?.index === undefined ? null : row.index
  };
}

function normalizeSnapshot(targetId, value) {
  if (!value || value.matched !== true || value.bodyAriaLabel !== 'Branches') return null;
  const rows = Array.isArray(value.rows) ? value.rows.map(normalizeRow) : [];
  const selected = value.selected ? normalizeRow(value.selected) : null;
  return {
    targetId,
    bodyAriaLabel: 'Branches',
    hasFocus: Boolean(value.hasFocus),
    selected,
    rows
  };
}

function hasExactRemote(rows, expectedRemoteIdentity) {
  if (expectedRemoteIdentity === undefined || expectedRemoteIdentity === null) return true;
  const identity = typeof expectedRemoteIdentity === 'string' ? expectedRemoteIdentity : expectedRemoteIdentity?.name;
  return typeof identity === 'string' && rows.some(row => row.kind === 'remote' && row.identity === identity);
}

function frameIds(frameTree) {
  const ids = [];
  const visit = node => {
    if (node?.frame?.id) ids.push(node.frame.id);
    for (const child of node?.childFrames || []) visit(child);
  };
  visit(frameTree);
  return ids;
}

async function evaluateBranchesInTarget({ evaluate, send }) {
  const rootValue = await evaluate(BRANCHES_SNAPSHOT_EXPRESSION);
  if (rootValue?.matched === true) return rootValue;
  let tree;
  try { tree = await send('Page.getFrameTree'); }
  catch { return rootValue; }
  const probes = [];
  for (const frameId of frameIds(tree?.frameTree)) {
    try {
      const world = await send('Page.createIsolatedWorld', { frameId, worldName: 'lazygitvs-dogfood-branches-probe', grantUniveralAccess: false });
      if (!world?.executionContextId) continue;
      const value = await evaluate(BRANCHES_SNAPSHOT_EXPRESSION, { contextId: world.executionContextId });
      if (value?.matched === true) return value;
      probes.push({ frameId, bodyAriaLabel: value?.bodyAriaLabel ?? null, reason: value?.reason || 'not-branches' });
    } catch (error) {
      probes.push({ frameId, error: error.message, code: error.code || null });
    }
  }
  return { ...rootValue, frameProbes: probes };
}

function failureEvidence(target, errorOrValue) {
  const evidence = describeTarget(target);
  if (errorOrValue?.message) {
    evidence.error = errorOrValue.message;
    evidence.code = errorOrValue.code || null;
  } else {
    evidence.reason = errorOrValue?.reason || 'target-did-not-match-exact-branches-panel';
    if (errorOrValue?.bodyAriaLabel !== undefined) evidence.bodyAriaLabel = errorOrValue.bodyAriaLabel;
    if (Array.isArray(errorOrValue?.frameProbes)) evidence.frameProbes = errorOrValue.frameProbes;
  }
  if (errorOrValue?.cleanupError) {
    evidence.cleanupError = {
      message: errorOrValue.cleanupError.message,
      code: errorOrValue.cleanupError.code || null,
      timeoutMs: errorOrValue.cleanupError.timeoutMs
    };
  }
  return evidence;
}

function timeoutValue(options, names, fallback) {
  for (const name of names) {
    const value = options[name];
    if (Number.isFinite(value) && value > 0) return value;
  }
  return fallback;
}

function closeDirectTarget(client, cleanupTimeoutMs, timerOptions) {
  if (!client || typeof client.close !== 'function') return Promise.resolve();
  return bounded(
    () => client.close(),
    cleanupTimeoutMs,
    { ...timerOptions, label: 'late close' }
  ).catch(() => undefined);
}

/**
 * Resolve a fresh, exact Branches OOPIF snapshot.
 *
 * Every call enumerates targets again, attaches only for the bounded probe,
 * evaluates inside that target's session, and detaches in both success/error
 * paths. No workbench Runtime.evaluate or first-row fallback is used.
 */
async function resolveBranchesFromDirectTargets(listTargets, connectTarget, options = {}) {
  if (typeof listTargets !== 'function' || typeof connectTarget !== 'function') throw new TypeError('Direct target resolver requires listTargets and connectTarget functions');
  const timerOptions = options.timerOptions || {};
  const defaultTimeoutMs = timeoutValue(options, ['operationTimeoutMs', 'timeoutMs'], DEFAULT_OPERATION_TIMEOUT_MS);
  const listTargetsTimeoutMs = timeoutValue(options, ['listTargetsTimeoutMs', 'listTimeoutMs'], defaultTimeoutMs);
  const connectTargetTimeoutMs = timeoutValue(options, ['connectTargetTimeoutMs', 'connectTimeoutMs'], defaultTimeoutMs);
  const evaluateTimeoutMs = timeoutValue(options, ['evaluateTimeoutMs'], defaultTimeoutMs);
  const sendTimeoutMs = timeoutValue(options, ['sendTimeoutMs'], defaultTimeoutMs);
  const cleanupTimeoutMs = timeoutValue(options, ['cleanupTimeoutMs', 'closeTimeoutMs'], defaultTimeoutMs);
  let listedTargets;
  try {
    listedTargets = await bounded(() => listTargets(), listTargetsTimeoutMs, { ...timerOptions, label: 'listTargets' });
  } catch (error) {
    const listError = error instanceof Error ? error : new Error(String(error));
    listError.stage = 'listTargets';
    throw listError;
  }
  const targets = (Array.isArray(listedTargets) ? listedTargets : []).filter(isWebviewCandidate);
  const expectedRemoteIdentity = options.expectedRemoteIdentity;
  const failures = [];
  for (const target of targets) {
    const targetId = targetIdOf(target);
    let direct;
    let value;
    let operationError;
    let cleanupError;
    try {
      direct = await bounded(
        () => connectTarget(target),
        connectTargetTimeoutMs,
        {
          ...timerOptions,
          label: 'connectTarget',
          onLateResolve: client => closeDirectTarget(client, cleanupTimeoutMs, timerOptions)
        }
      );
      value = await evaluateBranchesInTarget({
        evaluate: (expression, evaluateOptions = {}) => bounded(async () => {
          const request = { expression, returnByValue: true };
          if (evaluateOptions.contextId !== undefined) request.contextId = evaluateOptions.contextId;
          const response = await direct.send('Runtime.evaluate', request);
          if (response?.exceptionDetails) throw new Error(response.exceptionDetails.text || 'Runtime.evaluate failed');
          return response?.result?.value;
        }, evaluateOptions.timeoutMs ?? evaluateTimeoutMs, { ...timerOptions, label: 'Runtime.evaluate' }),
        send: (method, params = {}, sendOptions = {}) => bounded(
          () => direct.send(method, params),
          sendOptions.timeoutMs ?? sendTimeoutMs,
          { ...timerOptions, label: method }
        )
      });
    } catch (error) {
      operationError = error instanceof Error ? error : new Error(String(error));
    } finally {
      if (direct && typeof direct.close === 'function') {
        try {
          await bounded(() => direct.close(), cleanupTimeoutMs, { ...timerOptions, label: 'close' });
        } catch (error) {
          cleanupError = new DirectTargetCleanupError(targetId, error);
          if (operationError) operationError.cleanupError = cleanupError;
        }
      }
    }
    if (operationError) {
      failures.push(failureEvidence(target, operationError));
      continue;
    }
    if (cleanupError) {
      const closeFailure = new Error(`Direct target ${targetId} matched but cleanup failed`);
      closeFailure.code = cleanupError.code;
      closeFailure.cleanupError = cleanupError;
      failures.push(failureEvidence(target, closeFailure));
      continue;
    }
    const rows = Array.isArray(value?.rows) ? value.rows.map(normalizeRow) : [];
    if (value?.matched === true && value?.bodyAriaLabel === 'Branches' && hasExactRemote(rows, expectedRemoteIdentity)) return normalizeSnapshot(targetId, value);
    failures.push(failureEvidence(target, value?.matched === true ? { reason: 'missing-exact-remote', bodyAriaLabel: value.bodyAriaLabel, frameProbes: value.frameProbes } : value));
  }
  const error = new Error('Exact LazyGitVS Branches target absent from direct CDP target list');
  error.code = 'BRANCHES_DIRECT_TARGET_NOT_FOUND';
  error.classification = 'exact-branches-direct-target-not-found';
  error.evidence = { targets: targets.map(describeTarget), failures };
  throw error;
}

async function resolveBranches(root, options = {}) {
  ensureRootClient(root);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const operationTimeoutMs = options.operationTimeoutMs ?? Math.min(DEFAULT_OPERATION_TIMEOUT_MS, timeoutMs);
  const now = options.now || Date.now;
  const sleep = options.sleep || defaultSleep;
  const timerOptions = options.timerOptions || {};
  const targetMatcher = options.targetMatcher || options.targetPredicate;
  const expectedRemoteIdentity = options.expectedRemoteIdentity ?? options.remoteIdentity ?? options.expectedRemote;
  const startedAt = now();
  const observedTargets = [];
  const attemptedTargetIds = [];
  const failures = [];
  let attempts = 0;

  if (typeof root.Target.setDiscoverTargets === 'function') {
    try {
      await bounded(() => root.Target.setDiscoverTargets.call(root.Target, { discover: true }), Math.min(operationTimeoutMs, timeoutMs), timerOptions);
    } catch (error) {
      failures.push({ stage: 'Target.setDiscoverTargets', error: error.message, code: error.code || null });
    }
  }

  while (remainingMs(startedAt, timeoutMs, now) > 0) {
    attempts += 1;
    const remainingBeforeList = remainingMs(startedAt, timeoutMs, now);
    if (remainingBeforeList <= 0) break;

    let targets;
    try {
      const response = await bounded(
        () => root.Target.getTargets.call(root.Target),
        Math.min(operationTimeoutMs, remainingBeforeList),
        timerOptions
      );
      targets = normalizeTargets(response);
    } catch (error) {
      failures.push({ stage: 'Target.getTargets', error: error.message, code: error.code || null });
      targets = [];
    }

    const described = targets.map(describeTarget);
    observedTargets.push(...described);
    const pageTarget = targets.find(target => String(target?.type || '').toLowerCase() === 'page');
    try {
      const rootValue = await evaluateBranchesInTarget({
        evaluate: (expression, evaluateOptions = {}) => bounded(
          () => evaluateInSession(root, undefined, expression, evaluateOptions),
          evaluateOptions.timeoutMs || operationTimeoutMs,
          timerOptions
        ),
        send: (method, params = {}, sendOptions = {}) => bounded(
          () => root.send(method, params),
          sendOptions.timeoutMs || operationTimeoutMs,
          timerOptions
        )
      });
      const rootRows = Array.isArray(rootValue?.rows) ? rootValue.rows.map(normalizeRow) : [];
      if (rootValue?.matched === true && rootValue?.bodyAriaLabel === 'Branches' && hasExactRemote(rootRows, expectedRemoteIdentity)) {
        return normalizeSnapshot(targetIdOf(pageTarget) || 'workbench-root', rootValue);
      }
      if (rootValue?.matched === true) {
        failures.push({ ...failureEvidence(pageTarget || { targetId: 'workbench-root', type: 'page' }, { reason: 'missing-exact-remote', bodyAriaLabel: rootValue.bodyAriaLabel, frameProbes: rootValue.frameProbes }), expectedRemoteIdentity: typeof expectedRemoteIdentity === 'string' ? expectedRemoteIdentity : expectedRemoteIdentity?.name || null });
      } else {
        failures.push({ ...failureEvidence(pageTarget || { targetId: 'workbench-root', type: 'page' }, rootValue), stage: 'workbench-exact-frame-probe' });
      }
    } catch (error) {
      failures.push({ ...failureEvidence(pageTarget || { targetId: 'workbench-root', type: 'page' }, error), stage: 'workbench-exact-frame-probe' });
    }
    const candidates = targets.filter(isWebviewCandidate).filter(target => {
      if (typeof targetMatcher !== 'function') return true;
      try {
        return targetMatcher(target) === true;
      } catch (error) {
        failures.push({ stage: 'target-matcher', targetId: targetIdOf(target), error: error.message });
        return false;
      }
    });

    for (const target of candidates) {
      if (remainingMs(startedAt, timeoutMs, now) <= 0) break;
      const targetId = targetIdOf(target);
      attemptedTargetIds.push(targetId);
      try {
        const value = await withTargetSession(root, target, evaluateBranchesInTarget, {
          operationTimeoutMs: Math.min(operationTimeoutMs, Math.max(1, remainingMs(startedAt, timeoutMs, now))),
          timerOptions
        });
        const rawRows = Array.isArray(value?.rows) ? value.rows.map(normalizeRow) : [];
        if (value?.matched === true && value?.bodyAriaLabel === 'Branches' && !hasExactRemote(rawRows, expectedRemoteIdentity)) {
          failures.push({
            ...failureEvidence(target, { reason: 'missing-exact-remote', bodyAriaLabel: value.bodyAriaLabel }),
            expectedRemoteIdentity: typeof expectedRemoteIdentity === 'string' ? expectedRemoteIdentity : expectedRemoteIdentity?.name || null
          });
          continue;
        }
        const snapshot = normalizeSnapshot(targetId, value);
        if (snapshot) return snapshot;
        failures.push(failureEvidence(target, value));
      } catch (error) {
        failures.push(failureEvidence(target, error));
      }
    }

    const remaining = remainingMs(startedAt, timeoutMs, now);
    if (remaining <= 0) break;
    await sleep(Math.min(pollIntervalMs, remaining));
  }

  throw new BranchesWebviewResolutionError({
    timeoutMs,
    attempts,
    observedTargets,
    attemptedTargetIds,
    failures
  });
}

function createBranchesResolver(root, options = {}) {
  return {
    resolve: (resolveOptions = {}) => resolveBranches(root, { ...options, ...resolveOptions })
  };
}

module.exports = {
  BRANCHES_BODY_SELECTOR,
  BRANCHES_SNAPSHOT_EXPRESSION,
  BranchesWebviewResolutionError,
  CdpSessionCleanupError,
  DirectTargetCleanupError,
  createBranchesResolver,
  evaluateInSession,
  evaluateBranchesInTarget,
  resolveBranches,
  resolveBranchesFromDirectTargets,
  resolveBranchesSnapshot: resolveBranches,
  withTargetSession
};
