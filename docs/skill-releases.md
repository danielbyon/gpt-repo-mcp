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
ruleset and required checks, the exact source merge's non-bypassed rule-suite
result, read-only Actions token defaults, immutable-release availability, and
the installed App's exact approved permissions. Its privileged job runs only from the trusted workflow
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

Select an integration from main's first-parent history. The reviewed head must
contain the base and have the same tree as the merge commit. The Owner must have
merged that exact head.

For new schema 4 records, the controller reads the effective active rulesets
for `main`. They must require strict current-head checks and a pull request.
The five required contexts are:

- `Node 26.x`
- `Node 26.x / Release candidate validation`
- `Node 26.x / Skill release controller`
- `Windows local IPC and cancellation / Node 26.x`
- `macOS configuration IPC / Node 26.x`

Each context must be bound to GitHub Actions integration ID `15368`. Every
applicable pull-request rule must allow the Owner's merge method. The controller
intersects allowed methods across those rules, so response order does not
change the result. The rulesets must require zero native GitHub approvals and
have no bypass actors.
Last-push approval, stale-review dismissal, code-owner review, and required-
reviewer settings must be off or empty. Ruleset creation and last update must be
no later than the source merge. Missing or hidden policy fields, unavailable
protection, or a later ruleset change blocks the release.

Zero native approvals does not remove the normal independent Spec and Standards
review or Owner merge authorization required by the development process. Those
reviews are process evidence; GitHub's protected-main rule does not require an
approval review object.

The controller also reads the rule suite for the exact first-parent to merge
transition on `refs/heads/main`. It must identify the same base repository,
before SHA, and merge SHA, and its result must be `pass`. A `bypass` result,
failed active evaluation, missing active pull-request or required-check
evaluation, or incomplete metadata blocks release. Required-check metadata
must match every active context and its configured GitHub Actions integration
ID. Pull-request
metadata must identify the exact merged PR, number, and author. Schema 4 does
not require or store review metadata for that PR evaluation. An advisory
evaluation may fail while the suite result remains `pass`, but it cannot satisfy
an active rule. The controller rejects responses that reach GitHub's 50-entry
metadata limit because required evidence may be truncated.

The list and detail calls use the App's existing read-only `administration`
permission. GitHub's repository suite listing covers at most the past month.
New preparation stops when it cannot retrieve one unique exact suite in that
window. Schema 4 records preserve the normalized suite with the PR, merge,
base, head, tree, Owner merger, and native check evidence. They contain no
native review snapshot. Retries validate that sealed receipt against the source
and current rulesets; they do not depend on the suite remaining in the recent
listing. Schema 3 records retain their exact approval and rule-suite evidence.
Schema 2 records keep their prior checks and explicit empty-bypass-list
requirement. Schema 1 records keep their original `Accepted integration:`
evidence and replay rules. The schema in the sealed preparation record remains
authoritative. A schema 1–3 record with missing approval evidence cannot use
schema 4's policy, and historical records do not gain a rule-suite pass
retroactively. Mechanical merges inherit the last verified substantive source.

Compatibility remains a separate check. The initial release needs Owner evidence
for both supported hosts, bound to the substantive source tree. Later releases
reuse the first verified baseline while host contracts stay the same. A new or
changed host contract still needs the existing focused compatibility result.
New records preserve that result and its exact tree and scope; protected-main
review does not replace it.

Write the first line of a compatibility comment as
`Compatibility PASS <source-tree> <host-scope>`. The initial scope is
`ChatGPT Workspace and Codex`; later comments name each affected host. Add the
observed result below that line. Post the comment on Issue #100, not on a pull
request.

For compatibility, compare distribution contracts while ignoring version pins
and ordinary Skill prose. The initial release transition establishes the
compatibility baseline through Owner-authored evidence bound to the exact
substantive source tree and both supported hosts. Later releases reuse the first
verified baseline when host contracts are unchanged and retain its exact
identity. An affected or newly supported host still requires the existing
Owner-authored focused compatibility result. Compatibility evidence remains
separate from the protected-main source decision and is preserved in the new
release record. The zero-approval source policy does not waive an affected-host
check.

#### Publication and promotion

Before opening the catalog PR, the controller writes a Check Run on its exact
head with the published release ID, tag, target, preparation PR and check, and
publication route. The release-validation job reads that App-authored receipt
with its read-only `checks: read` token. It checks the current catalog PR head,
release ID, tag, target, preparation PR, and preparation Check Run, then verifies
the original Owner dispatch and App publication authorization. The receipt
records the controller's earlier full preparation checks; the PR job has no App
token. Before merging, the trusted controller repeats the preparation,
protection, publication, and catalog checks and seals the verified identities
in the merge record.

