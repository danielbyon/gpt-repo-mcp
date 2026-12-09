# Configuration publication and activation

`gpt-repo add` and `gpt-repo remove` save the updated configuration before
requesting a reload from a matching local MCP server. The editor writes the
file once and keeps unrelated registrations and settings in the document.

## Configuration path

The selected path may point through symbolic links in its parent directories.
The final path component must be a regular file or a missing file. POSIX
symbolic links and Windows reparse points at the final component are rejected
before the CLI reads a config for editing. The publisher creates missing
parent directories.

If an existing setup names a final-component link, change `--config`,
`GPT_REPO_CONFIG`, or `REPO_READER_CONFIG` to the target file path. The
[migration guide](MIGRATION.md#configuration-paths) describes this change.

## Persistence outcomes

The platform adapter reports one of these states:

| Outcome | CLI behavior |
| --- | --- |
| Confirmed prepublication failure | The original file was verified unchanged. Exit 1 and do not request activation. |
| Confirmed publication | Continue to automatic activation. |
| Confirmed publication with staging cleanup warning | Report that the config was saved and show a cleanup warning, then continue to activation. |
| Indeterminate publication | Exit 1, report persistence as indeterminate, and do not request activation. |

A native helper that exits after a possible replacement, whose response is
lost, or that times out after launch produces an indeterminate result. The CLI
does not retry the replacement or guess whether the file was saved. It does not
roll back a confirmed save when activation fails.

The generic filesystem writer remains available for unrelated application
files. Configuration edits use a dedicated native adapter and fail closed when
the host adapter is missing or unusable.

## Activation and recovery

After a confirmed save, the CLI probes local administrative endpoints and
matches both the selected config source and server identity. It dispatches one
reload only when one matching endpoint is selected. `--instance <PID>` selects
one process and still requires an exact source match.

- With one matching server, the CLI reports its PID, accepted generation, and
  the fingerprint returned in the acknowledgement.
- With several matching servers, it saves the file, activates none, exits 1,
  and lists their PIDs. Select the intended PID and run
  `gpt-repo config reload --instance <PID> --config <path>` against the saved
  file.
- With no matching endpoint reachable and no explicit PID, it exits 0, reports
  that activation is unconfirmed, and prints a manual reload or restart
  command with the resolved config path.
- With an explicit unavailable PID or source mismatch, it exits 1 and does not
  choose another server.
- When a server rejects a reload, the CLI says that this activation attempt
  published no active configuration. The saved file remains available for
  correction and retry. The rejection does not describe the server's current
  live state.
- When an acknowledgement is indeterminate, check the selected server with
  `gpt-repo config status --instance <PID> --config <path>` before retrying.
  Compare the accepted and saved fingerprints and verify the active result
  through the established MCP session. If the intended edit is already saved,
  recover with reload after resolving the status. Repeating add or remove
  risks changing a file that already contains the intended edit.

The acknowledgement identifies the bytes the server actually accepted.
Configuration edits use last-writer-wins behavior, so an external replacement
before the server opens the file can change which bytes it reads.

A failed or unconfirmed removal can leave the previous revision active. After
confirmed revocation, previously admitted calls and accepted jobs can still
use the root. Follow the [worktree removal checks](SETUP.md#remove-a-repository)
before deleting its directory.

Recovery commands are printed on their own lines with the resolved config path
quoted for POSIX-compatible shells on macOS/Linux and PowerShell on Windows.
The Windows form is for PowerShell 5.1 or PowerShell 7; Command Prompt and fish
are not supported for copied recovery commands. The [setup guide](SETUP.md#register-a-task-worktree)
describes registering an explicitly created task worktree and verifying that
the intended connection recognizes it.

## Filesystem protections

The adapter creates a private staging directory on the destination volume and
checks its effective access before writing config bytes. Publication replaces
the destination entry in one native operation. The original is never deleted
first. All access-control metadata is established and verified on the staged
file before replacement.

On POSIX, a new registry has mode `0600` and owner-only effective access. The
qualification test checks this under umask `0022` with a parent default ACL.
For an existing registry, the adapter copies and verifies owner, group, mode,
and the access ACL. Failure to inspect or apply an ACL prevents publication.

On Windows, the adapter supports qualified local NTFS volumes. It uses one
handle-based `FileRenameInfoEx` replacement. Before replacement it verifies the
owner, group, DACL protection and inheritance state, mandatory integrity label,
and supported access-controlling policy fields. An inspection failure is a
publication failure. Qualification covers protected and inherited DACLs and
checks that staging preserves the descriptor without postpublication repair.
Read-only destinations fail before replacement; audit-only SACL data is not
copied. The helper reads supported field-specific policy fields with
`READ_CONTROL` when Windows permits it. If inspecting or setting a policy field
requires `ACCESS_SYSTEM_SECURITY`, it enables an already-assigned security
privilege and fails before replacement when that privilege is unavailable. See Microsoft's
[security-information rights table](https://learn.microsoft.com/en-us/windows/win32/secauthz/security-information)
for the access required to query or set each field. The publisher does
not elevate, delete the original first, repair security after replacement, or
speculatively roll back.

Microsoft documents the handle-based rename operation, but does not promise a
universal failure-atomicity guarantee across filesystem drivers and Windows
versions. Failure behavior is therefore described as empirically qualified
within the Windows versions and local NTFS environments that pass the
qualification suite. Results do not establish support for other filesystems
or Windows versions.

## Qualification record

Each native publisher qualification run prints the OS version, Node version,
process architecture, and filesystem boundary it checked. Record the exact
values from passing CI or local qualification runs before claiming support.
The required hosted matrix runs Node 26 on Linux, macOS 15 Intel, and Windows
Server 2025. A local macOS arm64 run is supplementary. The package verifier compares the
packed publisher binary with the built host binary and checks that test-only
fault-injection helpers are absent from the archive.

### Historical qualification results

Hosted run
[46332167097](https://github.com/danielbyon/gpt-repo-mcp/actions/runs/46332167097)
passed all six CI jobs. The Linux and macOS 15 Intel publisher qualification
jobs passed on Node 20 and 22. Both Windows publisher qualification jobs passed
on Windows Server 2025 Datacenter, build `10.0.26100`, x64, using the
GitHub-hosted image `windows-2025-vs2026` version `20261123.321.1` and local
NTFS. They ran on Node `v20.20.2` and `v22.23.5`. This qualifies the tested
Windows environment only. Other Windows versions and builds, and remote
filesystems, have not been qualified.

The earlier hosted run
[46268263380](https://github.com/danielbyon/gpt-repo-mcp/actions/runs/46268263380)
also passed its Ubuntu and macOS 15 Intel publisher jobs on Node 20 and 22. Its
Windows failure involved the production unmarked inherited-DACL case on a
pre-correction candidate, where three inherited ACE markers were cleared after
publication even though the publisher reported `published`. The
[historical diagnosis](evidence/issue-8/windows-inheritance-diagnosis.md) and
[raw capture](evidence/issue-8/windows-production-unmarked-inherited-run-46268263380.jsonl)
record that earlier result. The passing Windows result applies to the environment and versions recorded
above.

The supplementary local run passed on Darwin kernel `27.2.0`, arm64, Node
`v26.13.1`, using a local POSIX filesystem.

Run the focused checks with:

```bash
npm run test:configuration-publisher
npm run verify:package-archive
```
