const assert = require('assert');
const { RefreshCoordinator } = require('../out/refreshCoordinator');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function ordinaryThenStrictError() {
  const coordinator = new RefreshCoordinator();
  const firstRefreshStarted = deferred();
  const releaseFirstRefresh = deferred();
  let tolerantLoaderCalls = 0;
  let strictLoaderCalls = 0;
  const strictPublications = [];
  const strictError = new Error('strict branch load failed');

  const ordinaryRefresh = coordinator.request(false, async () => {
    tolerantLoaderCalls++;
    firstRefreshStarted.resolve();
    await releaseFirstRefresh.promise;
    return [];
  });
  await firstRefreshStarted.promise;

  const strictRefresh = coordinator.requestExact(false, async () => {
    strictLoaderCalls++;
    const branches = await Promise.reject(strictError);
    strictPublications.push(branches);
  });
  releaseFirstRefresh.resolve();

  await ordinaryRefresh;
  await assert.rejects(strictRefresh, error => error === strictError, 'strict refresh errors must reach its caller');
  assert.equal(tolerantLoaderCalls, 1, 'strict refresh must not fall back to the tolerant loader');
  assert.equal(strictLoaderCalls, 1, 'strict loader must execute exactly once');
  assert.deepEqual(strictPublications, [], 'a failed strict load must not publish an empty snapshot');
  assert.equal(coordinator.isInFlight, false);
  assert.equal(coordinator.hasPending, false);
}

async function strictThenOrdinary() {
  const coordinator = new RefreshCoordinator();
  const strictStarted = deferred();
  const releaseStrict = deferred();
  const observations = [];
  let strictSnapshot;
  let ordinarySnapshot;
  let strictResolved = false;

  const strictRefresh = coordinator.requestExact(false, async () => {
    observations.push('strict-start');
    strictStarted.resolve();
    await releaseStrict.promise;
    strictSnapshot = ['strict-snapshot'];
    observations.push('strict-end');
  }).then(() => { strictResolved = true; });
  await strictStarted.promise;

  const ordinaryRefresh = coordinator.request(false, async () => {
    observations.push('ordinary');
    ordinarySnapshot = ['ordinary-snapshot'];
  });
  assert.equal(strictResolved, false, 'strict promise must remain pending until its callback completes');
  assert.deepEqual(observations, ['strict-start'], 'ordinary work must wait for an in-flight strict refresh');
  assert.equal(coordinator.hasPending, true, 'ordinary work must remain pending behind strict work');

  releaseStrict.resolve();
  await Promise.all([strictRefresh, ordinaryRefresh]);
  assert.equal(strictResolved, true, 'strict promise must resolve after its callback completes');
  assert.deepEqual(observations, ['strict-start', 'strict-end', 'ordinary'], 'strict work must not be replaced by ordinary work');
  assert.deepEqual(strictSnapshot, ['strict-snapshot']);
  assert.deepEqual(ordinarySnapshot, ['ordinary-snapshot']);
  assert.notStrictEqual(strictSnapshot, ordinarySnapshot, 'ordinary refresh must not share the strict snapshot');
}

async function exactResolveContinuationGetsItsOwnNormalPromise() {
  const coordinator = new RefreshCoordinator();
  const exactStarted = deferred();
  const releaseExact = deferred();
  const normalStarted = deferred();
  const releaseNormal = deferred();
  let normalPromise;
  let normalSettled = false;

  const exactPromise = coordinator.requestExact(false, async () => {
    exactStarted.resolve();
    await releaseExact.promise;
  });
  const continuation = exactPromise.then(() => {
    normalPromise = coordinator.request(false, async () => {
      normalStarted.resolve();
      await releaseNormal.promise;
    });
    normalPromise.then(() => { normalSettled = true; }, () => { normalSettled = true; });
    return normalPromise;
  });

  await exactStarted.promise;
  releaseExact.resolve();
  await normalStarted.promise;
  await Promise.resolve();
  assert.equal(normalSettled, false, 'a normal continuation must not resolve with the completed exact worker');

  releaseNormal.resolve();
  await Promise.all([exactPromise, continuation, normalPromise]);
  assert.equal(normalSettled, true);
  assert.equal(coordinator.isInFlight, false);
  assert.equal(coordinator.hasPending, false);
}

