# Maintaining GPT Repo MCP

## Review Skill impact in the same change

When a change affects architecture, module ownership, public MCP tools or
schemas, CLI behavior, configuration sources, policy, permissions, activation
or recovery, review the [operational Skill](plugins/gpt-repo-mcp/skills/gpt-repo-mcp/SKILL.md)
and its references. Record the affected user steps in the PR. If the steps
change, update the Skill, references and contract tests together. If they
stay the same, explain why in the review.

For example, a renamed CLI flag needs updated examples and checker fixtures.
Moving a module behind an unchanged tool schema may need only a short review
note explaining why the invocation, permissions and result are unchanged.

Run `npm run check:skill-consistency` for CLI and tool references, package
structure, version markers and catalog metadata. Reviewers still need to
check what the instructions tell users to do. Keep the server documentation
and live schemas authoritative. Avoid copying the tool inventory or adding
executable administration wrappers to the Skill.

## Versioning

The private server package and Skill share one version. Keep release notes
and changesets together with the changes they describe. Review the
[version checks](docs/skill-releases.md) and [release checklist](docs/RELEASE_CHECKLIST.md)
before changing the release tools. Leave both catalogs empty until promotion
has separate approval.
