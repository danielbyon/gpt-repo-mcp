# Issue #9 cumulative independent review

- Repository: `danielbyon/gpt-repo-mcp`
- Branch: `codex/issue-9-effective-read-limits`
- Approved baseline: `906986188aa837779a73f7f52d67565da5e24718`
- Development-process pin: `2026.11.27` at `a536fa90a473c346ac5df8b12125a6d2e877ee78`
- Original reviewed candidate: `56db622ed9d4ac2bbec9e133e81786b002926a2f`
- Reviewed correction/test candidate: `b25a9658c7d098287066c9e7becc42e3d6416ec0`

## Original review findings

The [original manifest](original/original-evidence-manifest.md) records the original local Cubic logs, their byte sizes, and SHA-256 digests. Readable copies are included beside the manifest with local filesystem paths redacted; their published-copy hashes are in [the evidence redaction map](../redaction-map.md).

| Record | Finding and recorded source anchor | Disposition |
|---|---|---|
| `original/gpt-repo-mcp-issue9-cubic-review.log` | P2: glob expansion loses tree-truncation visibility at `src/services/read-many-service.ts:83`; search loses it at `src/services/search-service.ts:33`. | The remaining partial-result behavior is documented as a compatibility boundary. |
| `original/gpt-repo-mcp-issue9-cubic-review-bounded.log` | P1: glob pagination can skip files at `src/services/read-many-service.ts:71`. | The unapproved cross-tree continuation design was removed. |
| `original/gpt-repo-mcp-issue9-cubic-review-pagination.log` | P1: glob pagination can skip files at `src/services/read-many-service.ts:73`. | The cross-tree continuation design was removed. |
| `original/gpt-repo-mcp-issue9-cubic-review-final.log` | P1: glob pagination can omit files at `src/services/read-many-service.ts:86`. | The request-wide cross-tree loop was removed. |
| `original/gpt-repo-mcp-issue9-cubic-final.log` | P1: truncated search scans cannot resume at `src/services/search-service.ts:87`. | Cross-tree search continuation was removed; the established search cursor remains. |
| `original/gpt-repo-mcp-issue9-cubic-review-rerun.log` | P2: glob matches beyond the tree limit cannot be paged at `src/services/read-many-service.ts:79`. | The bounded-tree completeness limit is recorded in the [compatibility note](../deferred-pagination-compatibility.md). |
| `original/gpt-repo-mcp-issue9-cubic-search-fix.log` | No issues reported in an intermediate snapshot. | Intermediate review only; it does not establish review of the final tree. |

The three `findings-*.log` files are test output from intermediate pagination experiments, not reviewer conclusions. The unapproved `rm2:` and `sr2:` cursor formats, cross-tree continuation behavior, associated documentation, and tests were removed.

The original Cubic records identify source files and finding anchors but do not record per-run commit SHAs or complete reviewed line ranges. The table preserves those recorded anchors without presenting them as full diff coverage.

## Correction and cross-platform review records

1. `correction-cubic-review.log` reported P1 findings at `src/services/read-many-service.ts:79` and `src/services/search-service.ts:33`: glob and search can return incomplete results when the bounded tree is truncated. The approved scope retains established response semantics, so this behavior remains documented for separate pagination work. The log reviewed an uncommitted correction delta and does not identify its own commit SHA.
2. Eevee reviewed candidate `56db622ed9d4ac2bbec9e133e81786b002926a2f` plus an uncommitted correction delta. The review identified stale PR-description claims about cross-tree cursors and cache-key contents. Those claims were corrected. The note records the PR-description and workflow-command scope but no line-number range.
3. Psyduck reviewed the two-line workflow-timeout diff immediately before `8a5996bd83ade9fbb421a74a0aaff6a4115defa2`, reported no actionable finding, and confirmed existing qualification steps remained. The reviewed additions were `.github/workflows/ci.yml:171` and `:237`.
4. `followup-cubic-review.log` reported no issue after reading `.github/workflows/ci.yml`; it records no SHA or line range.

The cited source line numbers are the anchors recorded in the original review artifacts, not claims that those exact line numbers still identify the same code in the corrected candidate.

## Independent review of the test and evidence correction

