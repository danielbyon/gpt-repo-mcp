# Activation and recovery

Live `add` and `remove` requests go through the selected server's private local
IPC endpoint. Its registry writer serializes each edit with reloads,
then reports the saved and activation results separately. If no live writer
matches an untargeted command, the CLI can save only after acquiring exclusive
offline ownership; that edit does not activate a server. Never collapse
persistence and activation into one success statement.

## Activation outcomes

| Outcome | Meaning |
| --- | --- |
| Accepted | The live writer saved the edit and the server acknowledged activation. Report PID, accepted generation, and fingerprint. |
| Offline save | No live writer matched an untargeted command, and exclusive offline ownership was acquired. The file was saved without activation; exit 0 is not proof that any server loaded it. |
| Ambiguous writer selection | The CLI cannot identify one writer. It does not send the mutation or fall back to an offline edit. Resolve the target before issuing a new command. |
| Rejected activation | The live writer saved the edit, but the server rejected activation. The saved file remains; inspect status before correcting or reloading. The rejection does not describe the server's current live state. |
| Indeterminate mutation | The request may have saved or activated, but its acknowledgement could not be verified. Do not repeat `add` or `remove`; inspect status first. |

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
| Conflict or not published | No save or activation occurred. Resolve the reported conflict before issuing a new command. |
| Saved and accepted | Verify the selected writer's PID, accepted generation and fingerprint, the validated saved fingerprint, and the intended registration. Acceptance applies only to the selected writer; use the targeted reader procedure below if another PID is the intended reader. The consumer verifies the edit at first use. |
| Offline save with no live writer | Activation was not attempted. Preserve the edit and use the targeted reader procedure below with the same configuration path and intended PID. |
| Multiple matching writers | No mutation was sent or saved. Identify the intended instance before issuing a new command. |
| Discovery failure or explicit unavailable or mismatched PID | No offline fallback is attempted. Resolve the target and inspect saved state before another action. |
| Saved, activation rejected | This attempt published no active revision. The saved edit remains. Correct and validate, then use the targeted reader procedure before any reload. Do not infer the current runtime state from the rejection alone. |
| Mutation acknowledgement indeterminate | Do not repeat add or remove. Use targeted status with the same configuration path and intended PID, then follow the fingerprint checks below. Request a reload only when the saved edit is confirmed and status evidence justifies it. |
| Restart-only fields pending | Report the relevant fields. The owner controls any restart. |

## Reconciliation rules

- Never retry a mutation blindly. Inspect the saved and active state, and
  recover an already saved edit through the targeted reader procedure rather
  than repeating add or remove.
- An accepted write confirms the selected writer only. If another PID is the
  intended reader, pass the same PID and configuration path to both commands:
  `gpt-repo config status --instance <PID> --config <path>` and
  `gpt-repo config reload --instance <PID> --config <path>`. Before reload,
  compare the current saved fingerprint with the fingerprint validated for the
  edit. Stop and reconcile if they differ or cannot be confirmed. If the
  reader's accepted fingerprint already matches the validated fingerprint, no
  reload is needed; otherwise request the targeted reload. Then run status
  again and verify the intended PID, saved fingerprint, and accepted
  fingerprint. The precheck is not atomic and does not block a concurrent
  edit; reconcile if the postcheck shows drift or ambiguity.
- Never automatically roll back a confirmed save after an activation failure.
  Rollback is a separately authorized mutation, and a speculative rollback can
  overwrite unrelated edits.
- Keep recovery bounded and evidence-driven. Retry only when new evidence
  identifies or resolves the failure. Stop and report when the state cannot be
  established. Do not apply arbitrary retry limits or loop unchanged.
- Treat fingerprint comparisons as point-in-time evidence, not concurrency
  protection. If the saved or accepted fingerprint differs from the validated
  edit, stop and reconcile rather than assuming which edit is active.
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
