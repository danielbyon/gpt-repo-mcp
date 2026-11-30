# Local validation

Date: 2026-11-30

Test and documentation changes are based on published candidate `8a5996bd83ade9fbb421a74a0aaff6a4115defa2`.

## Behavioral qualification

The semantic review and failure diagnosis suites now exercise non-default tree-entry and depth limits through their existing fixtures. The Symbol Context suite also ran to cover the shared Symbol Index behavior.

| Command | Result |
| --- | --- |
| `npm test -- tests/semantic-review-service.test.ts tests/failure-diagnose-service.test.ts tests/symbol-context-service.test.ts --reporter=dot` | 3 files passed; 20 tests passed. |
| The 14 affected repository read and derived-service suites listed in `.github/workflows/ci.yml`, run with V8 coverage | 14 files passed; 104 tests passed. |
| `npm test -- --reporter=dot` | 121 files passed, 2 skipped; 1,687 tests passed, 69 skipped. |

## Scoped V8 coverage

Coverage was collected for `bounded-read.ts`, `file-reader.ts`, `read-many-service.ts`, and `search-service.ts` while running the 14 affected suites.

| Metric | Covered |
| --- | ---: |
| Statements | 153/158 (96.83%) |
| Branches | 101/112 (90.17%) |
| Functions | 22/22 (100%) |
| Lines | 151/156 (96.79%) |

## Repository checks

`npm run typecheck`, `npm run lint`, `npm run check:public`, `npm run test:issue-readiness`, `npm run build`, `actionlint .github/workflows/ci.yml`, and `git diff --check` all passed.

The native build scripts emitted a linker warning that `/usr/local/lib` is absent on this machine. The build and test commands exited successfully.

Windows and macOS CI results are recorded on PR #77 after publication of the final candidate.
