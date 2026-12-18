# AGENTS.md — danielbyon/gpt-repo-mcp

Repository-wide maintenance requirements for agents and maintainers.

## Skill impact

When a change affects architecture, module responsibilities, public MCP tool
names or schemas, connect-gpt commands, configuration, source selection, policy
modes, permissions, activation, hot-reload, or administrative recovery, consider
whether the first-party skill at plugins/gpt-repo-mcp/ also needs an update.

When the skill is affected, update its instructions, references, and contract
tests in the same change.

## Automated consistency checks

npm run check:skill-consistency validates skill structure, reference
resolution, MCP tool names, CLI references, and manifest versions against the
shipped contract. It runs in CI. A failure means the skill or the contract
moved. Resolve both in the same change.

The check distinguishes four cases. A broken machine-verifiable reference fails
automatically. A potentially relevant contract change requires an explicit
review against the Skill contract. A semantic architecture or ownership change
is verified by the reviewer. A mechanical release metadata update is enforced
by the dedicated release metadata contract.

Adding an unrelated MCP tool requires no Skill change unless it affects the
shipped contract.

## Boundaries

The skill is operational guidance that uses existing CLI commands and MCP
tools. It never gains executable administrative wrappers, and it never carries
Development Process lifecycle policy. Genuine server capability gaps are filed
as separate issues, not patched into skill instructions.

## Release coupling

The skill is versioned and released with the server on the repository's
vX.Y.Z tags. Never publish or bump the skill on an independent lifecycle.
See docs/skill-releases.md and docs/RELEASE_CHECKLIST.md.
