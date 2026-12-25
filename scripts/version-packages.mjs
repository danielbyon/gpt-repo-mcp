import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { checkChangesetRelease } from './check-changeset-release.mjs';
import { syncReleaseVersions } from './sync-release-version.mjs';

const plugin = 'plugins/gpt-repo-mcp/plugin.json';
const skill = 'plugins/gpt-repo-mcp/skills/gpt-repo-mcp/SKILL.md';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 30_000 }).trim();

function read(path) {
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular file: ' + path);
  return readFileSync(path, 'utf8');
}

// Only rewrite version fields. Reject non-round-trippable input before invoking Changesets.
function snapshot(path) {
  const original = read(path);
  const data = JSON.parse(original);
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const render = () => JSON.stringify(data, null, 2).replaceAll('\n', newline) + newline;
  if (render() !== original) throw new Error('Unexpected JSON formatting or duplicate keys: ' + path);
  return { data, original, render };
}

// Run only in a disposable, clean checkout. Discard the checkout if generation fails.
if (git('status', '--porcelain') || git('rev-parse', 'HEAD') !== git('rev-parse', 'refs/heads/main')) {
  throw new Error('Version generation requires a clean checkout of the selected main base');
}
const config = JSON.parse(read('.changeset/config.json'));
if (config.changelog !== '@changesets/cli/changelog') throw new Error('Unexpected changelog generator');
const pkg = snapshot('package.json');
const lock = snapshot('package-lock.json');
const manifest = snapshot(plugin);
const source = read(skill);
const history = read('CHANGELOG.md');
const plan = checkChangesetRelease();
if (!plan.release) throw new Error('No pending root release');
const { newVersion } = plan.release;
// A fetched tag can veto a proposal. A local checkout cannot prove remote availability.
const next = newVersion.split('.').map(BigInt);
for (const tag of git('tag', '--list', 'v*').split('\n')) {
  if (!/^v(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(tag)) continue;
  const parts = tag.slice(1).split('.').map(BigInt);
  const first = parts.findIndex((part, index) => part !== next[index]);
  if (first < 0 || parts[first] > next[first]) throw new Error('Existing or newer version tag: ' + tag);
}
if (manifest.data.name !== plan.name || manifest.data.version !== plan.version) {
  throw new Error('Plugin does not match the base package');
}
const markers = source.split(/\r?\n/).filter(line => line.trimStart().startsWith('Release SemVer'));
const current = 'Release SemVer: ' + plan.version;
if (markers.length !== 1 || ![current, current + ' (unreleased — skill not yet released)'].includes(markers[0])) {
  throw new Error('Missing, duplicate or stale Skill release marker');
}
function targetHeadings(text) {
  return text.split(/\r?\n/).filter(line => {
    const match = /^##[ \t]+(?:\[([0-9.]+)\]|([0-9.]+))(?:[ \t]+-[ \t]+\d{4}-\d{2}-\d{2})?[ \t]*$/.exec(line);
    return match && (match[1] ?? match[2]) === newVersion;
  });
}
if (targetHeadings(history).length) {
  throw new Error('Changelog already contains the planned version');
}

// Validate both original lock identities before the CLI changes the root package.
syncReleaseVersions({ rootPackage: pkg.data, lockfile: lock.data, version: newVersion });
manifest.data.version = newVersion;
execFileSync(process.execPath, ['node_modules/@changesets/cli/bin.js', 'version'], {
  timeout: 30_000, stdio: 'inherit',
});
if (read('package.json') !== pkg.render() || read('package-lock.json') !== lock.original
    || read(plugin) !== manifest.original || read(skill) !== source) {
  throw new Error('Unexpected Changesets package or metadata output');
}
const notes = read('CHANGELOG.md');
if (notes === history || targetHeadings(notes).length !== 1) {
  throw new Error('Missing or ambiguous Changesets changelog entry');
}
const consumed = plan.changesetFiles.map(id => '.changeset/' + id + '.md');
const expected = ['CHANGELOG.md', 'package.json', ...consumed].sort();
const changed = git('diff', '--name-only', '--no-renames', '-z', 'HEAD').split('\0').filter(Boolean).sort();
if (consumed.some(path => lstatSync(path, { throwIfNoEntry: false }))
    || JSON.stringify(changed) !== JSON.stringify(expected)
    || git('ls-files', '--others', '--exclude-standard')) {
  throw new Error('Changesets did not consume exactly the planned files');
}
writeFileSync('package-lock.json', lock.render());
writeFileSync(plugin, manifest.render());
writeFileSync(skill, source.replace(/^Release SemVer:[^\r\n]*/m, 'Release SemVer: ' + newVersion));
