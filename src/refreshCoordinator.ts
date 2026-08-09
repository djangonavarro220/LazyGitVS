import { recordRefreshRequest, recordRefreshRun } from './performanceMetrics';

export type RefreshCoordinatorStats = Readonly<{
  requests: number;
  runs: number;
  coalescedRequests: number;
  previewRequests: number;
}>;

export class RefreshCoordinator {
  private inFlight?: Promise<void>;
  private pending = false;
  private pendingPreview = false;
  private requests = 0;
  private runs = 0;
  private coalescedRequests = 0;
  private previewRequests = 0;

  get isInFlight() { return Boolean(this.inFlight); }
  get hasPending() { return this.pending; }

  request(updatePreview: boolean, run: (updatePreview: boolean) => Promise<void>): Promise<void> {
    const coalesced = this.pending || Boolean(this.inFlight);
    this.requests++;
    if (updatePreview) this.previewRequests++;
    if (coalesced) this.coalescedRequests++;
    recordRefreshRequest(updatePreview, coalesced);
    this.pending = true;
    this.pendingPreview ||= updatePreview;
    if (!this.inFlight) {
      this.inFlight = (async () => {
        try {
          while (this.pending) {
            const preview = this.pendingPreview;
            this.pending = false;
            this.pendingPreview = false;
            this.runs++;
            recordRefreshRun();
            await run(preview);
          }
        } finally {
          this.inFlight = undefined;
        }
      })();
    }
    return this.inFlight;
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
