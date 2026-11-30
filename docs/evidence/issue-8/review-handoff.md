# Issue #8 correction review handoff

## Approved scope and worktree

Repository `danielbyon/gpt-repo-mcp`, Issue #8, and draft PR #76 remain the task
scope. The approved policy pin is `2026.11.27`, tied to policy revision
`a536fa90a473c346ac5df8b12125a6d2e877ee78`. The owner-approved implementation
plan is Codex task attachment `26a2a755-2faa-49b6-95d7-4dfa2de91710`,
SHA-256 `79230ca94f2186e192b6b4c337a1d62500aa13fdab11da22ab373230fc594c7a`.
It names baseline `cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9` and branch
`codex/issue-8-automatic-config-activation`.

The existing Codex bootstrap artifact is project `gpt-repo-mcp`, run
`issue-8-automatic-config-activation-20261128`, file `evidence.md`, SHA-256
`204fd4c7d56c18ab94a69da51f8e3a3832304aa810076538c24ae88be72c1bac`. It records
that the primary checkout was clean at the approved baseline, the requested
worktree and branch were absent before creation, and CodeGraph, Tokensave, and
Serena were initialized in the worktree. This continuation reused the existing
worktree. At its start, the branch was at
`b9ed989eff081d2c3d7dc34eb5adce12dd61628d` with no tracked or untracked changes.

## Task-root enrollment

**Disposition: `never-enrolled` in the owner's live MCP registry.** The approved
plan directs manual Codex execution without enrolling the task worktree in that
registry and asks that this disposition be recorded. The existing bootstrap
record also records `never-enrolled`. This continuation did not query or change
the live registry and did not perform a live server lifecycle or configuration
operation. This is the exact enrollment disposition; the local absolute
worktree path is omitted from this repository record.

## Worktree contents and naming

The correction delta from starting candidate
`b9ed989eff081d2c3d7dc34eb5adce12dd61628d` covers these thirteen paths:

1. `.github/workflows/ci.yml`
2. `docs/CONFIGURATION_PUBLICATION.md`
3. `docs/SETUP.md`
4. `docs/evidence/issue-8/review-handoff.md`
5. `docs/evidence/issue-8/windows-inheritance-diagnosis.md`
6. `docs/evidence/issue-8/windows-production-unmarked-inherited-run-46261699722.jsonl`
7. `docs/evidence/issue-8/windows-production-unmarked-inherited-run-46265909496.jsonl`
8. `docs/evidence/issue-8/windows-production-unmarked-inherited-run-46268263380.jsonl`
9. `native/windows/config-publisher.cpp`
10. `src/cli/connect-gpt.ts`
11. `tests/configuration-publisher.test.ts`
12. `tests/connect-gpt-cli.test.ts`
13. `tests/fixtures/windows-security-inspector.ps1`

The cumulative range from approved baseline `cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9`
contains 34 paths. Historical and production Windows captures are preserved as
separate evidence. Test fixtures and temporary resources use generic names such
as `dacl-category-final-mismatch.json` and `gpt-repo-argv-stub-*`. No
task-numbered implementation fixture names, including `Issue 8 Test`, remain in
`tests` or `native`.

At worktree inspection, ignored content included `.codegraph/`, `.serena/`,
`.tokensave/`, `coverage/`, `dist/`, `node_modules/`, and `tests/.native/`.
These generated or initialized directories were preserved. The raw capture
from run `46268263380` and the Windows CLI workflow step are included in the
correction delta.

## Recovery commands and task-worktree setup

Commit `475d48e` adds one recovery-command renderer shared by add and remove.
It quotes paths for POSIX-compatible shells on macOS/Linux and PowerShell 5.1
or 7 on Windows; copied commands are not supported in fish or Command Prompt.
Ambiguity retains the selected-PID placeholder, no-endpoint recovery reloads
the saved file, rejected activation identifies the selected server PID, and an
indeterminate acknowledgement prints status first. Commands appear on their
own lines without trailing punctuation.

The CLI tests run those recovery forms through argument-capture stubs and
compare the captured config-path argument exactly. Fixtures include spaces,
dollar signs, backticks, apostrophes, and platform-specific quoting characters.
Windows CI runs the PowerShell form. The current focused CLI run passed all 34
tests on Darwin. The Windows workflow now schedules this test file directly on
both Node versions so the PowerShell form runs on Windows.

`docs/SETUP.md` documents creating a task worktree explicitly, assigning a
distinct `repo_id`, resolving its physical canonical root, checking the
absolute registry source for the intended server, using the least authorized
permission, and validating the file offline before add. It requires a matching
server acknowledgement and `repo_list_roots` on the intended connection before
calling the registration active. It also distinguishes targeted reload of a
saved edit from status-first recovery after an uncertain acknowledgement, and
leaves live server lifecycle control with the owner. The examples call for a
disposable registry and isolated server.

## Windows diagnosis

The preserved temporary diagnostic capture disproved the previous ACE-loss
claim within its Windows Server 2025 Datacenter x64 local NTFS fixtures. Its
parent-change records add inherited Guests and remove pre-existing inherited
Anonymous. PowerShell's protected full-SDDL view used a different ACE order
from native descriptor queries. Production-publisher runs `46265909496` and
`46268263380` both found that an unmarked inherited DACL loses its three
`INHERITED_ACE` markers while the helper reports `published`. The second run
added another fresh-handle read after cleanup; it did not catch the change.
Those captures block Windows qualification for this case. The approved
replacement mechanism and narrow `SE_DACL_AUTO_INHERITED` allowance remain
unchanged.

## Review record

The prior task session recorded these Cubic invocations against the worktree
through candidate `b9ed989eff081d2c3d7dc34eb5adce12dd61628d`:

