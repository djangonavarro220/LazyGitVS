# LazyGitVS performance benchmarks

This repository keeps a pinned, observational performance baseline for LazyGitVS `0.1.104`. The baseline is a measurement gate, not an optimization: it records where refresh work goes before any behavior change is accepted.

## Blocking deterministic component benchmark

Run from a clean checkout after dependencies are available:

```bash
npm run benchmark:performance
```

The command compiles the extension and runs `scripts/benchmark-performance.js` against a temporary real Git repository. It has no wall-clock acceptance gate. Its stable count contract for the `0.1.104` fixture is limited to instrumented discovery, Git components, and refresh-coordinator burst behavior:

| Component | Baseline / gate |
| --- | ---: |
| Workspace discovery calls | `1` |
| Discovery Git subprocesses | `3` |
| Refresh Git subprocesses | `7` |
| Total attributed Git subprocesses | `10` |
| Burst refresh requests | `9` |
| Actual refresh runs after coalescing | `2` |
| Coalesced burst requests | `8` |
| Burst requests carrying preview work | `1` |

The fixture contains one repository, 12 tracked files, and one changed file. The Git command histogram is part of the output and is intentionally exact: discovery uses `rev-parse`, `branch --show-current`, and porcelain status; the refresh component batch uses changed files, branches/worktree, tags, remotes, commits, and stashes.

The benchmark measures the instrumented, attributable discovery and Git components plus the standalone refresh-coordinator burst; it does not execute a full controller refresh. `npm run benchmark:performance` is intentionally a local/heavy benchmark and is not part of CI or the `npm test` script.

Render fan-out is intentionally absent from the benchmark output: the benchmark never invokes production render helpers. Render counters are observable only through a live `LazyGitVS: Dump health`; structural/all-panel versus selection-only behavior remains guarded separately by the existing static test `test/performanceActivePanelRenderOnly.test.js`.

Elapsed component time is printed as context only. Future work must not replace the count gates with a machine-dependent timing guess. If a legitimate optimization changes a count, update this baseline only together with an explanation and a new deterministic test.

## Runtime counters

`src/performanceMetrics.ts` is a small in-memory observer. Its `workspace.performance` metrics subsection records no paths, commit messages, file names, payloads, or debug logs. The pre-existing complete health dump also contains workspace/config fields that can include paths, so this is not a blanket path-free claim. `LazyGitVS: Dump health` exposes the current snapshot in the named `lazygitvs-preview:` document:

- **Discovery:** started/completed discovery calls and the number of repositories observed.
- **Git:** subprocess count, `subprocessElapsedSumMs` for diagnosis only, command names, and origin (`discovery`, `refresh`, or `other`). The sum can exceed wall time because refresh subprocesses overlap.
- **Refresh:** requests, actual coordinator runs, requests coalesced behind an in-flight run, and requests that requested preview work.
- **Render:** structural (`renderAll`), focused-panel, and active-panel render calls; requested panel fan-out; and panel renders that had an attached webview.
- **Input:** webview message count by message type and panel at the host boundary. This is a counter, not a claim of physical keyboard latency.

These counters are cumulative for the extension lifetime. `LazyGitVS: Reset state` clears controller/UI state but does not reset performance metrics; a new extension activation starts a new in-memory observer.

The production refresh behavior is unchanged. The observer is only incremented at existing discovery, Git, coordinator, input, and render boundaries.

## Existing complementary gates

Do not duplicate the existing list-model benchmark or UI source guards:

```bash
# Existing 10,000-item Files tree benchmark and all deterministic tests.
npm test

# Existing exact 320/2k/10k × 1/4/16 telemetry matrix, when VS Code/Xvfb is available.
npm run verify:telemetry

# Existing real Extension Development Host diagnostic.
LGVS_DOGFOOD_CDP_PORT=9541 npm run dogfood:ui:no-vim
```

`test/listModelPerformance.test.js` remains the Files tree allocation/semantic benchmark. `test/performanceActivePanelRenderOnly.test.js`, `test/performanceRefreshParallel.test.js`, `test/performanceFilesPreviewDebounce.test.js`, and `test/refreshSelectionCoalescing.test.js` remain the existing behavior guards; the new benchmark adds attributable counters and a stable refresh-component baseline rather than restating those source assertions.

The telemetry matrix attempts to observe cold/warm `sidebarReadyMs`, `panelRenderedReadyMs`, CDP input dispatch acknowledgement, DOM nodes, RSS, and child processes. Those values are advisory only when the run produces valid samples. The current CDP dispatch and workbench-text boundaries do not prove command settlement, destination webview readiness, focus acknowledgement, or paint; therefore they are not decision-grade evidence for refresh/render optimization.

If Extension Development Host/CDP cannot enter or focus an isolated `WebviewView`, retain the deterministic benchmark and classify the missing runtime evidence as harness infrastructure. Do not invent refresh, render, or input numbers from a failed UI lane.

## Decision limit

This scaffold can prove workload shape, duplicate Git work, coalescing behavior, and cumulative runtime counts. It cannot by itself attribute user-visible latency to controller orchestration, Git batch wall time, JavaScript/model work, webview DOM work, or paint. Do not accept an optimization on these counters alone; require a valid production refresh sample with an explicit destination-ready acknowledgement, or a narrowly scoped component benchmark for the component being changed.