The read-only review inspected candidate `b25a9658c7d098287066c9e7becc42e3d6416ec0` against parent `8a5996bd83ade9fbb421a74a0aaff6a4115defa2`.

| Reviewed path | Recorded range |
|---|---|
| `tests/semantic-review-service.test.ts` | Full file, lines 1–125; new cases at 34–56 and helper change at 102–108. |
| `tests/failure-diagnose-service.test.ts` | Full file, lines 1–118; new cases at 36–56 and helper change at 66–72. |
| Evidence packet at candidate `b25a9658...` | README 1–9; bootstrap record 1–21; pagination note 1–5; validation 1–34; this review record 1–63; local cumulative record 1–37; original manifest 1–14; both follow-up notes and logs in full; all ten original logs in full. |

The reviewer traced the existing tree and Symbol Index limit paths. No actionable code or test finding was reported. The new cases reuse existing fixtures and check both truncation signaling under an entry cap and suppression of symbol/test correlations under a depth cap while retaining direct diagnostic evidence.

Two evidence findings were reported:

1. **P2, validation binding:** the first packet described a test tree based on `8a5996bd...`, omitted the referenced local test/coverage output files, and could not bind its Windows/macOS status to `b25a9658...`. The affected and focused suites, full suite, and repository checks were rerun at `b25a9658...`. Their readable transcripts and SHA-256 digests are now included under `../validation/`; the final PR candidate's Windows and macOS results are linked from the PR description.
2. **P3, bootstrap provenance:** the published bootstrap note summarized the registry response without attaching its payload. The note now labels that historical observation as operator-recorded and states that the original response was not retained. A separate read-only registry query on 2026-11-30 is documented in [the registry snapshot](../bootstrap-registry-observation.md): its canonical structured result has SHA-256 `20d381edb1dcbe5b0e363f2eaaa7a2bc444fe7bcac933aaadc920a38c1683fba`, and the published table lists SHA-256 for all 33 roots alongside the task-worktree path digest, which is absent from the result. This current query corroborates the `never-enrolled` disposition without pretending to restore the missing historical payload. No enrollment was attempted.

The original raw manifest remains unchanged. Published copies of the original review logs redact local filesystem paths and normalize log line endings; the redaction map records their published hashes. The bootstrap record also redacts local paths and labels the missing original response payload.

### Evidence follow-up review

A read-only follow-up inspected evidence candidate `9380d3f0d0b4602a13a281cfef955ab501e27e33`. It confirmed the validation-binding finding was resolved, but kept the bootstrap finding open because the first follow-up registry summary did not expose an auditable record set. It also found a machine-specific linker path in published validation and review logs. Candidate `5d17171fbc586af129dc26d148da295a654b144b` added the complete 33-root digest table, the task-worktree digest, and path redactions.

The final follow-up verified the table against the locally retained structured `repo_list_roots` response: all 33 path digests match, and the task-worktree digest is absent. It verified the validation and redaction manifests and confirmed the local linker and evidence paths are not present in the published copies. The primary paths it identified were `bootstrap-registry-observation.md`, `redaction-map.md`, `validation/manifest.md`, and this cumulative review; it did not retain line-slice ranges for that follow-up.

The validation finding is resolved. The current registry query is source-verifiable; the historical bootstrap response itself was never retained. That historical observation remains explicitly operator-recorded, with the current read-only query as corroborating evidence. No enrollment was attempted. The only remaining provenance limit is the unavailable original bootstrap response payload.

## Local evidence-packet review

The required local `cubic review` of the evidence-only correction first reported a P2 because the affected-suite transcript exposed the ignored local coverage-config path. The published transcript now uses `<LOCAL_COVERAGE_CONFIG>`, and the final local rerun exited successfully with no findings. The CLI reported that it ran without repository context because this account could not access the repository metadata; the uncommitted changes were still reviewed locally. No hosted Cubic or Codex review was requested.

## Final-candidate binding

The implementation and test changes reviewed above are in `b25a9658c7d098287066c9e7becc42e3d6416ec0`. Later readiness commits contain evidence documentation only; they do not change `src/` or `tests/`. The evidence-correction review is bound to `5d17171fbc586af129dc26d148da295a654b144b`. The final PR head and its CI run are recorded in the PR description so the exact published candidate remains visible without misattributing the original reviews to a newer tree.