| Invocation | Coverage and result |
| --- | --- |
| `cubic review --base main --json` | Cumulative review. It reported P1 “Replacement can overwrite a path changed after validation” and P2 “Missing final path component is not distinguished from other lookup errors.” The invocation record did not resolve symbolic `main` to a SHA. |
| `cubic review --base main --output-format text` | Cumulative follow-up. No issues found. The invocation record did not resolve symbolic `main` to a SHA. |
| `cubic review --base 004f1dfeb538d8af2337cdd56c97448eb99b0d06 --output-format text` | Correction-delta review through the prior candidate. No issues found. |

The P1 finding concerns concurrent replacement of a destination path. The
approved trusted-local design keeps last-writer-wins behavior and does not add
locks or compare-and-swap. The P2 finding was not repeated in either clean text
follow-up; it is retained here as an earlier review observation.

The final correction-pass Cubic runs were:

| Invocation | Coverage and result |
| --- | --- |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format text` | Cumulative review of all eight worktree paths against the pinned approved baseline. The first attempt exited nonzero with output unavailable to this log; an exact rerun completed with exit 0 and “Review complete - no issues found.” |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --output-format text` | Correction-delta review of all eight worktree paths against the starting candidate. Exit 0; “Review complete - no issues found.” |

Both runs reported that the optional repository context was unavailable to the
authenticated Cubic account. They continued by reading the local worktree diff
and source.

After refreshing the validation record below, both ranges were reviewed again:

| Invocation | Coverage and result |
| --- | --- |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format text` | Cumulative approved-baseline range, all eight paths. Exit 1; one P1 maintainability finding proposed splitting the existing Windows publisher translation unit. |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --output-format text` | Correction delta, all eight paths. Exit 1; one P2 found workstation-specific absolute paths in this handoff. |

The first post-redaction cumulative review reported the translation-unit
suggestion as P1. A later cumulative review reclassified the same suggestion as
P2. Both reviews described a maintainability concern rather than a defect in
this delta. The suggestion would expand the approved architecture, so it remains
outside scope. The delta P2 was fixed by replacing workstation paths with the
approved-plan and bootstrap artifact IDs and SHA-256 values while preserving the
exact `never-enrolled` disposition and rationale.

Final Cubic reruns after the redaction covered the complete eight-path
worktree delta:

| Invocation | Coverage and result |
| --- | --- |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format text` | Cumulative approved-baseline range. Exit 0; “Review complete - no issues found.” The earlier translation-unit split suggestion was not repeated. |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --output-format text` | Correction delta. Exit 0; “Review complete - no issues found.” The workstation-path disclosure was corrected and not repeated. |

Both final runs again reported that optional repository context was unavailable
to the authenticated Cubic account, then completed their reviews from the local
diff and source. At that point no current Cubic findings remained.

A subsequent correction-delta review found P2 “Branch on mismatch type, not
diagnostic text” in `native/windows/config-publisher.cpp`. The staging and final
formatters compared a human-readable message to select DACL-control detail. The
code now returns a typed `SecurityMismatchCategory` with the diagnostic message;
both formatters branch on that category, preserving the original mismatch text.
The existing staging and final Windows regression cases cover the category
formatting. The final local POSIX run cannot execute those Windows-only cases;
the current Windows CI is still required to qualify the change.

The subsequent cumulative review found P2 “Ambiguous-instance recovery command
contains a literal PID placeholder.” The approved recovery format intentionally
prints `<PID>` so the user can select one of the structured matching PIDs. The
ambiguity message now explicitly tells the user to replace the placeholder with
one of those PIDs, and the CLI regression test asserts that instruction. The
focused CLI tests pass on the local host.

The final Cubic pair was run after both the typed mismatch-category correction
and the PID-placeholder instruction:

| Invocation | Coverage and result |
| --- | --- |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format text` | Cumulative approved-baseline range. Exit 0; “Review complete - no issues found.” |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --output-format text` | Correction delta. Exit 0; “Review complete - no issues found.” |

Both runs reported that optional repository context was unavailable to the
authenticated Cubic account, then completed against the local worktree diff and
source.

