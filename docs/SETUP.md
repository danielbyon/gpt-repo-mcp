# Setup

This guide gets a local GPT Repo MCP (`gpt-repo-mcp`) server configured for approved repositories. For ChatGPT Developer Mode connection steps, see [CHATGPT_CONNECT.md](CHATGPT_CONNECT.md). For tunnel choices, see [CONNECTION_OPTIONS.md](CONNECTION_OPTIONS.md).

## Requirements

- Node.js 26 LTS (26.x) with its bundled npm. Check `node --version` and
  `npm --version` in the shell or service account that launches GPT Repo MCP.
  See [Migration](MIGRATION.md#upgrade-the-server-runtime-to-nodejs-26) for
  an existing installation.
- npm
- git
- On Windows, Visual Studio C++ build tools for the installed Node architecture
- ngrok for the built-in `npm run connect` convenience tunnel, or another HTTPS tunnel for manual setup
- ChatGPT account with Developer Mode access

ChatGPT cannot call `localhost` directly. The fastest OSS setup is `npm run connect`, which starts the local MCP server, starts or reuses ngrok, and prints a temporary public HTTPS URL ending in `/t/<random-token>/mcp`.

## Install ngrok from zero

Use this section if you have never installed or used ngrok before. GPT Repo MCP uses the ngrok Agent CLI to expose your local MCP server on a temporary HTTPS URL for ChatGPT.

### 1. Create an ngrok account

Create a free ngrok account in the ngrok dashboard. After signing in, open the dashboard setup page. The dashboard shows a one-time account connection command for your machine.

### 2. Install the ngrok Agent CLI

macOS with Homebrew:

```bash
brew install ngrok
```

Debian/Ubuntu Linux:

```bash
curl -sSL https://ngrok-agent.s3.amazonaws.com/ngrok.asc \
  | sudo tee /etc/apt/trusted.gpg.d/ngrok.asc >/dev/null \
  && echo "deb https://ngrok-agent.s3.amazonaws.com buster main" \
  | sudo tee /etc/apt/sources.list.d/ngrok.list \
  && sudo apt update \
  && sudo apt install ngrok
```

Windows:

Install ngrok from the Microsoft Store or from the ngrok download page, then open PowerShell or Terminal.

### 3. Verify ngrok is installed

Run `ngrok help`. If this prints ngrok help text, the CLI is available on your PATH.

### 4. Connect ngrok to your account

Copy the account connection command from your ngrok dashboard and run it once in your terminal. Do not commit the account value from that command to this repo or paste it into ChatGPT.

### 5. Use ngrok through GPT Repo MCP

After ngrok is installed and connected to your account, use the normal quickstart: `npm run connect`.

`npm run connect` starts the local MCP server on port `8787`, starts or reuses ngrok, and prints the ChatGPT connector URL ending in `/t/<random-token>/mcp`. You do not need to run `ngrok http 8787` yourself unless you are following the manual tunnel flow.

## Install

```bash
git clone https://github.com/CAHN91/gpt-repo-mcp.git
cd gpt-repo-mcp
npm install
```

## Build

Run `npm run build`. Before a release or packaged deployment, run
`npm run verify:dist` to rebuild, start the real `dist/server.js` artifact,
and verify its `/health` endpoint.

## Create Local Config

Run `cp config.example.json config.local.json`. This creates a valid empty local config with no approved repositories. `config.local.json` is ignored by git and should stay uncommitted.

## Reload Configuration

The registry writer queues `add` and `remove` and activates confirmed saves.
Use targeted `config:status` to identify the writer. A reader can reload
the saved registry with `config:reload`. Coordinate manual changes with
the owner before editing.

```bash
WRITER_PID=24190
INTENDED_PID="$WRITER_PID"

npm run add -- /path/to/repo --id example --mode read --config "$REGISTRY" --instance "$WRITER_PID"
npm run remove -- example --config "$REGISTRY" --instance "$WRITER_PID"
npm run config:status -- --config "$REGISTRY" --instance "$WRITER_PID"
npm run config:reload -- --config "$REGISTRY" --instance "$INTENDED_PID"
npm run config:status -- --config "$REGISTRY" --instance "$INTENDED_PID"
```

`WRITER_PID` selects the server that owns registry edits. `INTENDED_PID`
selects the server used by the established MCP connection. When one server
fills both roles, leave `INTENDED_PID` set to `WRITER_PID`. For separate
writer and reader servers, set each variable to its server's PID. `REGISTRY`
is their shared absolute configuration path. Supply `--instance` for each
targeted operation. The PID and normalized configuration source must match.

The CLI selects its file in this order, using its own working directory for
relative source paths.

1. `--config`
2. `GPT_REPO_CONFIG`
3. `REPO_READER_CONFIG`
4. `./config.local.json`

The server selects its source from its launch environment. It resolves both
a relative source path and relative `repos[].root` values against its startup
working directory. A registry in another directory does not change that base.
Run an offline check from the server's working directory when checking a
registry with relative roots, or use absolute roots. A relative path passed
to `add` starts from the CLI's directory and is stored as an absolute root.

`npm run mcp` sets `GPT_REPO_CONFIG=./config.local.json`. A server launched
without either configuration variable starts with an empty registry and no
bound file. It cannot apply a file-backed reload.

Use the CLI result to decide how to recover.

| Activation result | Action |
| --- | --- |
| Accepted | Check the server PID, generation, and accepted fingerprint. Use the established MCP session to verify the expected registration or capability. |
| Several matching instances | Untargeted edits go to the writer. Select each reader by PID to check or reload its revision. |
| Exclusive offline save | Activation is unconfirmed. Use the printed reload command when the intended endpoint is reachable. |
| Discovery failed, wrong PID, reader PID or ownership unavailable | The CLI stops before saving. Confirm the writer and source before editing. |
| Rejected | This attempt did not publish a revision. Inspect the rejection, correct and check the saved file, then run targeted reload. |
| Indeterminate | The server may have accepted the edit. Run targeted `config:status`, compare the accepted and saved fingerprints, and verify the active behavior before deciding whether to reload. |

An unavailable IPC endpoint leaves MCP tools operating against the current
revision. A failed or unconfirmed removal or permission downgrade can leave
the previous authority active. Even a confirmed change applies only to new
invocations. Previously admitted calls and accepted background jobs can
continue under the root, permissions, and limits they captured.

Activation keeps the existing service and MCP sessions running. If settings
are pending restart or the intended endpoint requires a restart, the server
owner handles that lifecycle action. See [publication and recovery](CONFIGURATION_PUBLICATION.md#activation-and-recovery)
for persistence outcomes and recovery command details.

## Configuration Status

Check the accepted configuration and the state currently used by a running
server without reloading it:

```bash
npm run config:status
npm run config:status -- --config "$REGISTRY" --instance "$INTENDED_PID"
```

Status reports the accepted configuration fingerprint, the saved file's latest
read and validation result, the active repository revision, restart-only field
names, and the last admitted reload outcome. Compare the initialized and
pending restart fields to see which accepted settings still need an
owner-controlled restart. Status shows field names and omits their values.
If the saved file cannot be read, parsed, or validated, status still prints
the active runtime state and returns a failure code.

With the default config selection, status can match servers bound to
`./config.local.json` and servers intentionally started without a config file.
If several eligible servers are live, use `--instance <PID>`. An explicit
`--config` path or config environment variable requires an exact source match;
the PID only narrows the eligible servers. A server whose source cannot be
compared is not treated as intentionally unconfigured.

Connections and probes use a two-second deadline. Status and reload responses
have a 30-second deadline. A status timeout means no verified snapshot was
received; it does not establish that the server stopped.

## Add A Repository

```bash
npm run add -- /path/to/your/repo
```

The CLI adds the first approved local repository root to the empty `config.local.json`. It prompts for a permission mode when stdin is interactive: `read`, `write`, or `ship`. Non-interactive runs default to read mode.

The config publisher rejects a final-component symbolic link on POSIX and a
reparse point on Windows. Point the selected config path directly at its file.
Parent directories still resolve normally, and the CLI creates missing config
parent directories. See [Migration](MIGRATION.md#configuration-paths) for the
upgrade steps and the [publication guide](CONFIGURATION_PUBLICATION.md) for the
platform boundary.

Use explicit mode flags when you want predictable setup:

```bash
npm run add -- /path/to/your/repo --mode read
npm run add -- /path/to/your/repo --mode write
npm run add -- /path/to/your/repo --mode ship
```

- `read`: read-only tools.
- `write`: read tools plus broad repo-local writes guarded by hard denied paths, secret checks, path sandboxing, and size limits.
- `ship`: write mode plus local validation, git stage, commit, recover, and cleanup operations.

No mode enables push, pull, reset, checkout, switch, rebase, merge, stash, clean, force, branch deletion, caller-controlled shell text, or general-purpose commands. Fixed, allowlisted validation profiles may run repository-defined targets, scripts, or recipes; use them only with trusted repository contents.

Permission mode summary:

| Mode | Effect |
| --- | --- |
| `read` | Read-only repository tools; writes and local operations stay disabled. |
| `write` | Read tools plus broad repo-local writes guarded by hard denied paths, secret checks, path sandboxing, and size limits. |
| `ship` | Same write policy as `write`, plus local validation, stage, commit, recover, and cleanup operations. |

## Register a Task Worktree

Register a worktree only after creating it explicitly. Give it a distinct `repo_id`
and use its canonical absolute root so it remains separate from the primary checkout:

```bash
git worktree add -b feature/review /worktrees/repo-review
TASK_ROOT="$(cd "$(git -C /worktrees/repo-review rev-parse --show-toplevel)" && pwd -P)"
REGISTRY="/absolute/path/to/intended-server-config.json"
WRITER_PID=24190
INTENDED_PID="$WRITER_PID"
```

`TASK_ROOT` is the physical, canonical root; `gpt-repo add` checks and stores
that absolute path.

Give this task worktree a `repo_id` that is distinct from every other
registration, even when another registration points into the same repository.

`WRITER_PID` selects the server that owns registry edits. `INTENDED_PID`
selects the server used by the established MCP connection. The example
initializes both roles to one server. If a reader serves the MCP connection,
set `INTENDED_PID` to that reader's PID. Confirm each PID and its `Source`
with targeted status. The example path and PIDs are illustrative.
Rehearse with a disposable registry and isolated servers. The owner controls
any live MCP instance.

```bash
npm run config:status -- --instance "$INTENDED_PID" --config "$REGISTRY"
npm run config:status -- --instance "$WRITER_PID" --config "$REGISTRY"
npm run check:config -- --config "$REGISTRY"
npm run add -- "$TASK_ROOT" --id repo-review --mode read --config "$REGISTRY" --instance "$WRITER_PID"
```

Use `--instance` to choose the writer when required. Choose the least permission
authorized for the work, normally `read`; use `write` or `ship` only when that
broader access has been explicitly approved. `check:config` validates the saved
document offline and does not activate it.

Confirm the saved fingerprint from the writer. If the intended server is a
different reader, reload that PID after the writer accepts the add:

```bash
npm run config:reload -- --instance "$INTENDED_PID" --config "$REGISTRY"
npm run config:status -- --instance "$INTENDED_PID" --config "$REGISTRY"
```

Then confirm the intended server's accepted fingerprint matches the saved
fingerprint in targeted status. Verify the exact `repo_id` and canonical root
through `repo_list_roots` on the established MCP connection. When one server
fills both roles, `INTENDED_PID` and `WRITER_PID` have the same value.

## List Repositories

Run `npm run list`. Use the listed `repo_id` in prompts such as:

```text
Use GPT Repo MCP. Give me a project brief for <repo_id>.
```

## Remove A Repository

Leave the worktree directory in place while you remove its registration.
Coordinate with the server owner and anyone else who can edit the registry,
activate configuration, or move or replace the worktree. Keep other
registry edits and activations paused from the precheck through the
registration edit, and again from the final checks through deletion.
Keep worktree moves, removals, and replacements paused from the first
identity check through deletion, including while work drains. If you
cannot arrange that, stop before editing the registry or deleting the
directory.

1. From the primary checkout, record the exact entry in
   `git worktree list --porcelain`, including its branch or detached HEAD,
   and the worktree's Git directory (`git -C "$TASK_ROOT" rev-parse --absolute-git-dir`).
   Confirm the exact `repo_id` and canonical worktree root against the saved
   registry and the intended instance's `repo_list_roots` response. Check the
   server PID and the absolute registry path with targeted `config:status`.
   Stop if either view shows that the ID points to a different root or the
   root is registered under another ID. Resolve the conflict before editing.
   If the registration is already absent from disk, proceed to reconciliation
   without repeating the removal command.

   ```bash
   npm run remove -- repo-review --config "$REGISTRY" --instance "$WRITER_PID"
   ```

2. Confirm that the saved registry lacks the exact ID and root and record
   its fingerprint. Account for every instance that could still serve the
   worktree, including processes that loaded the same file. Reload the
   intended reader by its own PID when it differs from the writer. For each
   instance, verify the accepted fingerprint and active root listing. A
   targeted reload updates only the selected instance. The server owner handles any required restart or reconnection.
3. Wait for admitted requests to return, validation processes and runners
   to exit, and accepted indexing or other background jobs to finish on
   every instance that could have served the root. Confirming active absence
   only establishes that new calls cannot use the registration.
4. Preserve unintegrated work and any required data. Immediately before
   deleting the worktree, resolve its canonical root again and compare the
   Git worktree entry, branch or detached HEAD, and Git directory with what
   you recorded. Keep the directory if the checkout differs or you cannot
   verify that the same worktree stayed in place.
   Record the saved registry's SHA-256, run the offline check, and
   verify that the file still has those bytes and lacks the ID and root.
   For every relevant instance, run targeted status. Require a valid saved
   file and accepted fingerprint that both match the validated SHA-256,
   then recheck active absence. Keep the directory if the file changed
   since validation, the registration returned, activation is uncertain,
   or quiescence is unverified. Reconcile those conditions before cleanup.

   ```bash
   npm run check:config -- --config "$REGISTRY"
   npm run config:status -- --config "$REGISTRY" --instance "$WRITER_PID"
   npm run config:status -- --config "$REGISTRY" --instance "$INTENDED_PID"
   ```

5. Once the checks pass, run `git worktree remove -- "$TASK_ROOT"` from the
   primary checkout.
   Verify the path and Git worktree entry are gone. Remove the exact
   branch with `git branch -d` once it is safe to delete.

Installed or linked packages can use the equivalent
`gpt-repo remove <repo_id> --config <path> --instance <PID>` command.

## Check Config

Run `npm run check:config`.

Configuration objects are strict at every level. Unknown top-level, repository,
write-policy, operations-policy, and limits fields are rejected so a misspelled
permission or limit cannot silently fall back to its default. Correct the
reported key before using `add`, `list`, `check`, `doctor`, or starting the
server.

## Repository-owned validation profiles

A repository can declare canonical allowlisted `make` or `just` targets under its `operations` config. Declared profiles take precedence over npm and pytest detection:

```json
{
  "operations": {
    "enabled": true,
    "validation_enabled": true,
    "validation_profiles": {
      "test": { "runner": "make", "target": "test" },
      "lint": { "runner": "make", "target": "lint" },
      "typecheck": { "runner": "make", "target": "typecheck" },
      "smoke": { "runner": "make", "target": "smoke" },
      "all": { "runner": "make", "target": "verify" }
    }
  }
}
```

A `just`-based repository declares the same profile shape with the `just` runner:

```json
{
  "operations": {
    "enabled": true,
    "validation_enabled": true,
    "validation_profiles": {
      "test": { "runner": "just", "target": "test" },
      "all": { "runner": "just", "target": "verify" }
    }
  }
}
```

Targets are schema-allowlisted and invoked with separate arguments. On Windows, the supervisor resolves Make and Just to native executables and rejects command shims. Repository targets may execute recipes or scripts, including shell commands; the supervisor does not inspect or sandbox them. Output is streamed and only a bounded tail is retained. Existing configs without `validation_profiles` remain valid.

## Rust validation setup

Declare a profile such as `test` or `all` with the `make` or `just` runner and
the repository-owned target that already performs the check. The recipe may
invoke Cargo, but Cargo is not a separate runner. Keep the pin in
`rust-toolchain.toml` aligned with the Makefile or Just recipe. NSCB specifies
Rust `1.98.1` in both its toolchain file and Makefile. The selected Cargo and
Rustc tools must report the pinned version. Missing or inconsistent pins,
unsupported Cargo overrides, and untrusted runner configuration fail before
the recipe runs. Bounded source discovery follows Make includes, Just imports
and modules, and referenced helper files. Those files enter validation
evidence even when Git ignores them; unresolved or ambiguous Just sources fail
closed. Repository-defined settings such as `RUST_TEST_THREADS=1` remain in
effect. When Rustup selects the toolchain, receipts bind its path identity,
reported version, and executable contents. Rustup remains optional when direct
Cargo and Rustc selection satisfies the same pin checks.

## Doctor

Run `npm run doctor`. The doctor command checks config validation, package scripts, ngrok availability, tunnel state, port `8787`, and git status without dumping raw config or secrets. Run it after adding a repository for full green status. Before adding a repository, the empty starter config still validates and doctor may report `WARN config has no repositories`.

## Quickstart: Start MCP And Built-In Tunnel

Use the built-in convenience path first: `npm run connect`.

This starts the local MCP server and tries to use or reuse ngrok. It should print:

```text
ChatGPT MCP URL: https://<ngrok-host>/t/<random-token>/mcp
```

Paste the exact printed URL into ChatGPT Developer Mode connector settings. The random path token is guess-resistance only, not authentication. Anyone with the full URL can reach the endpoint while the tunnel is running. Treat public tunnel URLs as temporary local development endpoints and stop them between sessions.

## Manual Tunnel Setup

Use `npm run mcp` when you want to run the local server yourself and expose port `8787` through your own HTTPS tunnel, reverse proxy, or network setup:

```bash
npm run mcp
```

`npm run mcp` starts only the local MCP server on `127.0.0.1`. It does not start a tunnel and does not generate a public path token by itself.

For a manual public tunnel, start the MCP server with an explicit random public path value. See [CONNECTION_OPTIONS.md](CONNECTION_OPTIONS.md) for the advanced environment-variable form.

Then start a tunnel in another terminal with `ngrok http 8787` or `cloudflared tunnel --url http://localhost:8787`.

Use `https://<public-host>/t/<that-token>/mcp`.

You can also use `npm run tunnel` to start only the bundled ngrok command for local debugging.

## Advanced: OpenAI Secure MCP Tunnel

For a longer-lived or private connector, use OpenAI Secure MCP Tunnel if your workspace supports it. Run `cp .env.example .env`, add your runtime API key, `tunnel-client` binary path, and profile name, then run `npm run connect:secure`. Before starting the tunnel, the launcher verifies MCP initialization and checks that `repo_list_roots` appears in discovery. It then waits for tunnel readiness and a successful control-plane poll.

MCP startup has a `30s` default. Tunnel readiness has a separate `60s` default. Set `MCP_STARTUP_WAIT_TIMEOUT` or `TUNNEL_STARTUP_WAIT_TIMEOUT` to change either timeout. Both accept positive Go durations up to 10 minutes. The profile name in `.env.example` is a convention; create that profile locally or enter a profile you have configured. See [CONNECTION_OPTIONS.md](CONNECTION_OPTIONS.md) for connection details.

## How To Know It Worked

- `npm run connect` prints an HTTPS URL ending in `/t/<random-token>/mcp`.
- Or `npm run connect:secure` starts the local MCP server and `tunnel-client`.
- ChatGPT Developer Mode accepts the connector URL.
- A new ChatGPT conversation can call the connector.
- This prompt returns your configured repos:

```text
Use GPT Repo MCP. Which repositories can you access?
```

## Common Commands

| Command | Purpose |
| --- | --- |
| `npm run build` | Build the MCP server and CLI. |
| `npm run doctor` | Check local setup and tunnel readiness. |
| `npm run connect` | Start the server and try to use or reuse ngrok. |
| `npm run connect:secure` | Start the server and OpenAI Secure MCP Tunnel. |
| `npm run mcp` | Start only the local MCP server. |
| `npm run tunnel` | Start only the ngrok tunnel. |
| `npm run list` | List approved repositories. |
| `npm run add -- <path> [--instance <PID>]` | Add a repository and activate it on the writer. |
| `npm run add -- <path> --mode <mode>` | Add a repository root with explicit `read`, `write`, or `ship` mode. |
| `npm run remove -- <repo_id> [--instance <PID>]` | Remove a repository and activate it on the writer. |
| `npm run check:config` | Validate local config. |
| `npm test -- tests/tool-contracts.test.ts tests/mcp-contract.test.ts` | Run focused MCP contract checks. |

## Opt-In Mutating Tools

The default setup is read-mostly. Mutating tools are disabled by default and should only be enabled for trusted repositories.

Enable them per repo in `config.local.json`:

```json
{
  "repos": [
    {
      "repo_id": "example-repo",
      "writes": {
        "enabled": true
      },
      "operations": {
        "enabled": true,
        "git_stage_enabled": true,
        "git_commit_enabled": true,
        "validation_enabled": true,
        "validation_test_path_globs": ["tests/**", "**/*.test.ts", "**/*.spec.ts"],
        "cleanup_enabled": true
      }
    }
  ]
}
```

Write, validation, git, and cleanup actions are still policy-limited. The ChatGPT host approval UI is the normal confirmation point for mutating tool calls unless you choose to remember approval for the conversation.

Codebase Memory is an optional local add-on rather than a package dependency. To enable graph enrichment, add a global block with the absolute path to an already installed `codebase-memory-mcp` binary:

```json
{
  "code_intelligence": {
    "provider": "codebase_memory",
    "executable": "/absolute/path/to/codebase-memory-mcp",
    "query_timeout_ms": 3000,
    "index_timeout_ms": 1800000
  }
}
```

If an approved repository has no matching index, `repo_symbol_context` returns native evidence with `provider.status: "index_required"`. ChatGPT asks before calling `repo_code_index` with `action: "start"`; index status is then monitored with `action: "status"`.

If a read, write, or cleanup path is unexpectedly blocked, ask ChatGPT to run `repo_policy_explain` with the repo id and path. It explains read/write/cleanup policy decisions and local git operation toggles without reading or mutating files.

## Common Failure Modes

- `config.local.json` is missing: run `cp config.example.json config.local.json`.
- Unknown `repo_id`: run `npm run list`.
- ChatGPT cannot connect through Secure MCP Tunnel: confirm `npm run connect:secure` is still running, refresh connector metadata, and verify the connector uses Tunnel.
- Secure startup reports that the MCP port is occupied: stop the process using the configured `PORT`, or choose an unused port and retry.
- Secure startup rejects a timeout: use a positive Go duration such as `30s` or `1m30s`; values over 10 minutes are rejected.
- ChatGPT cannot connect through a public tunnel: confirm the URL is public HTTPS and exactly matches the current `/t/<token>/mcp` URL.
- Tunnel URL changed: update or refresh the ChatGPT connector.
- Port `8787` is busy: stop the process using it, then rerun `npm run connect`.
- ngrok endpoint already online: `npm run connect` tries to reuse an existing HTTPS tunnel from the local ngrok API.
- Schema mismatch in ChatGPT: refresh connector metadata, then run `npm test -- tests/tool-contracts.test.ts tests/mcp-contract.test.ts`.
- Write disabled: keep the default read-mostly setup, or explicitly enable `writes.enabled` for a trusted repo.
