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

The correction delta covers these eight paths:

1. `docs/CONFIGURATION_PUBLICATION.md`
2. `docs/SETUP.md`
3. `docs/evidence/issue-8/windows-inheritance-diagnosis.md`
4. `native/windows/config-publisher.cpp`
5. `src/cli/connect-gpt.ts`
6. `tests/configuration-publisher.test.ts`
7. `tests/connect-gpt-cli.test.ts`
8. `docs/evidence/issue-8/review-handoff.md`

The raw Windows capture `windows-ntfs-inheritance-run-46234338225-node22.jsonl`
is unchanged. Test fixtures and temporary resources use generic names such as
`dacl-category-final-mismatch.json` and `gpt-repo-argv-stub-*`. No
task-numbered implementation fixture names, including `Issue 8 Test`, remain in
`tests` or `native`.

At worktree inspection, ignored content included `.codegraph/`, `.serena/`,
`.tokensave/`, `coverage/`, `dist/`, `node_modules/`, and `tests/.native/`.
These generated or initialized directories were preserved. There were no other
untracked files before this handoff was added.

## Windows diagnosis

The preserved raw checkpoint capture disproved the previous inherited-ACE-loss
claim within its Windows Server 2025 Datacenter x64 local NTFS diagnostic
fixture. The parent change added an inheritable Guests ACE and removed the
pre-existing inherited Anonymous ACE. In the protected fixture, PowerShell's
full SDDL observation listed the same ACEs in a different order from native
descriptor queries both before and after publication. The diagnosis note records
these API-view differences and distinguishes the temporary diagnostic publisher
from production-publisher qualification. The current publication mechanism and
narrow `SE_DACL_AUTO_INHERITED` allowance remain in place.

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

## Current Cubic reviews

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

## Local validation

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
Darwin run passed once, but that does not qualify the Linux result. A new
six-job CI run on the pushed correction candidate remains required.