async function exactRejectContinuationGetsOnlyNormalError() {
  const coordinator = new RefreshCoordinator();
  const normalStarted = deferred();
  const releaseNormal = deferred();
  const exactError = new Error('exact refresh failed');
  const normalError = new Error('normal refresh failed');
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    const exactPromise = coordinator.requestExact(false, async () => { throw exactError; });
    const continuation = exactPromise.then(null, error => {
      assert.strictEqual(error, exactError, 'the continuation must observe the exact error');
      return coordinator.request(false, async () => {
        normalStarted.resolve();
        await releaseNormal.promise;
        throw normalError;
      });
    });

    await normalStarted.promise;
    releaseNormal.resolve();
    await assert.rejects(continuation, error => error === normalError, 'the continuation must receive only the normal error');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, [], 'the private worker must not emit an unhandled rejection');
    assert.equal(coordinator.isInFlight, false);
    assert.equal(coordinator.hasPending, false);
  } finally {
    await new Promise(resolve => setImmediate(resolve));
    process.removeListener('unhandledRejection', onUnhandled);
  }
}

async function strictPendingThenOrdinary() {
  const coordinator = new RefreshCoordinator();
  const ordinaryStarted = deferred();
  const releaseOrdinary = deferred();
  const observations = [];

  const firstOrdinary = coordinator.request(false, async () => {
    observations.push('ordinary-first');
    ordinaryStarted.resolve();
    await releaseOrdinary.promise;
  });
  await ordinaryStarted.promise;

  const strictRefresh = coordinator.requestExact(false, async () => { observations.push('strict'); });
  const secondOrdinary = coordinator.request(false, async () => { observations.push('ordinary-after-strict'); });
  releaseOrdinary.resolve();
  await Promise.all([firstOrdinary, strictRefresh, secondOrdinary]);
  assert.deepEqual(observations, ['ordinary-first', 'strict', 'ordinary-after-strict'], 'a strict pending run must remain ahead of a later ordinary request');
  assert.equal(coordinator.stats().runs, 3);
}

async function ordinaryRequestsCoalesce() {
  const coordinator = new RefreshCoordinator();
  const firstRefreshStarted = deferred();
  const releaseFirstRefresh = deferred();
  const runs = [];

  const run = async updatePreview => {
    runs.push(updatePreview);
    if (runs.length === 1) {
      firstRefreshStarted.resolve();
      await releaseFirstRefresh.promise;
    }
  };

  const initial = coordinator.request(false, run);
  await firstRefreshStarted.promise;
  const burst = Array.from({ length: 8 }, (_unused, index) => coordinator.request(index === 7, run));
  releaseFirstRefresh.resolve();
  await Promise.all([initial, ...burst]);
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(runs, [false, true], 'repeated ordinary refreshes must still coalesce into one follow-up run');
  assert.deepEqual(coordinator.stats(), {
    requests: 9,
    runs: 2,
    coalescedRequests: 8,
    previewRequests: 1
  }, 'refresh measurement must preserve the burst/coalescing baseline');
  assert.equal(coordinator.isInFlight, false);
  assert.equal(coordinator.hasPending, false);
}

async function ordinaryErrorsRejectOnlyTheReturnedRun() {
  const coordinator = new RefreshCoordinator();
  const ordinaryError = new Error('ordinary refresh failed');
  await assert.rejects(coordinator.request(false, async () => { throw ordinaryError; }), error => error === ordinaryError, 'ordinary errors must reject the public in-flight promise');
  assert.equal(coordinator.isInFlight, false);
  assert.equal(coordinator.hasPending, false);
}

(async () => {
  await ordinaryThenStrictError();
  await strictThenOrdinary();
  await exactResolveContinuationGetsItsOwnNormalPromise();
  await exactRejectContinuationGetsOnlyNormalError();
  await strictPendingThenOrdinary();
  await ordinaryRequestsCoalesce();
  await ordinaryErrorsRejectOnlyTheReturnedRun();
  console.log('refreshSelectionCoalescing tests passed');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
