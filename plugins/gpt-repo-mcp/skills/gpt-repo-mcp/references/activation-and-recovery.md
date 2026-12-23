# Activation and recovery

`add` and `remove` save the configuration and then request a reload from a
matching local server. Report persistence and activation independently. Never
collapse them into one success statement.

## Activation outcomes

| Outcome | Meaning |
| --- | --- |
| Accepted | The server acknowledged the reload. Report PID, accepted generation, and the accepted fingerprint. |
| Unconfirmed | Discovery succeeded but no reachable match. An untargeted command can exit 0 here. This is not proof of activation. |
| Ambiguous | Several matching instances. The file was saved and no instance was activated. Exit 1 with the PIDs listed. |
| Unavailable or mismatched | Discovery failed or the selected PID could not be verified. Exit 1. The CLI does not choose another server. |
| Rejected | This attempt published no active revision. The saved file remains for correction. The rejection does not describe the server's current live state. |
| Indeterminate | The acknowledgement was lost or timed out. Check status before retrying. |

Hot-reload keeps the existing service and MCP sessions running. A successful
reload does not require a new session, tunnel, or connector. Acceptance applies
to newly admitted calls and does not cancel previously admitted calls or
accepted background jobs.

## Recovery table

| Observed outcome | Required behavior |
| --- | --- |
| Confirmed prepublication failure | The original file was verified unchanged. No activation occurred. Diagnose before correcting. |
| Indeterminate persistence | The CLI made no activation attempt. Inspect saved state before retrying. Do not guess a rollback. |
| Confirmed save with staging-cleanup warning | Preserve the save, report the warning, and let activation continue. |
| Saved and accepted | Verify the selected PID, accepted generation and fingerprint, the validated saved fingerprint, and the intended registration. Consumer verifies at first use. |
| Saved, no reachable matching endpoint | Activation is unconfirmed. Preserve the saved edit, resolve connectivity, and use targeted recovery. An untargeted command can exit 0; that is not proof of activation. |
| Saved, multiple matching instances | No activation. Identify the intended instance and reload the saved edit explicitly. |
| Saved, discovery failure or explicit unavailable or mismatched PID | Stop. Resolve the target, inspect and validate the saved state. Never fall back to another server. |
| Saved, activation rejected | This attempt published no active revision. The saved edit remains. Correct and validate before a targeted reload. Do not infer the current runtime state from the rejection alone. |
| Activation acknowledgement indeterminate | Run targeted status, compare the saved and accepted fingerprints, and verify active behavior. Retry the reload only if justified. |
| Restart-only fields pending | Report the relevant fields. The owner controls any restart. |

## Reconciliation rules

- Never retry a mutation blindly. Inspect the saved and active state, and
  recover an already saved edit with a targeted reload rather than repeating
  add or remove.
- Never automatically roll back a confirmed save after an activation failure.
  Rollback is a separately authorized mutation, and a speculative rollback can
  overwrite unrelated edits.
- Keep recovery bounded and evidence-driven. Retry only when new evidence
  identifies or resolves the failure. Stop and report when the state cannot be
  established. Do not apply arbitrary retry limits or loop unchanged.
- Compare the accepted configuration fingerprint against the validated saved
  bytes after administrative mutations, and verify the intended edit. This is
  point-in-time evidence, not concurrency protection.
- Pending restart-only fields are informational unless they bear on the
  requested operation. Do not block unrelated work or restart automatically.

## Consumer verification

Verify at first use through the intended connection: confirm the exact ID and
canonical root using the root listing, and inspect effective permissions when
they matter. The administrative agent does not need to wait synchronously for
consumer acknowledgement, but it must report the outstanding verification and
must not let a consumer rely on an unverified enrollment.

Do not perform synthetic writes, run a formal acknowledgement protocol, or
require per-registration owner confirmation merely to verify.

## Redaction

Report concisely and redact. Never disclose full registries, environment
secrets, credentials, public-path tokens, or tunnel secrets in reports, issue
comments, or handoffs.
