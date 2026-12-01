# Issue #27 hot-reload qualification

> Copy of the original qualification report for `efb31f4`. The home-directory prefix is redacted. Log and script names identify local evidence. The focused correction is recorded below.

## 1. Evidence identity

- Source baseline: 184afe7dfe4013236f214f3e855cf2f287943612.
- Implementation root: `$HOME/.codex/worktrees/issue-27-hot-reload-qualification/gpt-repo-mcp`.
- Branch: codex/issue-27-hot-reload-qualification.
- Candidate commit: efb31f4d4c0b621d9eafec8f2ba4734d3ff50728.
- Candidate tree: 239007b2ec68c14e3508de1c56f82e8e7e3fd695.
- Cumulative PR patch SHA-256: 234b8c31248cabe967e6298488edbeaeb3eaff53ba13fb7252a6cda41a97aea9.
- Pinned process: 2026.11.27 at a536fa90a473c346ac5df8b12125a6d2e877ee78.
- Local host: macOS 27.2.1 (26B8132), arm64. Node 20.20.2 and Node 22.23.5.
- PASS means observed in the named tests on the recorded platform. A missing check is NOT_RUN. A demonstrable violation is FAIL. The owner smoke and six hosted cells are additional gates to the local observations in the matrix.

The 24 entries below are isolated local verdicts. Platform-specific Linux and Windows checks and macOS Intel remain governed by the hosted matrix. The deployed smoke remains NOT_RUN.

## 2. Observable scenarios

| ID | Verdict | Reproduction and observation |
| --- | --- | --- |
| 01 | PASS | Built activation suite, manual reload and automatic add. Compare accepted hashes, generation, exact roots and content on the original MCP session. The worktree case also opens a fresh client. |
| 02 | PASS | MCP activation suite, retained admission and delegation tests. Fresh reads return UNKNOWN_REPO after removal. An admitted write finishes after downgrade, a fresh write and later Delegation v3 write return WRITE_DISABLED. |
| 03 | PASS | Background work suite. A held MCP index start and queued/running jobs finish on captured roots. A fresh start for the revoked ID returns UNKNOWN_REPO. The replacement ID uses the new root, and both admitted jobs reach ready. |
| 04 | PASS | Built activation suite, removal through an empty registry and re-add. Both saved and active registries become empty and the original session reads the re-added root. |
| 05 | PASS | CLI/config parity and built saved-file failure tests. Malformed, unknown, duplicate, invalid, missing and permission-denied sources reject with retained accepted SHA and generation. |
| 06 | PASS | Validation parity and CLI suites. Both check forms and activation preserve defaults, omitted policy, non-Git opt-out, legacy ship normalization and explicit validation opt-out. |
| 07 | PASS | Parity and startup selection suites. Check, startup preparation and reload agree. Built startup rejects blocking and missing sources, and intentional no-source startup uses an empty registry. |
| 08 | PASS | Revision store and MCP activation restart cases. Code intelligence addition, removal, change and reversion preserve startup state and report exact pending fields. |
| 09 | PASS | Built saved-file failure and retained real-IPC restart cases. Status reports accepted SHA, saved diagnostics, effective generation, initialized fields and pending fields independently. |
| 10 | PASS | Built CLI, parity and controller. Success identifies accepted bytes and a usable published revision. Acknowledged rejection leaves the earlier revision and accepted SHA usable. |
| 11 | PASS | MCP activation real-IPC loss case. Drop reply after publication, observe nonzero indeterminate exit, use retained MCP session, reconcile with targeted status. |
| 12 | PASS | POSIX, CLI and configuration-admin client suites. Missing endpoint is pre-dispatch. Lost reply after dispatch is indeterminate. |
| 13 | PASS | Built two-instance case and CLI publisher-counting cases. Each ambiguous add/remove saves once, changes neither runtime and prints a targeted reload. |
| 14 | PASS | Built targeting, admin client/protocol and native identity tests. Check all four commands, verified no/one/two matches, separate source, and stale or replaced identity handling. Windows native identity evidence is a hosted requirement. |
| 15 | PASS | Built IPC failure and no-listener integration. MCP is available on the loaded generation after a saved edit. CLI reports the activation outcome. |
| 16 | PASS | Built three-CWD case. Decoy files prove the registry root is server-CWD-relative and a CLI add argument is CLI-CWD-relative. |
| 17 | PASS | Source-identity, CLI, startup-selection and admin client suites. Check CLI and server precedence, exact normalized path matching, and default versus intentionally source-free mode. |
| 18 | PASS | MCP FIFO and revision-store barriers. New calls proceed against last published state while validation is held. Candidate reads and accepted SHA/generation follow transaction order. |
| 19 | PASS | Linked worktree built-CLI/real-IPC fixture. Replace the saved candidate before server read. Acknowledgement and MCP observe the replacement. |
| 20 | PASS | MCP activation, Git review and project brief suites. Tree/depth, search, diff, review and direct/nested brief operations observe configured limits and truncation. |
| 21 | PASS | MCP inventory and batch cases. Verify inventory scan files/pages/file bytes, direct fetch bytes, and batch count/per-file/total bytes with actual responses. |
| 22 | PASS | MCP activation admission barriers. Older calls keep their limits after activation and fresh calls use the new limits. Check narrower request bounds and operation-specific fixed ceilings. |
| 23 | PASS | Built worktree lifecycle, routing, stateful Delegation v3 rebind, and local linked checkout rehearsal. Compare exact worktree identity, old artifact bytes and approval handling, primary snapshots, and guarded cleanup. A validation child admitted on the linked root drains after the CLI removes its registration, while new calls fail. |
| 24 | PASS | Public catalog, HTTP boundary and package hygiene. Inspect the final distribution and code diff for administrative surfaces or new config, migration, watcher or locking behavior. |

