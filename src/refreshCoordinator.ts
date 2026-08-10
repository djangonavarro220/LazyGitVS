import { recordRefreshRequest, recordRefreshRun } from './performanceMetrics';

type RefreshRun = (updatePreview: boolean) => Promise<void>;
type Deferred = Readonly<{
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}>;
type QueuedRequest = {
  updatePreview: boolean;
  run: RefreshRun;
  deferred: Deferred;
};
type QueueEntry = Readonly<{
  kind: 'normal' | 'exact';
  request: QueuedRequest;
}>;

export type RefreshCoordinatorStats = Readonly<{
  requests: number;
  runs: number;
  coalescedRequests: number;
  previewRequests: number;
}>;

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

export class RefreshCoordinator {
  private inFlight?: Promise<void>;
  private readonly queue: QueueEntry[] = [];
  private pendingNormal?: QueuedRequest;
  private activeKind?: QueueEntry['kind'];
  private requests = 0;
  private runs = 0;
  private coalescedRequests = 0;
  private previewRequests = 0;

  get isInFlight() { return Boolean(this.inFlight); }
  get hasPending() { return this.queue.length > 0; }

  request(updatePreview: boolean, run: RefreshRun): Promise<void> {
    const coalesced = this.activeKind === 'normal' || Boolean(this.pendingNormal);
    this.requests++;
    if (updatePreview) this.previewRequests++;
    if (coalesced) this.coalescedRequests++;
    recordRefreshRequest(updatePreview, coalesced);
    if (this.pendingNormal) {
      this.pendingNormal.updatePreview ||= updatePreview;
      return this.pendingNormal.deferred.promise;
    }
    const request = { updatePreview, run, deferred: deferred() };
    this.pendingNormal = request;
    this.queue.push({ kind: 'normal', request });
    this.start();
    return request.deferred.promise;
  }

  requestExact(updatePreview: boolean, run: RefreshRun): Promise<void> {
    this.requests++;
    if (updatePreview) this.previewRequests++;
    recordRefreshRequest(updatePreview, false);
    const request = { updatePreview, run, deferred: deferred() };
    this.queue.push({ kind: 'exact', request });
    this.start();
    return request.deferred.promise;
  }

  private start() {
    if (this.inFlight) return;
    const worker = Promise.resolve().then(() => this.drain());
    this.inFlight = worker;
    worker.then(
      () => this.finish(worker),
      () => this.finish(worker)
    );
  }

  private finish(worker: Promise<void>) {
    if (this.inFlight !== worker) return;
    this.inFlight = undefined;
    if (this.queue.length) this.start();
  }

  private async drain() {
    try {
      while (this.queue.length) {
        const entry = this.queue.shift()!;
        if (entry.kind === 'normal' && this.pendingNormal === entry.request) this.pendingNormal = undefined;
        this.activeKind = entry.kind;
        this.runs++;
        recordRefreshRun();
        try {
          await entry.request.run(entry.request.updatePreview);
          entry.request.deferred.resolve();
        } catch (error) {
          entry.request.deferred.reject(error);
        }
      }
    } finally {
      this.activeKind = undefined;
    }
  }

  stats(): RefreshCoordinatorStats {
    return Object.freeze({
      requests: this.requests,
      runs: this.runs,
      coalescedRequests: this.coalescedRequests,
      previewRequests: this.previewRequests
    });
  }
}
