# Discovery and identity

Establish the target before any live configuration mutation. A source checkout,
a current directory, or a repository name is not sufficient identification.

## What to establish

1. **Host and shell.** Which host you are on, and whether you have host-shell
   access at all. MCP-only agents have no shell; report operator instructions
   instead of attempting shell work.
2. **CLI installation.** Which `connect-gpt` binary or npm script you will
   invoke, and its version. Verify the commands and flags you plan to use
   against `--help`. A source checkout and an installed CLI can differ.
3. **Registry path.** The absolute configuration path the CLI will edit, and
   the path the server reads. Config precedence is `--config`, then
   `GPT_REPO_CONFIG`, then `REPO_READER_CONFIG`, then `./config.local.json`
   resolved against the working directory.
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
