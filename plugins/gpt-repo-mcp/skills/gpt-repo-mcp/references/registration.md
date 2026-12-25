# Registration

Saving a root adds it to the configuration selected by the CLI. A server exposes
it through MCP after loading that registry entry. Consumer-side verification
confirms which entry is active; it does not activate the server or gate
exposure. That is a different authority from working in the repository locally.
Require explicit or established workflow authorization before exposing a root,
apply least privilege, and never escalate silently.

## Authorization

- Local shell authority to edit files does not imply that an MCP reviewer needs
  write access to the same root.
- Changing an existing registration's permissions is a separate authorized
  administrative operation. Never perform an uncontrolled remove/add as an
  upsert. Use the documented supported configuration-change procedure, or
  escalate and record the capability gap.
- The `--allow-non-git` override requires explicit authorization. Never use it
  to bypass a failed identity check, and never use it to register broad home or
  projects directories as substitutes for specific roots.

## Deterministic identity

- Choose explicit, deterministic repository IDs that honor existing project
  conventions.
- Use the canonical absolute root.
- Give distinct worktrees distinct IDs. Never allow silent collision renaming.
- Verify the normalized ID the CLI actually returns, not the ID you intended.

## Idempotency reconciliation

Inspect the saved and active state before mutating. Reconcile against what the
registry already contains.

| Existing state | Action |
| --- | --- |
| Exact matching saved and active entry with the authorized policy | Reuse it. |
| Saved only | Reconcile with a targeted reload using the [reader procedure](activation-and-recovery.md#reconciliation-rules). |
| Active only | Investigate the drift before acting. |
| Same ID, different root | Stop. |
| Same root, different ID | Investigate, and reuse only if authorized. |
| Absent | Add, with authorization. |
| Differing policy | Reconcile the authorization first. |

Never blindly remove and re-add to force a state.

## Permission modes

Select the least privilege that satisfies the task.

| Mode | Grants |
| --- | --- |
| `read` | Inspection and review only. |
| `write` | MCP file edits. |
| `ship` | All file edits allowed by `write`, plus authorized local validation, Git staging, commit, recovery and cleanup. |

Modes do not permit arbitrary shell execution or prohibited Git operations.

## Lifecycle boundary

Registration timing and necessity belong to the invoking workflow or
Development Process, not to this Skill. Distinguish persistent registrations
from task-scoped ones as workflow concepts. Never remove a persistent
registration as task cleanup.

A verified never-enrolled disposition lets you skip unnecessary
deregistration and reload when the invoking workflow establishes it and the
applicable inventory agrees. Current absence alone does not prove historical
never-enrollment.

## Removal scope

Report removal facts with their scope. Deregistered means removed from the
saved configuration. Revoked means new admissions against the registration are
prevented on the identified server. Quiescent means previously admitted requests
and accepted background work have completed.

State the server scope explicitly. One instance's revocation does not establish
global revocation. Other instances may retain their own previous active state.
Previously admitted calls and accepted jobs can continue under the root,
permissions, and limits they captured.

Physical deletion authorization, quiescence, and cleanup readiness belong to
the invoking lifecycle workflow. Report server-side reconciliation facts, scope,
and limitations, and leave those gates to the workflow that owns them.