The requested version must be an unused final SemVer above the source, current
main, existing final tags and releases, and the current catalog tag. Historical
server tags contribute to that floor, but do not qualify as plugin release
predecessors. The controller supplies the applicable qualified predecessor on
the selected source history to GitHub's native notes generator. For an initial
release with no applicable predecessor, it omits that input and GitHub uses
its default. `.github/release.yml` excludes the mechanical administration labels.

GitHub's Releases API restricts creating a tag with the workflow token when the
target's workflow files differ from the default branch. Automated preparation,
draft creation, and publication require the candidate's exact `.github/workflows`
tree to match authenticated default `main`. Historical sources with the same
workflow tree remain eligible; this check does not apply to verification and
promotion of already-published releases.

For `draft`, the workflow creates a native draft against the exact candidate and
stops. For `publish`, the workflow publishes that draft, then uses the shared
verifier to require the exact release ID, tag, target, a final non-prerelease
SemVer, GitHub's immutable flag, no custom assets, a complete preparation record,
and a successful native release attestation. GitHub suppresses a new release-event
workflow when the controller uses `GITHUB_TOKEN`, so the same trusted job calls
the verifier and promotion path directly after publication.

Finish editing the draft notes before starting `publish`, and do not edit them
until that run finishes. The controller validates the draft and sends the exact
checked body in the publication request, then reads back and verifies the
published release. GitHub documents no conditional update or lock for this
release operation, so this is an operating rule rather than technical mutual
exclusion. An edit after the final draft check but before the request can still
be overwritten by the checked body.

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

If required CI fails on an open catalog PR while the hold is active, the
controller can reuse that PR only with its original-attempt check evidence
(`run_attempt=1`). Rerunning the failed check cannot satisfy the requirement.
After resolving and clearing the hold, verify the PR's release ID, tag, target,
source, preparation PR, and qualification Check Run. Close that exact failed
PR and keep its checks as history before dispatching recovery. `publish` recovery
uses the same version and original full source SHA. D17 recovery uses the same
`release_id`, `tag`, `target_sha`, `preparation_pr`, and `check_run_id`.

Both routes verify the existing published release and continue the forward-only
promotion checks. If the release remains latest, advances the current catalog
selection, and the catalog still needs this version, the controller opens a
replacement PR with fresh CI. That PR must pass the current required checks
before merge. Recovery stops if the current required check names no longer
match those sealed in the preparation record. If the release is already
selected, the controller reports the existing promotion; if it is superseded
or non-forward, the controller blocks it. Other failed integrity checks stop
promotion. `publish` recovery does not publish the release again.

### 2b. Manual publication and recovery

The Releases UI cannot run controller preflight before the Owner selects Publish
release. Publish the prepared draft, or create a release directly against the
exact qualified candidate if no draft occupies the version. The verifier looks up
the unique App-authored preparation by tag and target, then checks the protected
merge and its evidence. It never rewrites the Owner's notes.

When the relay runs, it has no token, secret, or checkout. The privileged
`workflow_run` controller executes from trusted `main`, checks the relay's
release ID, tag, target, and Owner actor records, then uses the same publication
verifier as the automated route. Recovery for genuinely missing relay or
publisher provenance uses only the existing D17 path: a fresh Owner-authorized
`reconcile` dispatch from trusted `main`, bound to the exact `release_id`,
`tag`, `target_sha`, `preparation_pr`, and `check_run_id`, and subject to D17's
existing historical-source and evidence checks. A relay with both recorded
actors identifying the Owner is not missing provenance. If that relay failed or
is incomplete, neither D17 nor an automated `publish` retry turns it into
successful authorization; preserve the failed or incomplete evidence and stop.
Malformed or conflicting relay evidence, and any recorded non-Owner actor, fail
closed. Missing actor evidence is distinct from a confirmed Owner relay and
does not establish success.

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
live checks only for the affected integration. Compare each candidate's host
contracts with the first verified release baseline. When a host contract changes,
the focused result must name that host and bind to the candidate's exact source
tree. A result for an earlier source tree does not carry forward automatically.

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
3. If an integration is affected or new, complete the focused check in section
   3a against the exact source tree on `main` and record the Owner-authored result.
4. Dispatch the trusted controller from protected `main` with the exact
   version and selected integrated source.
5. Confirm the native workflow summary and PR and release records bind the
   published tag, candidate, source, passing CI, App Check Run, Owner dispatch,
   and catalog PR to the intended revision.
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

Use the marketplace manifest at `.agents/plugins/marketplace.json` on repository
`main` as the marketplace source. Install `gpt-repo-mcp` from that marketplace.
The promoted entry pins the plugin source to its qualified immutable release
tag; the marketplace source stays on `main`.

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
