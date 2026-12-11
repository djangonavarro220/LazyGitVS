# LazyGitVS parity gap report

This report is the product-facing ranking derived from the canonical census:

- Executive index: [`docs/lazygit-parity-ledger.json`](lazygit-parity-ledger.json)
- Full normalized evidence: [`docs/lazygit-parity-census.json`](lazygit-parity-census.json)
- Readable census summary: [`docs/lazygit-parity-census.md`](lazygit-parity-census.md)

`CENSUS_COMPLETE` means the requested LazyGit keybinding and functional-contract surfaces are mechanically inventoried, normalized, classified, and reconciled. The separate evidence closure is also `CLOSED`: the historical 331-row deficient-evidence set is represented exactly once across eight portable `COMPLETE` artifacts, with `missingSet: []`. This does **not** mean product parity. Product gaps remain explicitly `MISSING` (184 rows) or `PARTIAL` (341 rows); this artifact does not mark any gap done.

## Current usable foundations

- LazyGit-compatible keymap/config reader (`keybinding`, `gui`, `git.autoFetch`, and `customCommands` templates/prompts) with VS Code-native QuickPick, editor, SCM, and real-Git surfaces.
- Numbered Status, Files, Branches, Commits, Stash, Conflicts, Tags, and Remotes panels with virtualized large lists and incremental webview updates.
- Files staging/discard/reset/stash/commit slices, HUNK/LINE mode, scoped editor ownership, Diffing menu (`W`, including `r` diff against ref), and real Git-state refresh guards.
- Bounded commit operations and operation-state recovery where the census says `PARTIAL`; bounded behavior is not represented as full upstream parity.
- Undo/redo reflog actions and operation-state detection are available on their supported LGVS surfaces.

## Targeted audit findings

### `m` — merge/rebase options (`PARTIAL`)

Upstream `m` is the global **View merge/rebase options** action: it is state-sensitive, exposes continue/abort/skip according to the active operation, keeps cancellation non-mutating, and preserves recovery state. LGVS has a real operation detector and `c`/`a`/`s` actions with repository/state revalidation, but its QuickPick labels, exact menu lifecycle, conflict follow-up prompts, and full upstream presentation are not identical. Keep this as `PARTIAL`, not done.

### Tags `<enter>` — view tag commits (`PARTIAL`, implemented)

Upstream binds `<enter>` to **View commits** for the selected tag in a transient `SubCommits` context. LGVS now enters tag-scoped `Commits · <tag>` (`commitListForTag`), resets to the tag's first commit, supports `+` commit pagination, and returns to `7 Tags` on `Esc`; standalone upstream `SubCommits` stack differences and full sub-context parity remain partial.

### Remotes `<enter>` — view remote branches (`PARTIAL`, implemented)

Upstream binds `<enter>` to **View branches** for the selected remote in a `RemoteBranches` context. LGVS now enters `Remote branches · <remote>` inside `8 Remotes`, supports `<enter>` to inspect a remote branch's commits, returns cleanly on `Esc`, and reports `No branches for this remote. Press f to fetch.` when empty; standalone upstream `RemoteBranches` stack differences remain partial.

### `i` — start interactive rebase (`MISSING`)

Upstream `i` belongs to Local Commits and starts interactive rebase from the first merge/main-branch boundary, using `--interactive --autostash --keep-empty --no-autosquash --rebase-merges` plus an initial `break`. It is not “rebase from the selected row.” LGVS has no equivalent upstream start route or status/main-boundary model.

### Bounded remote-branch checkout slice (`PARTIAL`, implemented)

LGVS now has a focused remote-row `Space`/`n` route for the current flattened Branches list: exact checkout-mode title/prompt/order/tooltips, existing-local short-circuit using live refs before and after async UI, tracked versus explicit detached checkout, remote-aware branch naming with `--no-track`, synchronous strict branch-model refresh after tracking-ref creation, dirty-worktree Autostash/retry/pop with context revalidation between steps, cancellation, surfaced stash/retry/pop/refresh errors, frozen repository/HEAD/selection/remote-ref validation before mutation, identity-based selection across worktree rows, and one focus owner. This closes the bounded checkout route with real-Git coverage; it does **not** claim the separate `Remotes` → `RemoteBranches` context, remote action set, worktree creation, or full upstream panel parity.

## Ranked next work

### NEED

1. **Bounded top-level Files `<ctrl+f>` find-base-for-fixup** (`shared-ctrl-f`) — stage-first zero-context analysis, exact candidate/error behavior, tracked-only `git add -u` for unstaged success, no commit creation, and exact Commits selection/focus recovery. The Staging binding is a possible later scope expansion, not permission to guess at model semantics.

