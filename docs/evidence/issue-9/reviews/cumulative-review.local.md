# Issue #9 cumulative correction review

Date: 2026-11-30
Repository: `danielbyon/gpt-repo-mcp`
Worktree branch: `codex/issue-9-effective-read-limits`
Approved baseline: `906986188aa837779a73f7f52d67565da5e24718`
Reviewed candidate: `56db622ed9d4ac2bbec9e133e81786b002926a2f`
Process pin: `2026.11.27` at `a536fa90a473c346ac5df8b12125a6d2e877ee78`.

## 1. Original review history

The prior local Cubic runs are preserved unchanged under this directory; `original-evidence-manifest.md` lists their byte sizes and SHA-256 digests. Their pagination findings were evaluated against the reviewed candidate and intermediate cursor changes.

1. The candidate's `rm2:`/`sr2:` and cross-tree continuation generated P1 findings for skipped or unbounded glob scans and search pages that could not resume. The correction removes that continuation and its associated tests and documentation. Those specific defects no longer apply to the final code.
2. Earlier reviews also flagged missing tree-truncation visibility in glob reads and search. The latest local review again reports partial-tree scans without tree-level continuation or a `TREE_TRUNCATED` signal. Disposition: retained as a scope limitation. The approved handoff requires established cursor, count, ordering, and truncation behavior and explicitly excludes a pagination redesign. The current services continue to enforce admitted tree limits and stop at their bounded tree result.
3. The earlier `Glob expansion has no request-wide work bound` finding applied to a loop that consumed later tree pages; that loop is gone.
4. The intermediate red/green logs include tests for new tree-page truncation signals and cross-tree continuation. Those unapproved tests were removed; the existing numeric cursor regressions remain.

## 2. Correction-delta reviews

1. Local `cubic review` ran against the uncommitted correction delta. It reported two P1 findings: `repo_read_many` can omit glob matches beyond the bounded tree result, and `repo_search` can return results without a tree-truncation signal. Both are recorded as scope-limited under the approved pagination contract above. The local Cubic process reported it had no repository-side Cubic context; no hosted review was requested. Its exact output is in `correction-cubic-review.log`.
2. The independent read-only reviewer Eevee confirmed the Windows and macOS workflow syntax fix and found the PR description still claimed cross-tree cursors and tree limits in the public cache key. The PR body was replaced after publication and verified against the corrected text. The complete reviews are in `independent-review-Eevee.md` and `independent-review-Psyduck.md`.
3. `actionlint` and Ruby YAML parsing caught the accidental literal `+` before both new workflow commands. The two characters were removed; both validators then passed.

## 3. Publication and validation evidence

1. Correction commits: `09e34c768b8103bc30537230dd9647798dae48f1` (parent `56db622ed9d4ac2bbec9e133e81786b002926a2f`) and timeout-only follow-up `8a5996bd83ade9fbb421a74a0aaff6a4115defa2` (parent `09e34c768b8103bc30537230dd9647798dae48f1`); both published as fast-forwards to the existing draft PR.
2. PR #77 remains open and draft. Issue #9 remains open. No hosted Codex or Cubic review was requested.
3. The corrected PR description is preserved in `pr-description.md` and was verified on GitHub.
4. Actions run `46435314579` completed successfully on the final head. All six checks passed; Node 22 passed on a single rerun after three unrelated 5-second test timeouts.

## 4. Validation evidence

1. The final full-suite run is captured in `full-suite-final.log`.
2. The focused suites and scoped coverage are captured in `scoped-coverage-final.log` and `scoped-coverage-summary.md`.
3. Original task-bound bootstrap disposition: `never-enrolled`; see `../bootstrap-enrollment.local.md`.
4. Original local review logs and their digests are listed in `original-evidence-manifest.md`.
