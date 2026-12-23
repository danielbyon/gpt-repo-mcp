# Troubleshooting

Diagnose before acting. Distinguish an expired client session from a server or
tunnel failure, because they have different recoveries.

## Diagnose the failure layer

| Symptom | Likely layer | Action |
| --- | --- | --- |
| Tools stop responding but the server process is alive | Client session | Re-establish the client session over the existing connection when supported. |
| Connection reports a dead tunnel | Tunnel | Escalate. Re-establishing a tunnel is disruptive. |
| Registration changes do not appear | Activation | Run targeted status and compare saved and accepted state. |
| CLI reports no reachable server | Targeting or lifecycle | Verify PID and source. Do not restart automatically. |

Use `connect-gpt doctor` for a bounded diagnostic pass: Node version and fetch
support, config existence and validity, required package scripts, ngrok
installation and active ngrok tunnel, local port 8787, and git dirty state. It
does not inspect Secure MCP Tunnel state or non-default server ports.

## Reuse, do not replace

Reuse established connections and tunnels. A successful hot-reload does not
require a new session, tunnel, or connector. Re-establish a client session over
the existing connection when the host supports it.

Escalate disruptive recovery. Restarting a process, terminating one, replacing
a tunnel, or reconfiguring a connector are operator or owner actions unless
separately authorized.

## Instance scope limits

Target the selected instance. Do not require or claim fleet-wide verification
for ordinary server administration. Other instances may retain their own
previous active state, and there is no implicit global access guarantee.

Physical deletion and any quiescence gate belong to the invoking lifecycle
workflow, not to this Skill. Report which admitted calls and jobs can continue
under the selected instance, along with verified facts, uncertainties, and
limitations. Leave the deletion-readiness decision to the workflow that owns it.

## Unsupported capabilities

When a capability is unavailable, escalate or state the limitation truthfully.
Never invent a command, fall back to undocumented manual editing, or work
around a missing capability with an unauthorized substitute.

Record genuine server capability gaps as separate issues in this repository.

## Escalation triggers

Stop and escalate when:

- The intended target cannot be positively established.
- A mutation produced an indeterminate state that status cannot resolve.
- Recovery would require a disruptive lifecycle operation.
- The requested operation exceeds the authorization you hold.
- The deployed CLI lacks a command or flag the task requires.
