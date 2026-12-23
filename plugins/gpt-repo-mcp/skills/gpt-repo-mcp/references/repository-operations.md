# Repository operations

Use the MCP tool surface for inspection and authorized repository work. The
server enforces its own policy, so host approval does not replace server
checks.

## Inspect before acting

Start with the discovery tools.

- `repo_list_roots` lists the approved repositories and their canonical roots.
- `repo_policy_explain` explains the effective read, write, cleanup, and
  operations policy for one repository.

Use these to confirm which roots are actually approved and what each one
permits. Do not assume a root is exposed because it exists on disk.

## Tool groups

The server exposes 46 focused tools. You normally describe the outcome you want
rather than calling tools by name. The groups are:

| Goal | Examples |
| --- | --- |
| Access and policy | `repo_list_roots`, `repo_policy_explain` |
| Understand and plan | `repo_tree`, `repo_search`, `repo_fetch_file`, `repo_read_many`, `repo_project_brief` |
| Edit and continue | `repo_write_file`, `repo_write_changes`, `repo_write_handoff` |
| Validate and review | `repo_validate`, `repo_semantic_review`, `repo_ship_review`, `repo_git_review` |
| Complete or recover | `repo_write_stage_commit`, `repo_write_recover`, `repo_cleanup_paths` |
| Transactional patchsets | `repo_prepare_patchset`, `repo_apply_patchset`, `repo_review_patchset`, `repo_rollback_patchset` |
| External-agent coordination | `repo_prepare_codex_task`, `repo_write_codex_task`, `repo_agent_runs` |

Read-only tools stay available regardless of write or operations opt-in.
Repository mutations enforce repository policy and default to disabled. `repo_code_index`
uses its configured provider and does not require repository write or operations
opt-in. Starting an index still requires explicit user approval.

## Boundaries

- Never use repository write tools as a substitute for manipulating the backing
  registry. The registry is configuration, not repository content.
- No tool provides arbitrary shell execution, unrestricted filesystem access,
  automatic push, automatic deployment, force operations, or branch management.
- Respect the server's path sandbox, secret detection, default excludes, and
  nested-repository boundaries.

## Schema authority

Inspect live schemas through the connected server rather than copying tool
descriptions into your own instructions. The canonical tool list and schemas
live in the server, and this Skill links to them instead of duplicating them.
