---
name: gpt-repo-mcp
description: "Administer GPT Repo MCP server registrations, activation, and recovery. Use when registering or removing repository roots or task worktrees, selecting permission modes, activating or reloading configuration, distinguishing saved from active state, or recovering from partial administrative outcomes."
---

# GPT Repo MCP Operations

Use this Skill when work involves a GPT Repo MCP server: discovering it,
registering or removing roots, choosing permission modes, activating
configuration, or recovering from a partial administrative outcome. It covers
the deployed `connect-gpt` CLI and the MCP tool surface. It does not cover
server implementation, Development Process lifecycle policy, or any host's
internal scheduling.

<!-- activated-policy-identity -->
Release SemVer: 0.2.0 (unreleased — skill not yet released)
Canonical documentation: [docs/](https://github.com/danielbyon/gpt-repo-mcp/blob/main/docs/)
<!-- /activated-policy-identity -->

## Capability profiles

Determine what you can actually do before attempting anything. Never assume MCP
access implies host-shell access, or the reverse.

| Profile | What you can do | What you must not do |
| --- | --- | --- |
| Host + MCP | Complete authorized administration and consumer-side verification. | Escalate permissions silently or disrupt established connections. |
| Host only | Save and activate configuration; report MCP verification as pending. | Claim consumer-side verification you did not perform. |
| MCP only | Inspect roots and effective policy; perform authorized repository operations. | Manipulate the backing registry through repository write tools. |
| Neither | Provide exact operator instructions. | Attempt unsupported operations or invent commands. |

Verify the deployed CLI before relying on a command. Check the documentation
for the installed CLI version against the commands and flags you plan to use; a
source checkout and an installed CLI can differ. If support is unclear or
incompatible, stop and report the gap. Never invent commands or fall back to
undocumented manual editing.

For a live add or remove, use the selected server's private local IPC endpoint.
The server owns registry writes and serializes each change with
activation and reloads. Do not edit the backing registry through repository
tools. An offline edit requires exclusive ownership and leaves activation
unconfirmed.

## Completion evidence

Report every administrative outcome with its evidence. A CLI exit code alone
proves nothing about enrollment or revocation.

- Target server PID and configuration source.
- Repository ID, canonical root, and permission mode.
- Saved validation result.
- Activation result: generation, accepted fingerprint, or the reason activation
  was unconfirmed.
- Consumer verification status, including anything still pending.
- Outstanding recovery obligations.

Report persistence and activation independently. Never collapse them into one
success statement. Redact credentials, full registry contents, tunnel secrets,
and public-path tokens from every report.

## Boundaries

- Work authority and exposure authority are separate. Being authorized to work
  in a repository does not authorize exposing it through MCP, and vice versa.
- Permission changes are separate authorized operations. Never use an
  uncontrolled remove/add as an upsert.
- Disruptive lifecycle operations (restart, process termination, tunnel
  replacement, connector reconfiguration) stay with the operator or owner
  unless separately authorized. Authorized hot-reload is normal administration.
- Deregistration, revocation, and quiescence are different facts. Report the
  selected server's state and its scope. Other instances may retain their own
  active state, and previously admitted work can continue after revocation.
- Registration timing belongs to the invoking workflow. This Skill does not
  decide when a worktree is enrolled or when a registration is removed.
- Physical deletion, quiescence gates, and cleanup readiness belong to the
  invoking lifecycle workflow, not to this Skill.

## References

Load the reference that matches the task. Do not load all of them.

- [Discovery and identity](references/discovery-and-identity.md) — establishing
  host, CLI installation, registry path, server PID, and connection association
  before any mutation.
- [Registration](references/registration.md) — authorization, deterministic IDs,
  idempotency reconciliation, permission modes, and the lifecycle boundary.
- [Activation and recovery](references/activation-and-recovery.md) — activation
  outcomes, the full recovery table, and fingerprint reconciliation.
- [Repository operations](references/repository-operations.md) — using the MCP
  tool surface for inspection and authorized repository work.
- [Troubleshooting](references/troubleshooting.md) — session, server, and tunnel
  failure diagnosis, instance scope limits, and escalation triggers.

## Feedback

Record incorrect behavior, unnecessary operator intervention, and identity-check
friction as issues in this repository. Do not build telemetry or weaken identity
verification to reduce friction.
