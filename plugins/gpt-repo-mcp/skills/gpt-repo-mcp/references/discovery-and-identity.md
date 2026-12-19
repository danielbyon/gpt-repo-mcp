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
4. **Server PID.** The process that will receive the activation. Untargeted
   operations can save to a file that no running server reads.
5. **Connection association.** Which MCP connection reaches which server.

## Targeting rules

- Always pass an explicit `--config` path and `--instance <PID>` for live
  mutations.
- Untargeted operations are only for intentionally offline registry work.
- An offline edit must not accidentally activate a live server. If the deployed
  contract cannot guarantee that, stop and escalate rather than guess.
- `add` and `remove` can save the file before discovering that activation is
  unavailable. Verify the target first.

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