## 3. Local verification and supplements

Reproduce the ordinary local gates from the verified worktree with Node 22:

```sh
npm ci
npm run build
npm run typecheck
npm run lint
npm run verify:dist
npm run verify:package-archive
npm run test:configuration-publisher
npm run test:configuration-admin:coverage
npm run check:public
npm run test:issue-readiness
actionlint -color=false .github/workflows/ci.yml
```

Use a scrubbed process environment when running the standard suite on a workstation. Configuration activation suites use fixture-owned administrative discovery.

```sh
env -i PATH="$PATH" HOME="$HOME" TMPDIR=/tmp LANG=en_US.UTF-8 GPT_REPO_TEST_BUILT_SERVER=1 npm test -- --maxWorkers=2
```

Run the scoped Vitest paths on Node 20 and 22 for the direct activation checks. The main harnesses are tests/built-configuration-activation.test.ts, tests/config-validation-parity.test.ts, tests/mcp-configuration-activation.test.ts, tests/configuration-background-work.test.ts, tests/connect-gpt-cli.test.ts, and tests/server-config-selection.test.ts. Built cases require the distribution from this worktree.

1. **Publication:** Native publisher suite and built CLI under umask 0022 compare owner, group, mode, private staging and preserved registry settings on macOS. The Linux inherited ACL and Windows NTFS descriptor behavior require hosted evidence.
2. **Local linked worktree:** Reproduce with `worktree-rehearsal.mjs <candidate-root> <primary-root>` using Node 22 under umask 0022. The script records the fixture PID, fingerprints and retained session check, verifies tracked file and index hashes and HEAD of the primary, and waits for fixture quiescence before exact Git removal. The first attempt used a long macOS temp path and failed before registration with ENDPOINT_PATH_TOO_LONG. That failed-start fixture was verified unenrolled and removed before the successful short-path run. rehearsal-final-candidate.log binds the exact commit and tree to the completed run.
3. **Native distinct identity:** The local workstation lacks passwordless distinct-UID execution. Hosted Linux/macOS UID and Windows SID checks are required.
4. **Deployed smoke:** NOT_RUN. See deployed-session-smoke.md. The owner controls deployment and the live registry.

## 4. Validation evidence

