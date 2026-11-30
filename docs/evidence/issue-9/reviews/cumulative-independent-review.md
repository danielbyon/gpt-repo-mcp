# Issue #9 cumulative independent review

- Date: 2026-11-30
- Repository: `danielbyon/gpt-repo-mcp`
- Branch: `codex/issue-9-effective-read-limits`
- Approved baseline: `906986188aa837779a73f7f52d67565da5e24718`
- Process pin: `2026.11.27` at `a536fa90a473c346ac5df8b12125a6d2e877ee78`
- Original reviewed candidate: `56db622ed9d4ac2bbec9e133e81786b002926a2f`

## Review records

### Original local Cubic runs

The [original manifest](original/original-evidence-manifest.md) preserves ten local Cubic logs and their SHA-256 digests. The seven review logs say they reviewed uncommitted changes. They do not identify a commit SHA for each run or give a complete list of reviewed line ranges. Their reliable source anchors are the findings below; those anchors are not full reviewed ranges.

| Record | Finding and recorded source anchor | Disposition |
| --- | --- | --- |
| `original/gpt-repo-mcp-issue9-cubic-review.log` | P2: glob expansion loses tree truncation visibility at `src/services/read-many-service.ts:83`; search loses it at `src/services/search-service.ts:33`. | Retained as a documented compatibility boundary. |
| `original/gpt-repo-mcp-issue9-cubic-review-bounded.log` | P1: glob pagination can skip files at `src/services/read-many-service.ts:71`. | The cross-tree continuation design was removed. This finding describes that removed design. |
| `original/gpt-repo-mcp-issue9-cubic-review-pagination.log` | P1: glob pagination can skip files at `src/services/read-many-service.ts:73`. | The cross-tree continuation design was removed. This finding describes that removed design. |
| `original/gpt-repo-mcp-issue9-cubic-review-final.log` | P1: glob pagination can omit files at `src/services/read-many-service.ts:86`. | The request-wide cross-tree loop was removed. |
| `original/gpt-repo-mcp-issue9-cubic-final.log` | P1: truncated search scans cannot resume at `src/services/search-service.ts:87`. | Cross-tree search continuation was removed; established search cursor behavior remains. |
| `original/gpt-repo-mcp-issue9-cubic-review-rerun.log` | P2: glob matches beyond the tree limit cannot be paged at `src/services/read-many-service.ts:79`. | The incomplete-tree behavior is recorded in [the compatibility note](../deferred-pagination-compatibility.md). |
| `original/gpt-repo-mcp-issue9-cubic-search-fix.log` | No issues reported in that intermediate snapshot. | Intermediate review only; it does not establish final-tree review. |

The three `findings-*.log` records are failing and passing test runs from the intermediate pagination experiment. They are preserved as test evidence, not reviewer conclusions. The unapproved cross-tree cursor tests and documentation were removed.

### Correction review records

1. `correction-cubic-review.log` reports P1 findings at `src/services/read-many-service.ts:79` and `src/services/search-service.ts:33`: a truncated tree can leave glob or search results incomplete without the new pagination signal Cubic expected. The approved plan preserves existing response semantics and excludes pagination redesign, so this remains a documented scope limitation. The log reviewed an uncommitted correction delta and does not name its own SHA. The cumulative local record maps the resulting correction commit to `09e34c768b8103bc30537230dd9647798dae48f1`, whose parent is `56db622ed9d4ac2bbec9e133e81786b002926a2f`.
2. Eevee's read-only review covered head `56db622ed9d4ac2bbec9e133e81786b002926a2f` plus the uncommitted correction delta. It found stale PR-description claims about cross-tree cursors and cache-key contents, and confirmed the Windows and macOS workflow syntax. The recorded scope is the PR description and the workflow command changes; the review note does not give line ranges. Its findings were addressed in the PR description.
3. Psyduck's read-only review covered the staged two-line timeout diff immediately before `8a5996bd83ade9fbb421a74a0aaff6a4115defa2`. It reported no actionable findings and confirmed that existing qualification steps stayed in place. That commit contains the reviewed timeout-only diff. This review binds the delta, not the entire final tree.
4. `followup-cubic-review.log` reports no issues after reading `.github/workflows/ci.yml`. The log does not state a SHA or complete line range.

The original local review manifest and logs remain byte-for-byte copies. The independent review notes and local correction review logs are preserved alongside this record.

## Recorded review ranges

The original Cubic activity logs list source files it read and include the finding line anchors in the table above. They do not record line slices or complete diff ranges. The Eevee note records the PR-description and workflow-command scope without line numbers. Psyduck reviewed exactly the two timeout additions at `.github/workflows/ci.yml:171` and `.github/workflows/ci.yml:237`, which are the two lines in commit `8a5996bd83ade9fbb421a74a0aaff6a4115defa2`. The follow-up Cubic log records a read of the workflow file but no line range.

The original manifest validation matched the byte size and SHA-256 digest for all ten source records. These additional copied records have the following SHA-256 digests:

| Record | SHA-256 |
| --- | --- |
| `../bootstrap-enrollment.local.md` | `dfe357e4b22db10da3be93a1989e864eb1b9eefd6c01c40384097740af1aa623` |
| `cumulative-review.local.md` | `48dec5b3c29016ce54873b9e8c0e228d5e33ef2bd07261b17cc3c465b6fa67a1` |
| `independent-review-Eevee.md` | `e2cbdf1881b690e150b52f84ffcfcf798d0575ba7053573fd36b1de0d5e71b41` |
| `independent-review-Psyduck.md` | `7b629f903ef955cb7674e963f8fda79703d701ffabc8d4a6c0491e4c7f4ad36d` |
| `correction-cubic-review.log` | `3bfa68c0120d3413f1d62e98c316cfecd2be2c172e2c046562b0a6f4f009f76c` |
| `followup-cubic-review.log` | `62b3afa03535490d2839d34e91bb0ddea58d0392e6ef9e3ef406c1db66dd7728` |
| `original/original-evidence-manifest.md` | `ab0efd9d419c467485d175c1b0ff4a7cdf3d4eecb7e36312b476caf86d3eab7e` |

## Findings carried into the corrected candidate

1. The `rm2:` and `sr2:` formats and cross-tree continuation behavior were removed. Their cursor, skipped-file, and continuation findings no longer apply to the final implementation.
2. Batch glob and search still stop at the bounded tree result and can omit files on later tree pages. The [compatibility note](../deferred-pagination-compatibility.md) records this behavior and why Issue #9 retains the established cursor, count, ordering, and truncation contract.
3. Tree-limit propagation, bounded file reads, short-read copying, runtime string-limit error mapping, cache metadata eligibility, and Windows/macOS service-suite commands remain part of the correction. The existing cache key and path remain unchanged.

## Candidate binding and evidence limits

The original logs do not establish that each review ran against one exact commit, and the finding line numbers are anchors from their review snapshots. The recorded candidate for the original review package is `56db622ed9d4ac2bbec9e133e81786b002926a2f`. The correction commits are `09e34c768b8103bc30537230dd9647798dae48f1` and `8a5996bd83ade9fbb421a74a0aaff6a4115defa2`. The latter's independent review binds only its two-line workflow timeout delta.

The targeted derived-review and diagnostic qualification is new to this follow-up. Its independent review and exact candidate binding will be added here after that review finishes. No existing review is described as a full-tree review of a candidate it did not inspect.
