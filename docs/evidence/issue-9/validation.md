# Validation

Date: 2026-11-30

The refreshed local runs used the source and test tree at `b25a9658c7d098287066c9e7becc42e3d6416ec0`. The independent review confirmed that candidate's two test-file changes. Later evidence-only commits leave the source and test tree unchanged; their final binding is recorded in the cumulative review.

## Behavioral qualification

The new semantic-review and failure-diagnose cases reuse their existing fixtures. The focused command was:

```sh
npm test -- tests/semantic-review-service.test.ts tests/failure-diagnose-service.test.ts tests/symbol-context-service.test.ts --reporter=verbose
```

It passed 20 tests across 3 files. It exercises a non-default tree-entry cap and a non-default depth cap, checking both truncation reporting and the effect on derived symbol/test evidence.

The broader affected-service run used the same 14 suites configured in the Windows and macOS jobs: bounded-read, file-reader, repository-tree, read-many, search, context-map, change-plan, decision-log, project-brief, symbol-context, task-inventory, failure-diagnose, semantic-review, and integration-review. All 104 tests passed.

The complete repository run passed 1,687 tests in 121 files; 69 tests in 2 files were skipped.

## Scoped V8 coverage

Coverage was collected for `bounded-read.ts`, `file-reader.ts`, `read-many-service.ts`, and `search-service.ts` while running the 14 affected suites.

| Metric | Covered |
|---|---:|
| Statements | 153/158 (96.83%) |
| Branches | 101/112 (90.17%) |
| Functions | 22/22 (100%) |
| Lines | 151/156 (96.79%) |

| Service | Statements | Branches | Functions | Lines |
|---|---:|---:|---:|---:|
| `bounded-read.ts` | 27/27 (100%) | 8/8 (100%) | 1/1 (100%) | 27/27 (100%) |
| `file-reader.ts` | 34/37 (91.89%) | 28/31 (90.32%) | 2/2 (100%) | 34/37 (91.89%) |
| `read-many-service.ts` | 39/40 (97.5%) | 31/36 (86.11%) | 9/9 (100%) | 39/40 (97.5%) |
| `search-service.ts` | 53/54 (98.14%) | 34/37 (91.89%) | 10/10 (100%) | 51/52 (98.07%) |

## Repository checks

`npm run typecheck`, `npm run lint`, `npm run check:public`, `npm run test:issue-readiness`, `npm run build`, `actionlint .github/workflows/ci.yml`, and `git diff --cached --check` passed. The issue-readiness script reported 15/15 checks passing. The build exited successfully and emitted the existing warning that an optional linker search directory is absent on this machine; the path is redacted in the published transcript.

The focused, affected-suite, full-suite, and repository-check transcripts are in [validation](validation/). Published transcripts redact local filesystem paths; their SHA-256 digests and redaction details are in [the validation manifest](validation/manifest.md) and [the evidence redaction map](redaction-map.md).

Windows and macOS CI for the final published PR candidate is recorded in the PR description after publication.