### MAYBE

- Tags and Remotes nested contexts, RemoteBranches commit view, worktree options, Reflog/Submodules/secondary panels, and broader stash variants.
- Full commit/rebase/cherry-pick parity beyond the bounded slices already documented in the census.
- Broader custom command actions (non-`git` interactive TUIs/pagers, `context: subCommits`, `context: localBranches` vs `remoteBranches` nuance), custom pagers/diff renderers, and layout/theme customization.

### REJECT

- Claiming generic flattened branch checkout is exact remote checkout parity because `git checkout origin/name` happens to produce detached `HEAD`.
- Treating `git checkout -b name` as upstream tracking parity, or collapsing existing-local and absent-local remote cases.
- Implementing `Ctrl+F` as `git commit --fixup`, guessing `main`/`master` status, or reusing `git add -A` where upstream requires tracked-only staging.
- Recreating terminal-only screen/pager behavior cosmetically when VS Code is the host surface.

## Census maintenance rules

- Preserve both pinned and current archive contracts, including commit, tree and SHA-256; pinned defines parity while current remains drift evidence only.
- Keep one row per section/context/key/action for all 294 bindings.
- Keep dynamic menus, operation-state variants, and behavior-changing configuration as separate functional-contract rows.
- Classify implementation gaps without changing product behavior or marking them complete without new evidence. Evidence closure is separate from product-gap status: `missingSet: []` is evidence-complete, while the product still has 184 `MISSING` and 341 `PARTIAL` rows.
- Keep Files `<ctrl+f>` find-base-for-fixup as the next `NEED` priority; retain the targeted `m` and `i` findings plus the remaining upstream `SubCommits`/`RemoteBranches` caveats. Keep the bounded remote-checkout slice explicitly separate from the remaining `RemoteBranches`/worktree scope.

## Evidence-backed bounded implementation slices

These checked items describe bounded LGVS behavior already exercised by source/tests. They are not a claim that the corresponding upstream functional contract is fully closed.

- [x] Show merge/rebase/cherry-pick state in Status as `(operation) repo → branch`.
- [x] Open operation options with `m`: `c` continue, `a` abort, and `s` skip where applicable.
- [x] Detect revert operation status and expose `c` continue, `a` abort, and `s` skip options.
- [x] Tags `<enter>` views tag-scoped commits and returns on `Esc`; Remotes `<enter>` enters remote branches and drills down to commits (`SubCommits`/`RemoteBranches` standalone stack differences stay `PARTIAL`).
- [x] Config `customCommands` (`prompts`, `{{.Form.*}}` / `{{.Selected*}}` templates) and Diffing menu `r` diff-against-ref work in bounded LGVS form.
- [x] Bounded remote-branch `Space`/`n` checkout: existing-local short-circuit, tracking/detached choice, remote-aware naming, dirty-worktree recovery, cancellation, and identity-based refresh/selection; full `RemoteBranches` stack parity/worktree options remain open.
- Branches `<enter>` views commits for the selected branch; re-audited against lazygit keybinding docs/source extract.
- [x] Commits `viewBisectOptions` remains a separate workflow; Bisect remains intentionally outside Status.

The following bounded slices remain partial and must not be promoted to full parity without the missing guards, ranges, and state contracts:

- **Bounded partial Create fixup commit slice** — configured `F` routes through the native menu; the full upstream fixup contract remains open.
- **Bounded partial Apply fixup commits slice** — `S` is stateful and tested; Autosquash/apply fixups `S` still has open upstream differences.
- **Bounded partial Drop slice** — interactive rebase is explicit; full merge/active-rebase/dirty auto-stash behavior remains open.
- **Bounded partial Edit slice** — Edit/start interactive rebase `e` is bounded to validated selections and keeps recovery state.
- **Bounded partial Fixup slice** — active-rebase todo edits remain an explicit boundary.
- **Bounded partial Move down/up slice** — Move commit down/up `<ctrl+j>` / `<ctrl+k>` remains scoped to the supported commit lane.
- **Bounded partial Reword slice** — Reword/amend selected non-HEAD behavior is bounded and not a full history contract.
- **Bounded partial Squash-down slice** — active-rebase todo edits remain an explicit boundary.
- **Bounded partial C/V/reset cherry-pick slice** — Full upstream cherry-pick parity remains open; auto-stash and merge commits stay deferred.
- **Bounded partial Commit-files checkout slice**.
- **Bounded Commit-files clipboard slice**.
- **Bounded partial Commit-files discard slice** — active-rebase todo editing remains an explicit boundary.
