# Native Skill release operations

This guide describes how the gpt-repo-mcp Skill is packaged, reviewed,
published, and installed. The Skill is versioned and released with the server
on the repository's vX.Y.Z tags. It never has an independent release lifecycle.

## 1. Package and authority

The portable package lives at `plugins/gpt-repo-mcp/`. It contains one skill
with progressive references and no executable administrative code. The production
marketplace catalogs are `.agents/plugins/marketplace.json` for OpenAI/Codex and
`.claude-plugin/marketplace.json` for Claude. Both track the repository's
`main` branch. Each plugin entry selects an immutable native release tag.

The catalog source and the plugin source serve different purposes. `main`
carries reviewed catalog changes, while each plugin entry pins an immutable tag.
Keep the marketplace source on `main` so it can receive reviewed catalog
promotions. Do not submit the package to a public marketplace.

## 2. Catalog sources and promotion

The production catalog uses the stable marketplace identity
`danielbyon-gpt-repo-mcp`. The production catalog stays empty until a first
native release is ready for promotion. Initial promotion adds one
`gpt-repo-mcp` entry pinned to the first immutable release tag.

Later release promotions require reviewed source, applicable automated checks,
verification of the published revision, and a reviewed catalog change. Reuse
established host evidence under section 3. Repeat live checks only for an
affected integration.

### 2a. Native release controller

Routine preparation, publication, and catalog promotion use the controller in
`.github/workflows/native-skill-release-controller.yml`. The Owner starts an
operation by dispatching that workflow from protected `main` and selecting the
operation, exact final SemVer, and either `main` or an explicitly selected
integrated branch or full commit SHA. Only the Owner's original dispatch is
accepted. The controller rejects reruns and execution from another ref.

Before writing, the controller verifies current `main`, the active strict
ruleset and required checks, absence of bypass actors, read-only Actions token
defaults, immutable-release availability, and the installed App's exact
approved permissions. Its privileged job runs only from the trusted workflow
revision behind the main-restricted `release-administration` environment. The
App can read administration settings, write checks, and write pull requests. It
cannot write repository contents. A job-scoped `GITHUB_TOKEN` with
`contents:write` creates release branches, performs protected PR merges, and
manages native releases. Repository defaults remain read-only. No token bypasses
required protection.

The controller reads the selected Git objects as data. The release commit has
the selected source as its only parent. A bridge with parents
`[candidate, current-main]` updates only the same release metadata files on
current main. The App opens the preparation PR. Read-only PR CI checks the exact
candidate with the current manifest schema, package inventory, Skill validator,
and documentation contract rules. It also runs the existing suites on the
proposed integration. The App records the result on the candidate only after the
bridge CI succeeds. If the base moves, the controller can replace the PR once
while keeping the selected candidate.

The controller rejects duplicate JSON keys in `plugin.json`, `package.json`,
and `package-lock.json`. It stops instead of choosing a version by parser order.

#### Source acceptance and compatibility

Select an integration on the first-parent history of main. The reviewed head must
contain the base and match the merged tree. For substantive work, verify the
Owner merge and the Orchestrator's acceptance through the machine-readable
`Accepted integration:` line in the READY comment. Mechanical merges inherit
the last substantive acceptance.

For compatibility, compare distribution contracts while ignoring version pins
and ordinary Skill prose. The initial release transition establishes the
compatibility baseline through Owner-authored evidence bound to the exact
candidate or published tag. The controller never synthesizes a baseline for this
repository.

#### Publication and promotion

Before opening the catalog PR, the App records the exact release ID, tag,
target, preparation PR and check, catalog head, and publication route in a Check
Run on that head. Required CI independently reads that record and checks the
original Owner dispatch and App publication authorization. The controller
repeats this check before integration and seals the verified identities in the
merge record.

The requested version must be an unused final SemVer above the source, current
main, existing final tags and releases, and the current catalog tag. Release
notes come from GitHub's native generator using the highest applicable final
SemVer tag on the selected source history. `.github/release.yml` excludes the
mechanical administration labels.

