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

The cumulative P1 recommendation is not caused by this diagnostic correction
delta and would expand the approved architecture. It remains unimplemented for
owner adjudication. The delta P2 is accepted: this handoff now identifies the
approved plan and bootstrap evidence by task artifact ID and SHA-256, while
preserving the exact `never-enrolled` disposition and its rationale without
publishing workstation paths.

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

The latest cumulative/delta pair was run after the typed-category and
PID-placeholder corrections:

| Invocation | Coverage and result |
| --- | --- |
| `cubic review --base cab36d447be0daf9c3e12e6baccc55bd6ee8f2b9 --output-format text` | Cumulative approved-baseline range. Exit 1; one P2 recommends splitting the existing Windows publisher translation unit. |
| `cubic review --base b9ed989eff081d2c3d7dc34eb5adce12dd61628d --output-format text` | Correction delta. Exit 0; “Review complete - no issues found.” |

The repeated translation-unit split recommendation is an existing cumulative
maintainability concern, not a defect introduced by this correction delta. The
owner-approved scope explicitly retains the current publisher architecture and
does not authorize this redesign, so the finding is deferred for separate owner
adjudication. No source changes were made for it.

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

## Local validation

The final correction delta was freshly validated after the typed Windows
diagnostic and PID-placeholder clarification on Darwin 27.2.0 arm64 with Node
`v26.13.1`:

1. `npm run build` passed.
2. `npx vitest run tests/connect-gpt-cli.test.ts tests/configuration-publisher.test.ts --reporter=dot` passed: 47 tests passed and 17 platform-specific tests skipped.
3. `npm run test:configuration-publisher` passed: 13 tests passed and 17 platform-specific tests skipped. The production-publisher macOS extended ACL qualification ran; the Linux named ACL and Windows DACL cases were skipped on this host.
4. `npm run typecheck` passed.
5. `npm run lint` passed.
6. `npm run check:public` passed.
7. `npm run verify:package-archive` passed. The packed Darwin publisher binary matched the built binary, SHA-256 `c9e2852e00743f81b9bea6d37272b84d6373ee91b7c209773c750b395c3007d4`.
8. `git diff --check` passed for the current implementation; it is rerun after the final handoff update and before commit.

PR CI run [46241585388](https://github.com/danielbyon/gpt-repo-mcp/actions/runs/46241585388)
passed on candidate `b9ed989eff081d2c3d7dc34eb5adce12dd61628d`. It predates this
correction delta. The workflow for the pushed candidate is the qualification
gate for the added Windows PowerShell and native diagnostic cases and the Linux
named ACL qualification. The current-candidate CI result will be added after
the candidate is pushed.
