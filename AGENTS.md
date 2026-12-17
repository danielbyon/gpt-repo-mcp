# AGENTS.md — danielbyon/gpt-repo-mcp

Repository-wide maintenance requirements for agents and maintainers.

## Skill impact assessment

Every change that touches architecture, module responsibilities, public MCP
tool names or schemas, connect-gpt commands, flags, or behavior, configuration
source selection, policy modes, the permission model, activation or hot-reload
behavior, or administrative recovery contracts must assess the first-party
skill at plugins/gpt-repo-mcp/ within the same change.

If the change affects the skill, update the affected skill instructions,
references, and contract tests in the same pull request. If it does not, state
that assessment in the pull request description. No separate record schema is
needed.

Reviewers validate the assessment against the diff. A missing, vacuous, or
incorrect assessment is a review finding. The existence of an assessment alone
does not make a change acceptable.

## Automated consistency checks

npm run check:skill-consistency validates skill structure, reference
resolution, MCP tool names, CLI references, and manifest versions against the
shipped contract. It runs in CI. A failure means the skill or the contract
moved. Resolve both in the same change.

The check distinguishes four cases. A broken machine-verifiable reference fails
automatically. A potentially relevant contract change requires an explicit
impact assessment in the pull request. A semantic architecture or ownership
change is verified by the reviewer. A mechanical release metadata update is
enforced by the dedicated release metadata contract.

Adding an unrelated MCP tool triggers the assessment requirement. It does not
require changing skill instructions.

## Boundaries

The skill is operational guidance that uses existing CLI commands and MCP
tools. It never gains executable administrative wrappers, and it never carries
Development Process lifecycle policy. Genuine server capability gaps are filed
as separate issues, not patched into skill instructions.

## Release coupling

The skill is versioned and released with the server on the repository's
vX.Y.Z tags. Never publish or bump the skill on an independent lifecycle.
See docs/skill-releases.md and docs/RELEASE_CHECKLIST.md.
