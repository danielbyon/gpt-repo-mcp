# Discovery and identity

Establish the target before any live configuration mutation. A source checkout,
a current directory, or a repository name is not sufficient identification.

## What to establish

1. **Host and shell.** Which host you are on, and whether you have host-shell
   access at all. MCP-only agents have no shell; report operator instructions
   instead of attempting shell work.
2. **CLI installation.** Which `connect-gpt` binary or npm script you will
   invoke, and its version. Verify commands and flags against documentation for
   that installed version. A source checkout and an installed CLI can differ.
3. **Registry path.** Identify the absolute path selected by the CLI and the
   configuration source loaded by the intended server separately. The CLI
   selects its path from `--config`, `GPT_REPO_CONFIG`, `REPO_READER_CONFIG`,
   then `./config.local.json`, resolved against the CLI working directory. The
   server selects `GPT_REPO_CONFIG` or `REPO_READER_CONFIG` from its launch
   environment and resolves relative paths against its startup working
   directory. It can read a different file or start without a file-backed
   registry. Verify the intended server PID and source identity before a live
   mutation.
4. **Server PID.** For a live change, identify the writer that owns the selected
   registry. Without `--instance`, the CLI can select one uniquely verified
   writer; an offline save does not activate a server.
5. **Connection association.** Which MCP connection reaches which server.

## Targeting rules

- Pass the selected `--config <path>` for each mutation. Include the intended
  `--instance <PID>` for live add or remove. The CLI verifies the source and
  server identity before dispatch, and the live writer serializes the change
  with other registry updates.
- Without `--instance`, the CLI may select one uniquely verified writer. If
  several writers match or the target cannot be verified before dispatch, the
  command stops without switching to an offline edit. A lost response is
  indeterminate; do not repeat the mutation.
- If no live writer matches and no PID was supplied, the CLI can edit only
  after acquiring exclusive offline ownership. That saves the registry but
  does not activate a server.
- A failed dispatch or lost acknowledgement is not permission to write the
  registry directly or repeat `add` or `remove`. Inspect the saved and active
  state first. When an offline save needs to reach a reader, use targeted
  `gpt-repo config status --instance <PID> --config <path>` and then
  `gpt-repo config reload --instance <PID> --config <path>` for that server.
  Before reloading, follow the [targeted reader reconciliation procedure](activation-and-recovery.md#reconciliation-rules).

## Connection association

Positively establish the connection-to-server association through verified
launch or routing information, or explicit operator confirmation. Matching root
listings from two connections is corroboration, not proof of PID identity. Two
instances can serve identical registries.

If the association cannot be resolved, stop before mutating. Report what you
observed and what remains unresolved.

A host-only administrator may rely on independently established association or
operator evidence, and then leaves consumer-side verification pending.

## Working-directory semantics

The server resolves both a relative configuration path and relative
`repos[].root` values against its startup working directory. A registry in
another directory does not change that base. Run offline checks from the
server's working directory when the registry uses relative roots, or use
absolute roots. A relative path passed to `add` starts from the CLI's
directory and is stored as an absolute root.

## Friction

If identity checks block a legitimate registration, increase operator
interventions, fail to distinguish instances, or leave uncertainty despite a
confirmed activation, record the actual case as an issue. Do not weaken
identity verification to reduce friction.
