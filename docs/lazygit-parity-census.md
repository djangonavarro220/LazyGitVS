# LazyGitVS parity census

**Status: CENSUS_COMPLETE.** The 528-row inventory is mechanically complete: 294/294 binding rows and 234/237 normalized functional-contract rows are reconciled, with 3 duplicate raw IDs retained in the original inventory.

Census completeness is not product parity. The product verdict distribution remains:

- EXACT: 2
- PARTIAL: 341
- MISSING: 184
- VS_CODE_EXCEPTION: 1

`missingSet: []` means no deficient evidence rows remain. `productGapSet` is separate and contains exactly the 184 product `MISSING` row IDs; those gaps are not claimed as parity-complete.

The historical 331-row evidence-deficient set is closed through eight portable `COMPLETE` evidence artifacts under `docs/lazygit-parity-evidence-waves/`. The closure is fail-closed and replayable through `docs/lazygit-parity-reconciliation.json`; independent controller validation records 221 replayable merger absence probes (bad: 0), plus the commit/subcommit reference/query checks. This closes evidence provenance, not the 184 product gaps or the 341 `PARTIAL` behaviors.
