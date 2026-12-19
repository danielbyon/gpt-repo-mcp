# Release Checklist

This checklist is for maintainers preparing a public GitHub release or npm
package from GPT Repo MCP.

## Release Content

- Confirm the version and release date are correct in `package.json` and
  `CHANGELOG.md`.
- Confirm the migration guide describes any breaking tool, configuration, or
  workflow changes.
- Confirm README installation, connection, and first-use instructions still
  match the released behavior.
- Confirm the migration guide explains final-component symlink and reparse
  point rejection and the automatic activation behavior of `add` and `remove`.
- Record the exact Windows OS builds and local NTFS environments that passed
  publisher qualification. Treat those results as empirical qualification for
  those environments only.
- Confirm user-facing capability, security, tool, and write-workflow guides are
  current.
- Confirm the release contains no local configuration, runtime state, generated
  output, credentials, active tunnel URLs, or machine-specific paths.

## Verification

Confirm that the release build and smoke-test commands use Node.js 26 LTS and
its bundled npm. Record both versions for the release candidate.

Run [the required verification](QUALITY.md#required-verification) from a clean checkout, then run the release checks:

```bash
npm audit --omit=dev
npm pack --dry-run
```

Review any full-audit development advisory against
[Dependency security](DEPENDENCY_SECURITY.md). Do not use
`npm audit fix --force` as a release shortcut.

## Security And Safety

- Confirm no new production dependency advisory is unresolved.
- Confirm dependency licenses remain compatible with the project license.
- Confirm the secret scan reports no credentials, private keys, tokens, or
  sensitive personal information.
- Confirm the server still binds locally by default.
- Confirm mutating tools remain opt-in and path-scoped.
- Confirm validation still uses approved profiles rather than arbitrary
  commands.
- Confirm no tool can push, merge, deploy, reset, stash, rewrite history, or
  execute arbitrary shell commands.

## Documentation

- Read the GitHub-rendered README from the perspective of a first-time user.
- Check all local documentation links.
- Confirm technical contributor guides describe current architecture rather
  than historical implementation work.
- Confirm examples contain placeholders, not real repository paths, email
  addresses, connector ids, or tunnel values.

## GitHub Release

- Use a concise title and release notes based on `CHANGELOG.md`.
- Explain user-visible improvements and migration steps before implementation
  details.
- Use the native release controller on `main` for shared server and Skill
  releases. Follow `docs/skill-releases.md` for its draft, publish, recovery, and
  catalog-promotion steps.
- Do not create or move version tags. For manual publication through the
  Releases UI, the Owner may publish only the exact prepared, qualified
  candidate described in `docs/skill-releases.md` §2b: its existing draft, or
  that exact candidate if no draft exists. Keep its tag, target, and preparation
  record intact. The automated controller `publish` operation verifies
  publication in its trusted job; the relay handles manual UI publication.
- Verify the public tag, release, catalog, README links, and install instructions
  after publication verification and any required catalog promotion succeed. A
  `draft` operation prepares a draft; it does not publish the release.

## npm Publication

- Treat npm publication as a separate explicit decision.
- Verify package name, version, license, repository metadata, files, and
  executable entries in the `npm pack --dry-run` output.
- On Windows after the production build, run `npm run verify:package-archive` to
  inspect an actual archive and confirm the helper and runtime file inventory.
- On each supported build host, run `npm run test:configuration-publisher` and
  `npm run verify:package-archive`. Confirm the archive contains the host and
  Node architecture publisher binary and no test helper.
- Confirm the package privacy setting is intentional before publishing.
- Install the packed archive in a temporary directory and verify the CLI,
  build output, and server health check.
