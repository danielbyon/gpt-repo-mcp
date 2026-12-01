# Issue #27 independent review

> Copy of the cumulative review record through `efb31f4`. The named patch files are retained in local task evidence. The [draft PR](https://github.com/danielbyon/gpt-repo-mcp/pull/80) records review and disposition of the focused correction.

The full uncommitted diff and correction deltas were reviewed independently. The reviewed patch is reviewed-candidate.patch, SHA-256 cffdf79a1f8e5e41711e23b882e958cb5ce3f56119f378b0e0781d34614230da.

Cubic CLI returned zero findings. It reported that repository settings, custom agents, and learnings were unavailable, so a separate non-authoring Codex reviewer, Snorlax, inspected the full diff and correction deltas. The reviewer made no edits and ran no tests.

1. P2 resolved. Worktree cleanup documentation now requires active absence and quiescence for every instance that could still serve the root.
2. P2 resolved. The built CLI tests use private fixture discovery on both platforms. In-process CLI persistence cases use a fixture-local no-match result.
3. P2 resolved. Two actual server processes now observe untargeted ambiguity for remove. The saved file changes once, both live generations and old permissions remain, and the CLI offers targeted reload. The separate publisher counter checks exactly one save for each command.
4. P2 resolved. The validation child writes the complete CWD marker to a staging path and atomically renames it before the test reads it.
5. P3 resolved. Windows startup cleanup waits for a previously observed discovery record to disappear and retains the fixture after unverified startup or a cleanup timeout.

The independent reviewer verified the full diff digest and reported no remaining findings on the final correction. Direct ChatGPT inspection of the final source and tests remains a readiness gate.

## Windows fixture correction

Run 46674806138 passed Linux and macOS in all four cells. Both Windows jobs failed in fixture teardown and Git configuration before the required distinct-SID step. Direct process termination bypassed the Node shutdown handler on Windows and Git for Windows rejected the null device as a config file.

The test-only correction launches the real server module with a private parent IPC channel, invokes the registered shutdown handler in the child, surfaces send failures, requires normal exit and checks the native discovery record before deletion. A normal fixture file supplies empty Git configuration. The corrected patch is windows-fixture-final-reviewed.patch, SHA-256 530d2ae1877476b57c7ac27d3f66a98159f50bbad251192b32b2ef7427bb8023.

Cubic's final finding says shutdown cannot be sent after an expected startup failure. The expected-failure test first waits for the child's exit or close. The shutdown sender returns before accessing the channel if the child has exited. Both expected-startup-failure tests passed through the built entry point on the corrected patch. If sending to a still-running process fails, teardown reports the cause and retains fixture data when cleanup cannot be verified.

The independent reviewer independently confirmed the expected-startup-failure finding is inapplicable to the final patch. The actual built failure cases and all 16 affected tests passed locally, followed by all six hosted jobs at efb31f4. No automatic GitHub review was visible after the hosted run completed.

## Focused correction after efb31f4

Umbreon independently inspected the correction against `efb31f4`, including both
discovery cases, the removal guide, and the published copies of the evidence.
The review found two gaps in the removal guide:

1. The registry can change between the identity check and ID-based removal, or
   between an instance's last check and deletion. The guide now calls for
   coordination across both windows and directs the operator to stop if other
   changes cannot be paused.
2. Another linked worktree can occupy the same canonical path. The guide now
   requires recording and rechecking the Git worktree entry, branch or detached
   HEAD, and Git directory before deletion. Follow-up review identified that
   these values can be reused. The operator must now also keep moves, removals,
   and replacements paused throughout the procedure, including while work
   drains.

Cubic raised two P2 findings in this correction, and the independent reviewer
dismissed both. Targeted status checks identity without activating a change,
and the guide requires offline validation before retrying reload. The
empty-discovery case uses explicit fixture settings. The fixture allowlist
excludes both parent discovery overrides and a local run with deliberately
obstructed inherited paths passed. This disposition is separate from the
earlier disputed startup-failure finding above.
