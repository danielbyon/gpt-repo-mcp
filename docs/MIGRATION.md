# Migrating from 0.1.x to 0.2.0

Version 0.2.0 expands the public capability set and removes five overlapping
tool names. Existing repository configuration remains supported, but unknown
configuration fields are now rejected.

## Upgrade the server runtime to Node.js 26

GPT Repo MCP's server and development tools require Node.js 26.x. A managed
repository can still select a different exact Node version for validation.

1. Identify the launcher, service account, working directory, config path, and
   connector profile. Keep the previous installation and launch settings
   available for rollback.
2. Stage Node.js 26 LTS for the host OS and architecture. Configure the launcher
   so both Node and npm resolve to that installation. Confirm the versions in
   the launch environment.
3. For a source installation, run `npm ci --engine-strict`, then `npm run build`.
   Install the platform tools listed in [Setup](SETUP.md) before building the
   native helpers. For a package installation, use a verified archive built
   for the host OS and architecture.
4. Run the CLI config check and smoke-test a disposable instance on loopback.
   During the deployment window, the service owner switches the launcher and
   verifies `/health`, MCP initialization, and a read-only tool call through the
   configured connection. Check local administration if the deployment uses it.
5. If verification fails, restore the previous launcher and installation, then
   repeat the health and MCP checks.

## Before upgrading

1. Keep a copy of your current `config.local.json`.
2. Select Node 26 for the updated checkout and run `npm ci --engine-strict`.
3. Run `npm run build`.
4. Run `npm run check:config` and remove any unsupported configuration fields
   it reports.
5. Refresh the GPT Repo MCP connector in ChatGPT so it receives the current
   tool schemas.

The normal `npm run connect`, `npm run connect:secure`, repository ids,
read/write/ship modes, and `gpt-repo`/`connect-gpt` binaries remain supported.

## Configuration paths

The config editor now rejects a final-component symbolic link on POSIX and a
final-component reparse point on Windows. Earlier versions could read through
such a path and then replace the link itself, which left the target unchanged.
Update `--config`, `GPT_REPO_CONFIG`, or `REPO_READER_CONFIG` to name the config
file directly before using `add` or `remove`. Parent-directory links still
resolve normally, and missing parent directories are created.

## Add and remove activation

`add` and `remove` now request a reload after the config is saved. When no
matching server is reachable, the save still succeeds and the CLI prints a
manual reload or restart command. If several servers use the same source,
specify `--instance <PID>` to select one. See [Setup](SETUP.md#reload-configuration)
for the recovery steps and [Configuration publication](CONFIGURATION_PUBLICATION.md)
for persistence outcomes.

## Tool-name changes

| 0.1.x tool | 0.2.0 replacement |
| --- | --- |
| `repo_git_stage` | `repo_write_stage` |
| `repo_git_unstage` | `repo_write_unstage` |
| `repo_git_commit` | `repo_write_commit` |
| `repo_next_action` | `repo_current_work_session` when resuming; `repo_change_plan` for an explicit goal; `repo_git_review` or `repo_ship_review` for readiness |
| `repo_plan_review` | `repo_git_review` for current Git state; `repo_semantic_review` for focused semantic risks |

The canonical write-prefixed Git tools preserve the same bounded local
stage/unstage/commit responsibilities. No tool pushes, pulls, deploys, or runs
arbitrary shell commands.

## New optional capabilities

The direct workflow does not require every new tool. Continue to use the normal
path:

1. inspect with the bounded read tools;
2. edit with `repo_write_file` or `repo_write_changes`;
3. validate with `repo_validate`;
4. review with `repo_git_review` or `repo_ship_review`; and
5. use the exact reviewed local commit or recovery payload.

Context maps, symbol/code indexing, patchsets, work sessions, delegation,
operation ledgers, failure diagnosis, and standalone semantic review are
specialist capabilities to use only when the task benefits from them.

## Intentionally not included

The OSS server supports delegation artifacts and review, but it does not
execute implementation agents, load provider integrations, schedule external
work, or ship project-specific development utilities. External execution
remains a separate user-owned integration.