For `draft`, the workflow creates a native draft against the exact candidate and
stops. For `publish`, the workflow publishes that draft, then uses the shared
verifier to require the exact release ID, tag, target, a final non-prerelease
SemVer, GitHub's immutable flag, no custom assets, a complete preparation record,
and a successful native release attestation. GitHub suppresses a new release-event
workflow when the controller uses `GITHUB_TOKEN`, so the same trusted job calls
the verifier and promotion path directly after publication.

Promotion changes only `.agents/plugins/marketplace.json`.
`.claude-plugin/marketplace.json` remains byte-for-byte unchanged. The
controller opens a catalog PR, waits for the same required checks, and
immediately rechecks the release, attestation, source ancestry, current catalog
tag, exact PR head, base revision, and strict protection before merging. Required
catalog CI rejects SemVer downgrades, disconnected targets, and tags without a
matching immutable release, durable preparation record, and verified attestation.

#### Attestation availability

The controller runs `gh release verify <tag> --repo <repository> --format json`
immediately after publication. Only the initial verification gate may retry.
Promotion still requires successful native `gh release verify` and the
independent identity, preparation, protection, and catalog checks.

#### Emergency compatibility hold

Leave `RELEASE_COMPATIBILITY_HOLD` unset when no contradictory host evidence is
outstanding. If a contradiction remains unresolved, set it to a reference that
lets the Owner locate that evidence. The controller checks only whether the
value is nonempty; it does not interpret or validate the reference. The value is
not a boolean: `false` keeps the hold active.

An active hold stops catalog verification and promotion. Changing the variable
does not start a release, provide qualification evidence, or authorize
publication. When the variable is unset, it adds no release prerequisite;
ordinary source review, applicable CI, native release checks, and Owner
authorization still apply. After the contradiction has been reviewed and
resolved, the Owner can clear the value through the existing authorized
repository-variable process.

A workflow keeps the repository-variable value it received when the run started;
changing the variable does not update an active job. Before relying on a new
hold value, inspect any in-flight release or promotion and stop it through the
existing authorized workflow controls.

When an automated `publish` run publishes the release but the hold stops catalog
promotion, resume through the existing `workflow_dispatch` with
`operation=publish`, the same release version, and the original full source SHA
in `source_ref`. Keep the original preparation evidence. The default `main`
source resolves to a different commit and fails the exact publication recovery
check.

When a D17 `reconcile` run stops at the hold, resume with a fresh
Owner-authorized `reconcile` dispatch from trusted `main`. Pass the same
`release_id`, `tag`, `target_sha`, `preparation_pr`, and `check_run_id`. Keep the
D17 route and its original identifiers through recovery.

### 2b. Manual publication and recovery

The Releases UI cannot run controller preflight before the Owner selects Publish
release. Publish the prepared draft, or create a release directly against the
exact qualified candidate if no draft occupies the version. The verifier looks up
the unique App-authored preparation by tag and target, then checks the protected
merge and its evidence. It never rewrites the Owner's notes.

When the relay runs, it has no token, secret, or checkout. The privileged
`workflow_run` controller executes from trusted `main`, checks the relay's
release ID, tag, target, and Owner actor records, then uses the same publication
verifier as the automated route. Recovery for a missing relay delivery uses a
fresh Owner-authorized `reconcile` dispatch from trusted `main` with the exact
`release_id`, `tag`, `target_sha`, `preparation_pr`, and `check_run_id`.

Both routes use `gh release verify <tag>` and GitHub's release integrity
procedure. A failed identity, immutable flag, attestation, preparation, CI, or
forward-source check stops promotion. Do not substitute a custom signature, tag
ruleset, bypass, or artifact verifier. Publication and catalog promotion do not
install or activate a Skill.