- Standard suite on Node 22: 1,726 passed and 69 skipped on the two-worker run. The initial four-worker run had a secure-connector process-scan timeout. That case passed in isolation and the standard rerun. A fresh standard run after the review fixes also recorded 1,726 passed and 69 skipped. The final Windows startup-cleanup correction received a separate seven-case built startup run, and the linked-worktree drain and rejected indexing cases were rerun on both Node versions.
- Built activation, parity and captured index on Node 20: 32 passed. The initial parallel run of the publisher case overlapped a native-helper rebuild. The case passed after the helper was present. The final worktree-drain case passed on Node 20 and 22.
- Build, distribution health, package archive, typecheck, lint, public hygiene, workflow syntax with optional external linters disabled, and 15 readiness guardrail tests passed. The publisher suite recorded 13 macOS passes and 18 platform skips.
- Configuration admin V8 coverage: 96.29% statements, 94.31% branches, 100% functions and 96.11% lines across the reported admin instrumented files. The package script's existing per-file thresholds passed. Its one skipped test was Windows-specific. This metric covers the configuration admin suite.

## 5. Review and draft

- Draft PR #80: https://github.com/danielbyon/gpt-repo-mcp/pull/80
- Initial hosted run: https://github.com/danielbyon/gpt-repo-mcp/actions/runs/46674806138. Four Linux/macOS cells passed. Both Windows cells failed in the test fixture before distinct-SID qualification.
- Corrected candidate hosted CI: https://github.com/danielbyon/gpt-repo-mcp/actions/runs/46678677418. The test-merge SHA is 60946cff9d7966e168d29e7d6bfdd4df2a61c8c9.
- Local independent review: independent-review.md. Cubic returned zero findings but lacked repository context. The separate reviewer cleared the full diff plus correction deltas.
- Issue #27 remains open. Direct ChatGPT inspection and the owner-assisted deployed-session smoke remain required.

## 6. Final candidate and hosted results

- Node 22 full local suite on efb31f4: 1,726 passed, 69 skipped. Node 20 ran the 16 directly affected built activation and startup cases successfully. The exact-candidate local linked-worktree rehearsal passed and verified cleanup.
- CI run 46678677418 passed all six cells on the test merge 60946cff9d7966e168d29e7d6bfdd4df2a61c8c9. Job checkout logs confirm this revision. It is a merge of the recorded baseline and PR head and has the same tree as the candidate. All cells ran built activation, native publication, and admin coverage. Both Linux and both macOS cells ran the required distinct-UID case. Both Windows cells ran all eight native identity tests with required fixtures, including the replacement-pipe test. See hosted-job-summary.jsonl and the six job logs.
- Automatic GitHub review: no comments or reviews visible at final CI inspection. Local Cubic and the independent full diff plus correction reviews are recorded in independent-review.md.
- Required deployed-session smoke: NOT_RUN. No deployment or live-registry action was taken. Issue #27 remains open.

## 7. Focused correction to scenario 15

The original result above records the evidence available for `efb31f4`.
The correction exercises both discovery outcomes through the built server and
built CLI with a session established before either edit.

| Discovery | Saved add and remove | Standalone reload and status |
| --- | --- | --- |
| Safe, empty store | Both exit zero, report the saved path and unconfirmed activation, and print a reload command for the saved file. | Both exit nonzero and report that no reachable server uses the selected source. |
| Obstructed store | Both save the edit and exit nonzero. POSIX reports the filesystem obstruction. Windows reports that the native helper failed before dispatch. | Both exit nonzero with the discovery failure and print no status snapshot or successful reload. |

Both cases assert each saved registry and validate it offline. Reload and status
leave the saved bytes unchanged. After each attempt, the original session still
lists and reads the removed root, and the added root remains unavailable. The
existing CLI component tests check the recovery command's shell argument
boundaries and the saved-edit handling for a pre-dispatch error.

Reproduce after building the distribution:

```sh
node node_modules/vitest/vitest.mjs run tests/built-configuration-activation.test.ts \
  -t 'discovery and no administrative IPC' --reporter=verbose
```

Both cases passed on local macOS arm64. The [draft PR](https://github.com/danielbyon/gpt-repo-mcp/pull/80)
records the corrected commit and hosted results. The
[deployed-session smoke](deployed-session-smoke.md) remains `NOT_RUN`.
