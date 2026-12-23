# Shared server and Skill version

The private `gpt-repo-mcp` package and [operational Skill](../plugins/gpt-repo-mcp/skills/gpt-repo-mcp/SKILL.md)
share one final SemVer. The initial Skill marker carries an unreleased
annotation. A matching server version alone says nothing about availability.

## Ordinary changes

Keep the root package, both root lockfile versions, plugin manifest and
Skill marker aligned. Describe a planned release in a Markdown changeset
under `.changeset/` with the root package name, a patch, minor or major
bump and a summary. Leave the version fields alone in ordinary PRs.

Run the read-only checks with Node 26 and the locked dependencies. Changesets
needs the local `main` branch and its history. PR validation binds that branch
to the event base without switching the tested checkout.

```sh
npm run check:release-version
npm run check:changeset-release
npm run check:skill-consistency
npm run test:release-tools
python3 -B -m unittest discover -s tests -p test_native_plugin.py
```

The Python checks use PyYAML 6.0.3 and jsonschema 4.25.1. The release-tool
tests create disposable Git repositories and use the pinned Changesets CLI.
They make no network requests.

## Reviewing a version change

`npm run version-packages` writes files. Use only a disposable clean checkout
of the exact protected base. Discard it on failure. The generator first
validates the original package, lock, plugin, Skill and pending plan. It
runs Changesets to consume the entries and generate the package version
and changelog, then updates both lock versions, the plugin and the single
Skill marker. An existing or newer final tag in that checkout stops generation.

CI reserves version changes for a same-repository `changeset-release/main`
PR authored by GitHub Actions. It regenerates the expected tree in a
detached checkout of the protected first parent before installing PR
dependencies. Both the actual PR head and the tested merge must match that
tree. Check the version, notes, consumed files and dependency resolutions.
If the base advances, regenerate from the new base. Keep workflow and
generator edits in ordinary PRs since the PR supplies the CI definition.

## Distribution remains inactive

There is no automated version PR, tag push, GitHub release, npm publication
or catalog promotion in this workflow. Do not backfill a missing release
from an existing package version or treat a local tag as a published release.

Both marketplace catalogs must stay empty. A future promotion requires a
separately reviewed change on protected main pointing to an immutable,
verified shared release tag. Verify the remote tag target, published release,
notes, package contents and applicable host evidence before promotion.
Stop on conflicting history or missing evidence.

Check first use and changes to the ChatGPT Workspace and Codex integration
on supported isolated paths before claiming compatibility. Reuse evidence
only while the relevant host contract stays unchanged and no contrary
evidence exists. Claude Code and Grok Build distribution remain unqualified.
Installation, activation and migration require separate owner authorization.
