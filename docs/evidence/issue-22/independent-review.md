# Issue #22 independent review record

- Candidate branch: `codex/issue-22-search-diff-limits`
- Approved baseline: `6931331ad178e436c347e059ca5e5ffa647619d1`
- Review date: 2026-11-30

## 1. Route inventory

A read-only Codex subagent traced the diff consumers and found all nine approved tool paths:

1. `repo_git_diff` → `GitService.diff`
2. `repo_git_review` → `GitReviewService.review`
3. `repo_ship_review` → `ShipReviewService.review` → Git, semantic and failure-diagnosis reviews
4. `repo_semantic_review` → `SemanticReviewService.review`
5. `repo_failure_diagnose` → `FailureDiagnoseService.diagnose`
6. `repo_codex_review` → `CodexResultService.review` → Git review
7. `repo_write_codex_review` → `CodexReviewAttestationService.write` → Codex review
8. `repo_write_integration_review` → `IntegrationReviewService.write` → Codex and semantic reviews
9. `repo_review_patchset` → `PatchsetService.review` → Git review

The route audit found no missing propagation path. The requested agent label was Bulbasaur; the desktop assigned it the nickname Singer. A later read-only review of the implementation used the requested label Bulbasaur and the desktop nickname Laplace.

## 2. Findings fixed

The delegated implementation review found that truncated staged changes could retain recovery guidance pointing to a suppressed commit payload. The response now marks the suggested commit message unavailable until the complete diff is reviewed, and omits the commit instruction when commit guidance is suppressed. Recovery and unstage guidance remains available. Compact and full responses are covered across staged-only, unstaged-only and mixed changes.

The first local Cubic review also found that ship readiness relied on human-readable warning text to detect byte truncation. `GitReviewService` now emits the stable `GIT_DIFF_BYTE_LIMIT_REACHED` warning code, which `ShipReviewService` uses for the existing `GIT_CANONICAL_SHIP_PAYLOAD_UNAVAILABLE` reason. The Git truncation message remains available to callers.

## 3. Disputed findings

Local Cubic passes reported two P2 concerns. One was that `GitReviewService` runs staged and unstaged diffs separately, and each Git command receives the full admitted byte limit. The total bytes read across both commands can therefore be twice that limit.

This is disputed under the approved plan. The plan bounds each diff-producing service invocation, preserves separate Git status, path-enumeration and stderr limits, and does not define a shared byte pool across the staged and unstaged commands. `GitService.diff` enforces the admitted limit for each command, while caller `max_bytes` can only narrow that limit. `GitReviewService` returns bounded summaries rather than raw patches. A shared pool would change truncation behavior for mixed staged and unstaged work, so no aggregate cap was added. The per-command bound is stated in the `GitService.diff` documentation.

Cubic also reported that `max_files` summary truncation can still leave stage and commit guidance available. This is also disputed: the approved plan explicitly preserves existing file-count-only truncation behavior and distinguishes it from byte truncation. The regression verifies that a `max_files`-only limit keeps stage readiness, the commit payload and the path-based commit message available. Applying the byte-truncation gate to this case would contradict that decision.

The Cubic integration could not access repository context, but its local review of the uncommitted candidate completed. No manual GitHub, Codex or Cubic review was requested.

A later pass found a P1 in `FailureDiagnoseService.currentChanges`: its error fallback reported the Git evidence as complete. The fallback now sets `truncated` and returns `FAILURE_GIT_DIFF_UNAVAILABLE`; the new regression confirms that parsed diagnostics and candidates remain available when Git metadata cannot be read.

Later Cubic passes found two more issues, both fixed:

1. A P2 in the recovery-guidance filter: it used an array slice to remove the commit instruction. The guidance now has explicit recovery-only and commit sections, so suppressing commit guidance no longer depends on array position.
2. A P1 where a negative internal search budget could reach JavaScript's negative slice behavior. Public config and request schemas require positive integers, but the service now clamps an invalid negative budget to zero. A regression covers that boundary.

The post-fix full-candidate Cubic review reported no issues.

## 4. Acceptance-criteria evidence

1. `repo_search` uses the admitted page and tree limits: `tests/mcp-configuration-activation.test.ts`, `tests/search-service.test.ts`, and `tests/repo-tree-service.test.ts`.
2. `repo_task_inventory` uses the shared result limit while dedicated scan limits remain intact: `tests/mcp-configuration-activation.test.ts` and `tests/task-inventory-service.test.ts`.
3. `repo_git_diff` and nested reviews use the admitted byte budget: `tests/git-service.test.ts`, `tests/git-review-service.test.ts`, `tests/semantic-review-service.test.ts`, `tests/failure-diagnose-service.test.ts`, `tests/ship-review-service.test.ts`, `tests/delegation-v3-review-attestation.test.ts`, `tests/integration-review-service.test.ts`, and `tests/patchset-service.test.ts`.
4. Caller caps narrow the admitted budget and cannot bypass it: `tests/git-service.test.ts` and the retained-session activation regression in `tests/mcp-configuration-activation.test.ts`.
5. Request and response contracts, pagination, scoped reviews, security filtering and independent Git safeguards remain covered by `tests/search-service.test.ts`, `tests/git-review-service.test.ts`, `tests/tool-contracts.test.ts`, and `npm run check:public`.
6. Observable behavior changes across configuration activation and attestation recomputation are covered by `tests/mcp-configuration-activation.test.ts` and `tests/delegation-v3-review-attestation.test.ts`; the test holds old search and diff calls while a retained MCP session admits calls under new limits.

## 5. Naming inspection

The changed identifiers describe repository behavior, including `maxSearchResults`, `maxDiffBytes`, `byteTruncated` and `GIT_DIFF_BYTE_LIMIT_REACHED`. Source and test names contain no issue number, chat wording or conversation-specific labels.
