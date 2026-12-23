# AGENTS.md — danielbyon/gpt-repo-mcp

Repository-wide maintenance requirements for agents and maintainers.

## Skill impact

For every change to architecture, module responsibilities, public MCP tool
names or schemas, connect-gpt commands, configuration, source selection, policy
modes, permissions, activation, hot-reload, or administrative recovery, record
in the PR review whether the first-party Skill at `plugins/gpt-repo-mcp/` needs
an update and why. When it does, update the Skill, its references, and contract
tests in the same change. When it does not, record that assessment and its
rationale.

## Automated consistency checks

npm run check:skill-consistency validates machine-checkable Skill structure,
references, MCP tool names, CLI references, manifest versions, catalog tags,
and package inventory. It runs in CI. A failure means the Skill or the checked
contract moved; resolve both in the same change.

The check does not assess semantic impact or route human review. The PR review
assesses whether a change affects the Skill contract and records the result. A
semantic architecture or ownership change requires independent review. The
dedicated release metadata contract checks mechanical release metadata.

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