The first CI run on candidate `475d48e5ebd65cb6dcadb5dab765d40884295f13` was
[46252898720](https://github.com/danielbyon/gpt-repo-mcp/actions/runs/46252898720).
Three of six jobs failed. Both Windows jobs failed only in the new final DACL
control-diagnostic test: its fault fixture called `SetSecurityInfo` to protect
the staged DACL, which converted the three inherited ACE markers to explicit
markers. The production default, protected, and inherited DACL qualification
cases passed before that diagnostic test failed. The fixture now injects the
control-bit discrepancy into the final in-memory verification observation after
the real descriptor read, without changing the published descriptor; the test
asserts that the published ACEs and control flags remain exactly equal to the
original.

The Ubuntu Node 22 full-suite job also failed in the unrelated
`connect-secure.test.mjs` process-group test because its fake tunnel client's
help output was rejected as lacking instance-specific URL flags. No secure
connector source changed in this correction. The same focused test passed once
on Darwin 27.2.0 arm64 with Node `v26.13.1`; Linux Node 22 remains unqualified
until the next full CI run. The Node 20 and both macOS jobs passed.

The latest cumulative/delta pair was run after the typed-category and
PID-placeholder corrections:

| Invocation | Coverage and result |
| --- | --- |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format text` | Cumulative approved-baseline range. Exit 1; one P2 recommends splitting the existing Windows publisher translation unit. |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --output-format text` | Correction delta. Exit 0; “Review complete - no issues found.” |

The repeated translation-unit split suggestion was a cumulative maintainability
concern, not a defect introduced by this correction delta. The approved scope
retains the current publisher architecture and does not authorize redesign, so
the suggestion was deferred to separate owner adjudication. No source changes
were made for it.

A separate read-only implementation review against `b9ed989eff081d2c3d7dc34eb5adce12dd61628d`
first reported no actionable findings. Its refreshed pass found that final
target ACL mismatches reused a staging-specific label and that the worktree
example assumed an existing branch. The diagnostic is now phase-neutral, and
the example creates its branch with `git worktree add -b`. The final independent
read-only pass confirmed the recovery guidance and found no remaining actionable
implementation or documentation findings. It inspected the complete eight-path
worktree delta, including the CLI recovery shell-boundary tests and this handoff
from its first line, and confirmed task-independent fixture naming and redacted
artifact references. It did not modify files, run validation, or perform
GitHub or live MCP operations. Its request to record the final Cubic reruns is
addressed above.

## Diagnostic fixture correction

The Windows failures in CI run `46252898720` came from a test-only final-control
fault that called `SetSecurityInfo` on the staged file. Windows changed three
inherited ACE markers to explicit markers. That fault now toggles only the
in-memory control field after the final descriptor has been read.

A later Cubic delta review found that the staging-category fault also called
`SetSecurityInfo` on the staged file. All four staging and final DACL diagnostic
faults now change only the `Security` snapshot after a real native descriptor
read. The category faults clear the snapshot's DACL view and toggle the
protected bit, so the existing comparator reports the DACL category before the
simultaneous control difference. The final-category test checks that the
published ACEs and control flags still match the original descriptor. The
production publisher and its default, protected, and inherited DACL
qualification paths are unchanged.

## Earlier Cubic reviews through `475d48e5`

The latest cumulative and correction-delta reviews covered all eight worktree
paths, including this handoff. The cumulative range starts at approved baseline
`cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9`; the correction delta starts at
candidate `b9ed989eff081d2c3d7dc34eb5adce12dd61628d`.

| Invocation | Coverage and result |
| --- | --- |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9` | Cumulative approved-baseline review. Exit 0; no issues found. |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --json` | Correction-delta review. Exit 0; JSON `issues` list empty. |

The preceding pair reported two P2 suggestions. The cumulative review proposed
moving configuration-edit orchestration from `src/cli/connect-gpt.ts` into a
separate service. This architecture refactor is outside the approved scope and
was deferred to owner adjudication. The delta review said the category fault
clears the descriptor-owned DACL pointer at
`native/windows/config-publisher.cpp:866`. The fault changes only the
`Security::dacl` borrowed view after the descriptor read; the descriptor
remains alive for comparison and is released by the existing destructor. No ACL
bytes or published file security change. This test-only suggestion was also
deferred. The final pair found no issues in either range. Cubic lacked optional
repository context for the JSON review and inspected the local worktree diff.

## Independent read-only review

A separate reviewer inspected the full eight-path delta at HEAD
`475d48e5ebd65cb6dcadb5dab765d40884295f13`, including this handoff from its
first line. It found no actionable source, test, or documentation issues and
confirmed the snapshot-only diagnostic faults, unchanged published descriptor,
recovery guidance, owner lifecycle boundary, task-independent fixture names,
artifact references, and `never-enrolled` rationale.

A follow-up caught inconsistent severity labels for the historical
translation-unit suggestion. The handoff now records that the first
post-redaction cumulative review called it P1 and a later review called it P2.
The final read-only recheck confirmed this clarification and found no other
substantive handoff inaccuracies. The reviewer made no changes and ran no
validation or GitHub/live MCP operations.

## Prior local validation on `475d48e5`

These checks ran on Darwin 27.2.0 arm64 with Node `v26.13.1`, after the current
publisher and test changes:

1. `npm run build` passed.
2. `node node_modules/vitest/vitest.mjs run tests/connect-gpt-cli.test.ts --reporter=verbose` passed: 34 tests.
3. `npm run test:configuration-publisher` passed: 13 tests passed and 17 platform-gated tests skipped. The macOS extended-ACL publisher qualification ran; Linux named-ACL and Windows DACL cases were skipped on this host.
4. `npm run typecheck` passed.
5. `npm run lint` passed.
6. `npm run check:public` passed.
7. `npm run verify:package-archive` passed. The packaged Darwin publisher binary SHA-256 was `c9e2852e00743f81b9bea6d37272b84d6373ee91b7c209773c750b395c3007d4`.
8. `git diff --check` passed before this handoff rewrite; it will be rerun before commit.
9. The earlier focused run `npx vitest run tests/connect-secure.test.mjs -t "verifies supervisor process-group identity before cleanup" --reporter=dot` passed locally: 1 test passed and 81 tests were skipped by the name or platform filter.

The prior six-job CI run [46241585388](https://github.com/danielbyon/gpt-repo-mcp/actions/runs/46241585388)
passed on `b9ed989eff081d2c3d7dc34eb5adce12dd61628d`. It predates this
correction. Run [46252898720](https://github.com/danielbyon/gpt-repo-mcp/actions/runs/46252898720)
on `475d48e5ebd65cb6dcadb5dab765d40884295f13` had three failures: both Windows
jobs hit the descriptor-mutating diagnostic fixture described above, and the
Ubuntu Node 22 job failed the secure supervisor process-group test. Its focused
Darwin run passed once, but that does not qualify the Linux result. At that
point, a six-job CI run on the newer correction candidate was still required.
The later candidate run and its Windows finding are recorded below.

## Latest production qualification evidence

The production source and test candidate at `6eb4961e0474cb9d6b529b14daa3f5b642f340ad`
was tested by [CI run 46265909496](https://github.com/danielbyon/gpt-repo-mcp/actions/runs/46265909496).
All six jobs completed. Ubuntu Node 20 and 22, and macOS 15 Intel Node 20 and
22 passed. Both Windows jobs failed the same unmarked inherited-DACL
qualification test; each reported 26 passing, one failing, and five skipped
publisher tests.

The failed production test ran on Windows Server 2025 Datacenter x64, local
NTFS, with Node 20.20.2 and 22.23.5. In both runs, named-path and handle
queries agreed before and after publication. The original descriptor had
control flags `0x8004` and three ordered allow ACEs with `INHERITED_ACE`
(`0x10`). After helper exit, the replacement descriptor had control flags
`0x8404`; the same ACEs had flags `0x00`. PowerShell SDDL showed the same
change. The helper nevertheless returned `published`. The complete snapshots,
including ACE bytes, SIDs, file identities, and SDDL, are in
`windows-production-unmarked-inherited-run-46265909496.jsonl`.

The follow-up production candidate `3741825388c22a7c1281b66b6e70afe1d3f07924`
was tested by [CI run 46268263380](https://github.com/danielbyon/gpt-repo-mcp/actions/runs/46268263380).
All six jobs completed. Ubuntu Node 20 and 22, and macOS 15 Intel Node 20 and
22 passed. Both Windows jobs failed the same unmarked inherited-DACL test on
Windows Server 2025 Datacenter x64, local NTFS, with Node 20.20.2 and 22.23.5.
Each Windows job reported 26 passing, one failing, and five skipped publisher
tests.

Before publication, named-path and handle queries agreed on control flags
`0x8004` and three ordered allow ACEs marked `INHERITED_ACE` (`0x10`). After
helper exit, both queries observed control flags `0x8404` and the same ACE
types, order, masks, and SIDs with flags `0x00`. PowerShell SDDL changed from
three `ID` markers to `D:AI` without `ID` markers. The helper returned
`published`; the test expected preservation failure to remain indeterminate.
The second fresh-handle read did not detect the change. The full records are in
`windows-production-unmarked-inherited-run-46268263380.jsonl`.

Commit `2e5c44d139031ec66e3f2d04a26d3da097eb0314` closes the destination-parent
handle before the helper's final fresh-handle read. It did not change the
result. Commit `6eb4961e0474cb9d6b529b14daa3f5b642f340ad` moves the existing
post-publication test observations before the outcome assertion, so CI retains
the after-helper evidence when that assertion fails. Neither change repairs or
rolls back the published descriptor. The production test still proves that the
helper can report `published` before the independent after-exit query observes
changed inheritance flags. The exact point of the change remains unisolated.

The production candidate tested in run `46268263380` adds a second descriptor
read after closing the first post-cleanup verification handle. The second
descriptor is compared only after its own handle closes. It uses the same
production publisher and replacement operation, but the publisher still
returned `published` while independent after-exit observations found the three
inheritance markers cleared. This read does not establish preservation.

CI run `46271076952` predates the dedicated Windows CLI recovery-quoting step;
it did not exercise the PowerShell argument-capture branch. The first attempt,
run `46272188452` on candidate `bc4e521e0a0158a8a3becc3fb4da4ad7d4d35a2d`, ran
the whole CLI test file on Windows. The shell-capture cases passed, but the
separate end-to-end `supports add/list/remove/check flow` test failed at its
remove exit-code assertion. That assertion did not print the CLI's captured
stderr, so this run did not isolate the failure cause; it is consistent with
the known inherited-DACL publisher blocker. The workflow correction in
`b1ab8b4` narrows this step to four recovery scenarios; it does not change the
test or skip the separate publisher qualification suite.

Run [46273573019](https://github.com/danielbyon/gpt-repo-mcp/actions/runs/46273573019)
on candidate `b1ab8b4481245a88420629bf4d6c7ceab3e73c7b` completed with four of
six jobs passing. The selected PowerShell recovery-command tests passed on
Windows Server 2025 Datacenter x64 with Node 20.20.2 and 22.23.5. Windows package
archive verification also passed on both versions. Both Windows jobs then
failed the separate production-publisher regression for an unmarked inherited
DACL; the test expected `indeterminate`, but the helper reported `published`.
The Ubuntu Node 20/22 and macOS 15 Intel Node 20/22 jobs passed. This confirms
the Windows recovery-command format and leaves Windows publisher qualification
blocked for the recorded DACL mismatch.

This result blocks Windows qualification for the unmarked inherited-DACL case.
The narrow `SE_DACL_AUTO_INHERITED` allowance applies only to the approved
control-flag difference; it does not allow ACE inheritance flags to change.
No replacement API, postpublication ACL repair, rollback, or broader platform
architecture was introduced. Windows support must remain unqualified until the
approved preservation contract is met or the owner adjudicates a scoped
alternative.

The earlier local checks on Darwin arm64 passed after the publisher and
regression-test changes: `npm run build`, the focused CLI suite (34 tests),
`npm run test:configuration-publisher`, `npm run typecheck`, `npm run lint`,
`npm run check:public`, `npm run verify:package-archive`, and
`git diff --check`. The Windows-only publisher regression is skipped on this
host; its CI failures are recorded above. The package verifier reported the
Darwin publisher binary SHA-256
`c9e2852e00743f81b9bea6d37272b84d6373ee91b7c209773c750b395c3007d4`. A fresh
validation pass after the evidence and documentation updates is recorded below.

## Final Cubic findings

The previously completed invocations reviewed the 12-path correction delta from
`b9ed989eff081d2c3d7dc34eb5adce12dd61628d` and the 34-path cumulative range
from approved baseline `cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9`. Both ranges
include the implementation, tests, current qualification evidence, and
task-independent fixture inventory.

| Invocation | Coverage and result |
| --- | --- |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --json` | Correction delta, 12 paths. Exit 1; one P1 at `native/windows/config-publisher.cpp:1059`: “Publisher can report success after inherited ACE markers change.” Accepted; production CI runs `46265909496` and `46268263380` reproduce it. |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --json` | Cumulative approved-baseline range, 34 paths. Exit 1; one P1 at `native/windows/config-publisher.cpp:1066`: “Publisher can report success after inherited ACE flags change.” Accepted; the production captures show the reported outcome and descriptor mismatch. |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --json` | Follow-up delta review, same 12 paths. Exit 1; one P1 at line 989: “Final verification compares against freed security data.” Rejected as a false positive after checking `Security` ownership and the `GetSecurityInfo` contract. |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --json` | Final delta review, same 12 paths. Exit 1; one P1 at `native/windows/config-publisher.cpp:1015`: “Published file can still lose inherited ACE markers while reporting success.” Accepted; the production captures reproduce the mismatch. |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --json` | Intermediate cumulative review, same 34 paths. Exit 0; JSON `issues` list empty. A later pre-commit run found the production mismatch below. |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --json` | Final pre-commit delta review, 12 paths. Exit 1; one P1 at `native/windows/config-publisher.cpp:1066`: “Publisher can report success after inherited ACE markers change.” Accepted; CI reproduces it. |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --json` | Final pre-commit cumulative review, 34 paths. Exit 1; one P1 at `native/windows/config-publisher.cpp:642`: “Unprotected inherited DACLs can be published with altered inheritance flags.” Accepted; CI reproduces it. |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --json` | Post-workflow correction delta, 13 paths. Exit 1; one P1 at `tests/configuration-publisher.test.ts:310`: “Windows regression test is expected to fail on the recorded CI behavior.” Accepted as the known publisher blocker; the test must remain strict. |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --json` | Post-workflow cumulative range, 34 paths. Exit 1; one P1 at `.github/workflows/ci.yml:120` for the same inherited-DACL qualification failure, plus P2 at `native/windows/config-publisher.cpp:1` recommending a publisher refactor. The P1 is accepted; the architecture suggestion is deferred. |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --json` | Intermediate refreshed correction delta at candidate `b1ab8b4481245a88420629bf4d6c7ceab3e73c7b`, 13 paths. Exit 1; one P1 at `native/windows/config-publisher.cpp:1016`: “Final security recheck can miss failures after an earlier verification error.” Disposition: not an outcome-classification defect. Once `verificationFailure` is set, the helper returns `indeterminate`; it cannot reach `published`. The finding did not recur in the final delta rerun. |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --json` | Intermediate refreshed cumulative range at candidate `b1ab8b4481245a88420629bf4d6c7ceab3e73c7b`, 34 paths. Exit 1; one P1 at `native/windows/config-publisher.cpp:1066`: “Windows publication can change inherited DACL flags.” Accepted as the qualification blocker; the production capture and CI run `46273573019` reproduce the mismatch. |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --json` | Intermediate correction-delta rerun at candidate `b1ab8b4481245a88420629bf4d6c7ceab3e73c7b`, 13 paths. Exit 0; JSON `issues` list empty. The following final run reported the reproduced inherited-ACE mismatch. |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --json` | Intermediate correction-delta review at candidate `b1ab8b4481245a88420629bf4d6c7ceab3e73c7b`, 13 paths. Exit 1; one P1 at `native/windows/config-publisher.cpp:1040`: “Publisher can report success despite inherited-ACE loss.” Accepted as the Windows qualification blocker; production CI run `46273573019` reproduces it. |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --json` | Intermediate cumulative review at candidate `b1ab8b4481245a88420629bf4d6c7ceab3e73c7b`, 34 paths. Exit 1; one P1 at `native/windows/config-publisher.cpp:972`: “Inherited ACE marker loss is reported as successful publication.” Accepted; production CI run `46273573019` reproduces it. |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --json` | Final pre-commit correction-delta review at candidate `b1ab8b4481245a88420629bf4d6c7ceab3e73c7b`, 13 paths. Exit 1; one P1 at `native/windows/config-publisher.cpp:1066`: “Publisher can report success despite inherited-DACL changes.” Accepted as the Windows qualification blocker; production CI run `46273573019` reproduces it. |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --json` | Final pre-commit cumulative review at candidate `b1ab8b4481245a88420629bf4d6c7ceab3e73c7b`, 34 paths. Exit 1; one P1 at `native/windows/config-publisher.cpp:1066`: “Publisher reports success after inherited DACL markers are lost.” Accepted; production CI run `46273573019` reproduces it. |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --json` | Final post-handoff correction-delta review at candidate `b1ab8b4481245a88420629bf4d6c7ceab3e73c7b`, 13 paths. Exit 1; one P1 at `native/windows/config-publisher.cpp:1028`: “Publisher reports success despite changed inherited ACE flags.” Accepted as the Windows qualification blocker; production CI run `46273573019` reproduces it. |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --json` | Final post-handoff cumulative review at candidate `b1ab8b4481245a88420629bf4d6c7ceab3e73c7b`, 34 paths. Exit 1; one P1 at `tests/configuration-publisher.test.ts:192`: “Windows qualification fails on the documented inherited-DACL case.” Accepted; this is the same strict regression reproduced by production CI run `46273573019`. |

The apparent use-after-free is not present. `GetSecurityInfo` returns a copy of
the descriptor and requires the caller to free it with `LocalFree`; `Security`
owns that allocation. `afterHandleCloseSecurity` remains alive until after
`recordPublishedSecurityMismatch` compares it, so closing the file handle does
not invalidate the descriptor. See Microsoft's
[GetSecurityInfo documentation](https://learn.microsoft.com/windows/win32/api/aclapi/nf-aclapi-getsecurityinfo).

The accepted publisher P1 remains an implementation blocker; this pass does
not resolve it. The intermediate delta P1 questioned skipped additional
observations after a verification failure. That path returns `indeterminate`;
the final delta and cumulative reviews instead reported the reproduced
inherited-ACE mismatch.
Earlier cumulative P2 suggestions to split the Windows
publisher or move activation orchestration out of the CLI are maintainability
proposals outside the approved scope and remain deferred. Cubic could not
access authenticated repository context; it reviewed the local diff and
source. The pinned process does not require a separate Codex review while
Cubic is available. ChatGPT's direct review of the final source and tests
remains the next gate. No GitHub review was requested.

## Current local validation

These refreshed checks ran on Darwin `27.2.0` arm64 with Node `v26.13.1` at
candidate `b1ab8b4481245a88420629bf4d6c7ceab3e73c7b`:

1. `npm run build` passed.
2. `node node_modules/vitest/vitest.mjs run tests/connect-gpt-cli.test.ts --reporter=verbose` passed all 34 tests.
3. The focused recovery selection passed three tests locally; the ambiguity case also checks the indeterminate status command. The four selected recovery scenarios passed in Windows CI on both Node versions.
4. `npm run test:configuration-publisher` passed; 13 tests passed and 19 platform-gated tests were skipped.
5. `npm run typecheck`, `npm run lint`, and `npm run check:public` passed.
6. `npm run verify:package-archive` passed. The Darwin publisher SHA-256 was `c9e2852e00743f81b9bea6d37272b84d6373ee91b7c209773c750b395c3007d4`.
7. `actionlint .github/workflows/ci.yml` and `git diff --check` passed.
8. The earlier JSONL parse and task-derived fixture-name scan remain valid; no implementation or fixture files changed after those checks.

## Cumulative source inventory

The cumulative review range from `cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9`
contains 34 paths:

1. `.github/workflows/ci.yml`
2. `.gitignore`
3. `README.md`
4. `docs/CONFIGURATION_PUBLICATION.md`
5. `docs/MIGRATION.md`
6. `docs/RELEASE_CHECKLIST.md`
7. `docs/SETUP.md`
8. `docs/evidence/issue-8/review-handoff.md`
9. `docs/evidence/issue-8/windows-inheritance-diagnosis.md`
10. `docs/evidence/issue-8/windows-ntfs-inheritance-run-46234338225-node22.jsonl`
11. `docs/evidence/issue-8/windows-production-unmarked-inherited-run-46261699722.jsonl`
12. `docs/evidence/issue-8/windows-production-unmarked-inherited-run-46265909496.jsonl`
13. `docs/evidence/issue-8/windows-production-unmarked-inherited-run-46268263380.jsonl`
14. `native/configuration-publisher/posix.cpp`
15. `native/windows/config-publisher.cpp`
16. `package.json`
17. `scripts/build-configuration-publisher.mjs`
18. `scripts/build-windows-configuration-publisher.mjs`
19. `scripts/check-package-hygiene.mjs`
20. `scripts/verify-windows-package.d.mts`
21. `scripts/verify-windows-package.mjs`
22. `src/cli/connect-gpt.ts`
23. `src/config/store.ts`
24. `src/runtime/configuration-admin-client.ts`
25. `src/runtime/configuration-admin-error.ts`
26. `src/runtime/configuration-publisher-process.ts`
27. `src/runtime/configuration-publisher.ts`
28. `tests/configuration-admin-client.test.ts`
29. `tests/configuration-publisher.test.ts`
30. `tests/connect-gpt-cli.test.ts`
31. `tests/fixtures/windows-security-inspector.ps1`
32. `tests/mcp-configuration-activation.test.ts`
33. `tests/package-archive-verification.test.ts`
34. `tests/package-hygiene.test.ts`

The exact task-root disposition remains `never-enrolled`; the approved plan,
bootstrap evidence, and rationale are recorded at the start of this handoff.
The owner retains all live MCP lifecycle and configuration control.

## 2026-11-29 Windows root-cause checkpoint

The requested starting candidate `c16489b4b72584ffe4c910368571c85d6703f48f`
is an ancestor of the verified branch candidate
`5c0f575c7cdd8ec5949dfb4a4bf0d61e0fa4c5ec`. The checkout path and branch are
the approved worktree and `codex/issue-8-automatic-config-activation`. At
checkpoint start, there were no tracked edits, but four untracked raw trace
directories from runs `462843` and `462866` were present. They were preserved;
the new run `462879` records and checksums were added alongside them. The
worktree was therefore not clean at inspection. The policy pin remains
`2026.11.27`; no live MCP registry or lifecycle action was performed.

### Descriptor evidence

Windows CI run [46287919903](https://github.com/danielbyon/gpt-repo-mcp/actions/runs/46287919903)
used Windows Server 2025 Datacenter x64, local NTFS, runner image
`win25-vs2026` version `20261123.321.1`, and Node `20.20.2` and `22.23.5`.
The production binary ran with trace-only read instrumentation. The six JSONL
captures for each Node version and their SHA-256 manifests are preserved in
[the Node 20 bundle](windows-descriptor-traces-run-462879-node20/) and
[the Node 22 bundle](windows-descriptor-traces-run-462879-node22/). The earlier
bundles for runs `462843` and `462866` are also preserved with manifests.

The unmarked source descriptor diverges at the first read, before staging:
`GetSecurityInfo` with production mask `0x1F7` and `GetKernelObjectSecurity`
with owner/group/DACL mask `0x7` both return three explicit ACE flags, while
`GetSecurityInfo` with mask `0x7` on the same handle returns the three
`INHERITED_ACE` flags. The untouched control shows the same query-dependent
representation. The same-API mask `0x7` result and external native/PowerShell
readbacks retain the source markers. This isolates the first difference to the
API/request combination; the publisher then copies that incomplete view into
the staging DACL before replacement. The staging descriptor is already changed
at `SetSecurityInfo-dacl`, and remains unchanged through handle closure,
staging cleanup, and helper exit. The helper nevertheless returns `published`.

The corrected parent-change fixture now runs an actual parent SYSTEM ACE
removal: it converts parent inheritance to explicit entries, executes
`icacls /remove:g *S-1-5-18`, and records successful processing and parent
SDDL without SYSTEM. The untouched sibling loses its inherited SYSTEM ACE;
the published file retains an explicit SYSTEM ACE. Existing protected,
mixed explicit/inherited, and inherited-only production fixtures continue to
check parent changes and strict ACE equality. The exact observations and
evidence-supported proposal are in
[windows-inheritance-diagnosis.md](windows-inheritance-diagnosis.md).

### Separate CLI remove result

Both Windows jobs also fail the full
`tests/connect-gpt-cli.test.ts` file at `config remove`. The CLI exits `1`,
prints no stdout, and reports original DACL control flags `0x9804` versus staged
`0x9C04`. The registry JSON is identical before and after, with the registration
still present. The native protocol maps this rejection to `not-published` and
helper exit `2`; the CLI test log does not preserve helper JSON separately.
The remove handler returns before activation dispatch. This is a protected
DACL control mismatch, separate from the unmarked inherited-ACE mutation.

The recovery path already has the narrow PowerShell quote correction requested
for this checkpoint. Its Windows fixture contains spaces, dollar signs,
backticks, straight apostrophes, both typographic single quotation marks,
ampersands, brackets, parentheses, semicolons, and `#`. The renderer doubles
each supported quote, and the PowerShell argument-capture stub asserts the exact
`--config` path. The Windows suite reports only the separate remove-flow test as
failed, so this path-boundary test passed on both Node versions. The POSIX
argument-capture coverage remains in place.

### Current validation and review boundary

Run `46287919903` completed with four of six jobs successful: Node 20, Node 22,
and macOS configuration IPC on both Node versions. Both Windows jobs failed on
the CLI remove case and the two strict unmarked-DACL publisher assertions. The
Windows trace preservation steps succeeded. This is a reproduction, not
Windows qualification.

Local Darwin checks from candidate `5c0f575c7cdd8ec5949dfb4a4bf0d61e0fa4c5ec`
remain current because this checkpoint does not change code: the CLI suite
passed 34 tests, typecheck and lint passed, and the focused publisher test
command passed with Windows-only cases skipped. The Darwin package archive
verification also passed. These results do not replace the failing Windows
run.

The next review is direct ChatGPT and owner inspection of the proposed
`GetSecurityInfo(0x7)` source read and the strict acceptance assertions. No
production publication change is included here. Do not treat extra
postpublication reads as protection. If preservation cannot be established
before replacement for the identified descriptor class, prepublication
rejection would block add and remove for existing registries in that class and
needs owner adjudication. PR #76 remains draft and Issue #8 remains open; no
GitHub review was requested.

### Cubic review for this checkpoint

| Invocation | Coverage and result | Disposition |
| --- | --- | --- |
| `cubic review --base 5c0f575c7cdd8ec5949dfb4a4bf0d61e0fa4c5ec --output-format json` | Final checkpoint delta; exit `0`, `issues: []`. Repository context was unavailable because Cubic lacked access to this repository. | No findings in this local delta review. |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format json` | Cumulative approved-baseline range; exit `0`, one P1 at `native/windows/config-publisher.cpp:1355`: “Windows publisher reports success despite known inherited-DACL corruption.” Repository context was unavailable. | Accepted as the reproduced publication blocker. The two Windows jobs and raw run `46287919903` confirm it. |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format json` | Latest cumulative rerun; exit `0`, one P1 at `.github/workflows/ci.yml:126`: “Windows publisher qualification is guaranteed to fail.” Repository context was unavailable. The finding notes that the strict test records the known Windows failure and the workflow runs it on both Node versions. | Keep the qualification check red until the publisher satisfies the contract. Do not suppress the failing test or weaken its assertions. |

## 2026-11-29 bounded Windows descriptor correction

Commit `77ca023c115b5d31116a23d22164d47bfac93229` corrects the descriptor
acquisition and protected-DACL edit path. The publisher reads owner, group, and
DACL with `GetSecurityInfo` mask `0x7`, then reads the required access-SACL
fields into a separate descriptor allocation. Component pointers remain tied
to their respective allocations. Before setting a staging DACL, the publisher
compares it with the original and skips the write when the state already
matches. Owner/group and required SACL handling remain independent. Strict
protected-DACL checks and the existing narrow `SE_DACL_AUTO_INHERITED`
allowance remain in force. The handle-based replacement operation is
unchanged.

The production diagnostic trace hooks, checkpoint serialization, redundant
postpublication reads, and CI trace-artifact upload are removed. The regression
tests inspect the actual production binary with a small independent native
descriptor inspector. Historical raw traces and the diagnosis above remain
preserved; they describe the previous implementation and were not invalidated
by this correction.

### Windows qualification

CI run [46329017035](https://github.com/danielbyon/gpt-repo-mcp/actions/runs/46329017035)
completed all six jobs successfully. Both Windows jobs passed the full built-CLI
suite, actual Windows package archive verification, production publisher
qualification, process supervision, distinct-SID enforcement, trusted dispatch,
helper package hygiene, and lint.

The production publisher ran on Windows Server 2025 Datacenter build
`10.0.26100`, x64, with local NTFS. The hosted image was
`windows-2025-vs2026` version `20261123.321.1`. Both Node `20.20.2` and
`22.23.5` passed. The publisher tests cover default, protected, mixed
explicit/inherited, inherited-only, and unmarked inherited DACLs, including
repeated edits of a publisher-created protected registry. They compare ordered
ACE bytes and control fields, exercise inherited parent ACE addition and
removal against untouched siblings, and verify the required access-SACL fields.
The independent inspector reads owner/group/DACL and access-SACL fields
separately on the production result.

This qualifies the listed Windows Server 2025 image and local NTFS fixture
environment only. It does not establish behavior on other Windows versions,
runner images, or filesystems. In particular, the earlier trace remains valid
evidence of the old `0x1F7` query behavior; the new production run demonstrates
the corrected `0x7` acquisition path on the supported fixtures.

### CLI and local validation

The built CLI add/list/check/remove sequence, including repeated edits of the
publisher-created registry, passed on both Windows Node versions. This resolves
the separate protected-DACL `config remove` failure recorded above; it was not
treated as the inherited-marker failure's root cause.

On Darwin `27.2.0` arm64 with Node `v26.13.1`, `npm test` passed 1,662 tests in
120 files; 69 tests in two files were skipped. The focused built-CLI suite
passed 34 tests, and the publisher suite passed 13 tests with 18 Windows-only
tests skipped. Typecheck, lint, public hygiene, package archive verification,
and `actionlint .github/workflows/ci.yml` passed. The Darwin publisher digest
remained `c9e2852e00743f81b9bea6d37272b84d6373ee91b7c209773c750b395c3007d4`.

### Cubic review for the correction

| Invocation | Coverage and result | Disposition |
| --- | --- | --- |
| `cubic review --base 2e52c44f0b0c12d2045f8e261d9dc9fbbc2a0f32 --output-format json` | Correction delta before this evidence update; exit `0`, `issues: []`. Repository context was unavailable. | No delta findings. |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format json` | Cumulative range; exit `1`, P2 observations about remote POSIX filesystems and CLI module concentration. | Outside this bounded Windows correction; neither finding concerns changed paths in this delta. |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format text` | Cumulative range; exit `1`, repeated the prior inherited-ACE-loss finding based on the preserved pre-correction diagnosis. | The production Windows qualification in run `46329017035` passed the unmarked-inherited fixture on both Node versions. Retain the historical finding and qualify support only for the exact environment above. |

### Final Cubic reruns

| Invocation | Coverage and result | Disposition |
| --- | --- | --- |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format json` | Cumulative approved-baseline range including this evidence update; exit `1`, one P2: “Split the publisher into focused modules.” | This is a module-decomposition suggestion, not a correctness finding. Splitting the existing publisher would expand the approved scope and is deferred. |
| `cubic review --base 2e52c44f0b0c12d2045f8e261d9dc9fbbc2a0f32 --output-format json` | Correction delta including this evidence update; exit `0`, `issues: []`. | No correction-delta findings. |

The approved plan, bootstrap artifact, `never-enrolled` task-root disposition,
and its rationale remain recorded above. PR #76 remains draft and Issue #8
remains open. No live MCP lifecycle or configuration operation was performed.

### Final review observations

| Invocation | Coverage and result | Disposition |
| --- | --- | --- |
| `cubic review --base 2e52c44f0b0c12d2045f8e261d9dc9fbbc2a0f32 --output-format json` | Correction delta; exit `1`, P1 asking for a security read after publisher handles close. | The production qualification synchronously waits for the helper to exit, then uses the independent native inspector on fresh handles and strictly compares the published DACL. The unmarked-inherited fixture passed on both qualified Node versions. Adding another production read would exceed the explicit investigation boundary and has no reproducing failure behind it. |
| `cubic review --base 2e52c44f0b0c12d2045f8e261d9dc9fbbc2a0f32 --output-format text` | Correction delta rerun; exit `0`, no issues found. | No delta finding remained on this rerun. |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format json` | Cumulative range; exit `1`, P1 stating Windows qualification was known to fail and P1 suggesting the publisher be split into modules. | Run `46329017035` passed all six jobs, including both Windows qualification jobs. Module decomposition would expand the approved scope and is deferred. |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format text` | Cumulative range; exit `1`, P2 stating that PowerShell recovery commands alter paths containing curly quotes. | The renderer doubles both typographic single-quote characters. Microsoft documents that PowerShell treats smart quotes as quote marks and requires them to be escaped in single-quoted strings. The Windows argument-capture test asserts the exact path containing both characters and passed on both Node versions. See [Microsoft's quoting rules](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_quoting_rules?view=powershell-5.1). |

These reviews lacked authenticated repository context, so Cubic assessed the
local diff and source. The P1/P2 observations are retained with their evidence
and dispositions. Publisher and argument-capture assertions remain strict.

### Latest review rerun

| Invocation | Coverage and result | Disposition |
| --- | --- | --- |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format json` | Cumulative range after recording review evidence; exit `1`, P2 “Followed parent reparse points bypass validation” and P2 “Split the publisher’s security and publication responsibilities.” | Existing parent reparse resolution is intentional: the opened parent handle is canonicalized and checked for local NTFS, and newly created descendants are checked without following reparse points. Splitting the publisher is outside the approved scope. |
| `cubic review --base 2e52c44f0b0c12d2045f8e261d9dc9fbbc2a0f32 --output-format json` | Correction delta after recording review evidence; exit `1`, P1 “Drops the post-close security verification.” | The production qualification waits for helper exit, then independently inspects the published file on fresh handles and checks strict DACL equality. Both Windows qualification runs passed. Another production read would exceed the explicit investigation boundary and no tested descriptor class reproduces a post-close change. |

The historical inherited-ACE findings remain accurate for the earlier
candidate. The corrected candidate passed its Windows production fixtures;
the earlier raw captures remain preserved for comparison.

### Final Cubic results for the qualified tree

These reviews ran on the same tree later committed as
`4e7dd01cc9d6d142fae8aac538356bdf30d11f98`.

| Invocation | Coverage and result | Disposition |
| --- | --- | --- |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format json` | Cumulative approved-baseline range; exit `1`, P1 “Publication can silently alter inherited DACLs.” | The report cites preserved pre-correction runs. The corrected production fixture compares the descriptor after the helper exits and passed for the unmarked-inherited DACL under both Windows Node versions in run `46329017035`. Keep the old capture as historical evidence; it does not reproduce on the qualified candidate. |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format text` | Cumulative rerun; exit `1`, P1 “Publisher accepts inherited DACLs after inheritance markers are lost” and P2 “Windows publisher exceeds the module size boundary.” | The P1 uses the same earlier captures and is superseded by the strict post-exit production qualification. The translation-unit split is a maintainability suggestion outside the approved scope. |
| `cubic review --base 2e52c44f0b0c12d2045f8e261d9dc9fbbc2a0f32 --output-format json` | Correction delta; exit `0`, `issues: []`. | No correction-delta findings on this final run. |

Both reviewers reported that Cubic could not access repository context and
reviewed the local source and diff. The raw evidence, strict regression results,
and review dispositions remain available for direct implementation review.

Cubic ran, so the pinned process does not call for a separate Codex review.
The current candidate still needs ChatGPT's direct inspection of the source,
tests, and diagnostic evidence.
