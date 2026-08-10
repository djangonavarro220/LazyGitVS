# LazyGitVS parity census

Canonical machine-readable index: [`lazygit-parity-ledger.json`](lazygit-parity-ledger.json). Full normalized rows and evidence: [`lazygit-parity-census.json`](lazygit-parity-census.json).

**Status: CENSUS_INCOMPLETE.** Mechanical inventory and normalized classification are complete, but behavior-grade semantic absence evidence remains open for exactly **331** evidence-deficient rows. `missingSet` is an evidence-closure inventory of row IDs, not a product-behavior missingness set. No product gap is marked done by this bounded closeout.

## Coverage

- Bindings: **294/294** mechanically inventoried, classified, and reconciled from `docs/lazygit-parity-audit.md`; each section/context/key/action remains a separate row.
- Functional contracts: **234/237** raw lane rows normalized; **3** duplicate raw IDs merged by explicit ownership (`commit-files.checkout`, `commit-files.discard` → Files/Main; `worktrees` → secondary panels).
- Known sets represented: dynamic menus **32**, operation-state variants **35**, behavior-changing config **34**.
- Evidence closure: **331** rows remain open under reason `semantic-absence-evidence-not-yet-closed`; the rows retain research probes only, not synthetic absence proof.

## Verdict totals

| Verdict | Binding rows | Functional contracts | Total |
|---|---:|---:|---:|
| `EXACT` | 2 | 0 | 2 |
| `ADAPTED_EQUIVALENT` | 0 | 0 | 0 |
| `PARTIAL` | 46 | 148 | 194 |
| `MISSING` | 246 | 85 | 331 |
| `VS_CODE_EXCEPTION` | 0 | 1 | 1 |

## Evidence-closure contract

- `EXACT` and `ADAPTED_EQUIVALENT` retain direct runtime/controller evidence plus focused test or dogfood evidence.
- `PARTIAL` retains direct runtime-slice evidence and an explicit missing boundary; it is not promoted to exact parity.
- Current `MISSING` rows have no positive LGVS evidence and no accepted absence evidence. Their former synthetic row-ID probes were discarded and each is listed in `missingSet` with the exact closure reason.
- A future `MISSING` row may leave `missingSet` only after executable absence evidence uses semantic anchors tied to an action, config symbol, or controller route. Row-ID-derived literals/regexes are rejected.
- `CENSUS_COMPLETE` requires zero evidence-deficient rows and `missingSet: []`; this artifact intentionally does not satisfy that gate.

## Reconciliation inventory scope

`scripts/reconcile-parity-census.js --check` verifies the committed `docs/lazygit-parity-reconciliation.json` inventory: all five lane counts and raw IDs, normalized memberships, three duplicate groups with ownership, and dynamic-menu/operation-state/config known-set membership. It checks and normalizes this structured inventory only; it does **not** regenerate the full census rows or close semantic absence evidence.

## Ranked product gaps (census findings, no implementation claims)

### NEED

1. **Remote-branch checkout** (`branches.remote-checkout`): LGVS can enter detached behavior through a flattened branch route, but does not expose the upstream existing-local short-circuit or the ordered **New local branch** versus **Detached head** choice, tracking argv, remote-aware `n`, dirty-worktree autostash, and exact cancellation/recovery contract.
2. **Files `<ctrl+f>` find-base-for-fixup** (`shared-ctrl-f`): implement only the bounded top-level Files route first; preserve staged-first zero-context analysis, ambiguity/error text, tracked-only `git add -u`, no commit creation, and exact selection/focus recovery.

### MAYBE

- Tags/Remotes nested contexts, RemoteBranches commit view, worktree options, reflog/submodules/secondary panels, and the Staging `<ctrl+f>` scope expansion.
- Broader config migration/custom-command/diff-renderer parity after core workflows.

### REJECT

- Claiming generic flattened branch checkout is exact remote parity; using `git checkout origin/name` as proof of the explicit detached choice; or treating `git checkout -b name` as tracking parity.
- Implementing `Ctrl+F` by creating a fixup commit, guessing main-branch status, or reusing `git add -A`.
- Cosmetic terminal screen/pager duplication where VS Code is the host surface.

## Targeted audit resolutions

- **`m`**: upstream is the global **View merge/rebase options** action; the menu is state-sensitive (continue/abort/skip) and cancellation is non-mutating. LGVS has an operation detector and `c/a/s` actions with repo/state revalidation, but its QuickPick labels, conflict follow-up, and exact upstream menu lifecycle remain `PARTIAL`.
- **Tags `<enter>`**: upstream pushes a transient **SubCommits** context for the selected tag and returns to Tags on Escape. LGVS `enter()` calls `tagMenu()` instead; verdict `MISSING`.
- **Remotes `<enter>`**: upstream copies selected remote branches into a transient **RemoteBranches** context; empty remotes show `No branches for this remote`. LGVS `enter()` calls `remoteMenu()` and has no equivalent context; verdict `MISSING`.
- **`i`**: upstream starts interactive rebase from the first merge/main boundary with `--interactive --autostash --keep-empty --no-autosquash --rebase-merges` and an initial `break`; LGVS has no equivalent start route/model boundary; verdict `MISSING`.

## Verification provenance

- Pinned evidence is checked against the committed LazyGit archive; current upstream SHA/date are drift metadata only and explicitly not claimed offline-reproducible.
- LGVS evidence is tied to the reviewed LGVS commit. Open evidence-closure rows retain research probes only.
- The validator enforces schema v2, exact 294 binding rows, unique contextual IDs, allowed verdicts, normalized unique contracts, provenance/count reconciliation, current metadata format, verdict-specific evidence, exact `missingSet` equality, and optional external marker consistency.