Two recovery states are intentionally unsupported and fail closed rather than
granting new authority. A draft that already carries a publication authorization
but has not been published cannot be recovered by an automated `publish` retry;
the Owner must resolve that draft through an authorized publication path first.
A release published manually from the current `main`, where the selected source
and the protected base are the same commit, is outside the `reconcile` route;
the controller rejects it as not applicable. In both cases the safe action is to
stop, preserve the existing evidence, and have the Owner complete the publication
through the supported route. Do not move a tag, overwrite a draft, or widen the
App permissions to force recovery.

## 3. Routine release validation and evidence reuse

Existing host compatibility evidence remains applicable across releases unless a
change affects package discovery, installation, source selection, or another
relevant host integration contract, or concrete evidence contradicts it. Routine
releases rely on reviewed source, applicable automated checks, and verification
that the published tag and catalog reference the intended tested revision. Repeat
live checks only for the affected integration.

| Change | Required verification |
| --- | --- |
| Skill wording, process instructions, examples, or policy content | PR review and applicable automated tests. |
| Version bump and corresponding release references | Automated consistency checks and verification of the published revision. |
| Catalog advancement using the same source format, repository, package path, and host mechanism | Validate the referenced release and catalog metadata. |
| Package location, manifest format, discovery metadata, installation instructions, source selection, or another relevant host-contract change | A focused live check on affected paths. |
| New supported host or installation path | Initial compatibility check for that path. |
| Observed installation or update failure or documented breaking host change | Investigate and repeat the affected check. |

For a routine release:

1. Complete independent review, direct Orchestrator source and test inspection,
   required CI, and Owner authorization to merge the implementation into `main`.
2. Assess whether the changes affect a host integration contract. Reuse accepted
   compatibility evidence when it remains applicable.
3. Directly dispatch the trusted controller from protected `main` with the exact
   version and selected integrated source.
4. Confirm the native workflow summary and PR and release records bind the
   published tag, candidate, source, passing CI, App Check Run, Owner dispatch,
   and catalog PR to the intended revision.
5. If step 2 identifies an affected or new integration, complete the focused
   check in section 3a before promotion.
6. Keep activation under separate Owner control. A successful publication and
   automated catalog promotion do not install or activate the plugin.

### 3a. Focused host compatibility checks

Complete the initial qualification on each host in the approved scope that has a
documented isolated loading path. Record the observed result and its limits.
Reuse that evidence for later routine releases while the relevant integration
contract remains unchanged and no concrete evidence contradicts it.

## 4. Native update observation

Observe the first genuine native update during normal authorized use. Until then,
record the observation as nonblocking. Distinguish automatic updating from
explicit refresh and manual replacement. Investigate actual failures and preserve
Owner authorization and unsupported-host limits.

## 5. Operator installation and migration

Successful release qualification does not install or activate this Skill.
Publication does not install or activate Skills. Users manage released Skills
through documented host controls.

### ChatGPT Workspace

Install from the repository-root marketplace manifest at
`.agents/plugins/marketplace.json`. Leave **Path** empty. ChatGPT resolves the
repository-root marketplace manifest automatically. Select the qualified release
tag for the version you want.

### Codex CLI and Desktop

Install the `gpt-repo-mcp` plugin from the `danielbyon-gpt-repo-mcp` catalog.
Select the immutable release tag. Refresh and removal follow the host's documented
plugin controls.

### Claude Code

Claude Code distribution is not yet qualified. The Claude catalog ships empty
pending qualification. Do not claim support for this host until a focused check
passes.

### Grok Build

Grok Build distribution is not yet qualified. Its marketplace distribution and
automatic updates remain unqualified. Do not claim support for this host until a
focused check passes.

### Owner-controlled migration from standalone Skills

If a standalone gpt-repo-mcp Skill was previously installed, remove it before
installing the plugin. The plugin is the canonical distribution. Do not maintain
two copies.

## 6. Historical records and retired tooling

Historical release records and any retired tooling are preserved as-is. Do not
rewrite historical evidence to match current packaging.
