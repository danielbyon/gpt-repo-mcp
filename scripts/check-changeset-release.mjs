import { spawnSync } from 'node:child_process';
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { validateReleaseVersions } from './sync-release-version.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_STATUS_TIMEOUT_MS = 30_000;
const IGNORED_CHANGESET_NAMES = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);
const BUMP_RANK = { patch: 1, minor: 2, major: 3 };

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read valid JSON from ${path}`, { cause: error });
  }
}

function validateChangesetConfig(config, rootPackage) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Changesets config must be a JSON object');
  }
  if (config.baseBranch !== 'main' || config.access !== 'restricted' || config.commit !== false) {
    throw new Error('Changesets config must use main, restricted access, and no automatic commit');
  }
  if (config.format !== false) {
    throw new Error('Changesets config must set format to false');
  }
  if (config.changelog !== '@changesets/cli/changelog') {
    throw new Error('Changesets config must use the pinned changelog generator');
  }
  if (config.privatePackages?.version !== true || config.privatePackages?.tag !== true) {
    throw new Error('Changesets config must version and tag private packages');
  }
  if (rootPackage.private !== true) {
    throw new Error('The root package must remain private');
  }
}

function validateChangesetsPin(rootPackage, lockfile) {
  const packagePin = rootPackage.devDependencies?.['@changesets/cli'];
  const lockPin = lockfile.packages?.['']?.devDependencies?.['@changesets/cli'];
  if (packagePin !== '3.2.0' || lockPin !== packagePin) {
    throw new Error('Root package and lockfile must pin @changesets/cli to 3.2.0');
  }
}

function isChangesetName(name) {
  return name.endsWith('.md')
    && !name.startsWith('.')
    && !/^README\.md$/i.test(name)
    && !IGNORED_CHANGESET_NAMES.has(name);
}

function readChangesetDeclaration(path, id, packageName) {
  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  if (lines[0] !== '---') throw new Error(`Changeset ${id} must start with YAML frontmatter`);
  const closing = lines.indexOf('---', 1);
  if (closing < 0) throw new Error(`Changeset ${id} has no closing frontmatter delimiter`);
  const declarations = lines.slice(1, closing).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  if (declarations.length === 0) return null;
  if (declarations.length !== 1) throw new Error(`Changeset ${id} must declare exactly one package`);
  const match = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9@._/-]+)):\s*(patch|minor|major)$/.exec(declarations[0]);
  if (!match) throw new Error(`Changeset ${id} must use a package name and patch, minor, or major bump`);
  const declaredPackage = match[1] ?? match[2] ?? match[3];
  if (declaredPackage !== packageName) throw new Error(`Changeset ${id} names unsupported package ${declaredPackage}`);
  if (!lines.slice(closing + 1).join('\n').trim()) throw new Error(`Changeset ${id} must include a summary`);
  return match[4];
}

function collectChangesetFiles(rootDir) {
  const directory = join(rootDir, '.changeset');
  const entries = readdirSync(directory, { withFileTypes: true });
  const files = entries.filter(entry => isChangesetName(entry.name)).map(entry => ({
    path: join(directory, entry.name),
    id: entry.name.slice(0, -3),
  }));
  const preDirectory = join(directory, 'pre');
  const preDirectoryStat = statSync(preDirectory, { throwIfNoEntry: false });
  const preEntries = preDirectoryStat?.isDirectory()
    ? readdirSync(preDirectory, { withFileTypes: true, encoding: 'utf8' })
    : [];
  for (const entry of preEntries) {
    if (isChangesetName(entry.name)) {
      files.push({ path: join(preDirectory, entry.name), id: `pre/${entry.name.slice(0, -3)}` });
    }
  }
  for (const file of files) {
    if (!statSync(file.path, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Changeset ${file.id} must be a regular file`);
    }
    file.type = readChangesetDeclaration(file.path, file.id, 'gpt-repo-mcp');
  }
  return files.sort((left, right) => left.id.localeCompare(right.id));
}

function bumpVersion(version, bump) {
  const [major, minor, patch] = version.split('.').map(BigInt);
  if (bump === 'major') return `${major + 1n}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1n}.0`;
  return `${major}.${minor}.${patch + 1n}`;
}

function sorted(values) {
  return [...values].sort((left, right) => left.localeCompare(right));
}

function validateReleasePlan(status, identity, expectedChangesets) {
  if (!status || typeof status !== 'object' || Array.isArray(status)
      || !Array.isArray(status.changesets) || !Array.isArray(status.releases)) {
    throw new Error('Changesets status must return a ReleasePlan with changesets and releases arrays');
  }
  if (status.preState != null) {
    throw new Error('Changesets pre-release state is not supported by the stable version check');
  }
  if (status.changesets.length !== expectedChangesets.length) {
    throw new Error('Changesets status did not return the exact on-disk changeset set');
  }
  const expectedById = new Map(expectedChangesets.map(changeset => [changeset.id, changeset.type]));
  const seenIds = new Set();
  for (const actual of status.changesets) {
    if (!actual || typeof actual.id !== 'string' || !expectedById.has(actual.id) || seenIds.has(actual.id)) {
      throw new Error('Changesets status returned a missing or duplicate changeset ID');
    }
    seenIds.add(actual.id);
    if (!Array.isArray(actual.releases) || actual.releases.length > 1) {
      throw new Error(`Changesets status returned an unsupported release list for ${actual.id}`);
    }
    const expectedType = expectedById.get(actual.id);
    if (expectedType === null
      ? actual.releases.length !== 0
      : actual.releases.length !== 1 || actual.releases[0]?.name !== identity.name || actual.releases[0]?.type !== expectedType) {
      throw new Error(`Changesets status does not match on-disk frontmatter for ${actual.id}`);
    }
    for (const release of actual.releases) {
      if (release?.name !== identity.name || !Object.hasOwn(BUMP_RANK, release.type)) {
        throw new Error(`Changesets status returned an unsupported package or bump for ${actual.id}`);
      }
    }
  }

  const rootBumps = status.changesets.flatMap(changeset => changeset.releases.map(release => release.type));
  const expectedBump = rootBumps.sort((left, right) => BUMP_RANK[right] - BUMP_RANK[left])[0];
  const releaseIds = sorted(status.changesets
    .filter(changeset => changeset.releases.length > 0)
    .map(changeset => changeset.id));
  if (!expectedBump) {
    if (status.releases.length !== 0) throw new Error('Empty changesets must not produce a package release');
    return;
  }
  if (status.releases.length !== 1) throw new Error('Changesets status must contain exactly one root package release');
  const release = status.releases[0];
  const expectedVersion = bumpVersion(identity.version, expectedBump);
  if (release?.name !== identity.name || release.type !== expectedBump
      || release.oldVersion !== identity.version || release.newVersion !== expectedVersion
      || !Array.isArray(release.changesets)
      || JSON.stringify(sorted(release.changesets)) !== JSON.stringify(releaseIds)) {
    throw new Error('Changesets status release does not match the expected root version and bump');
  }
}

function changesetsCliPath(rootDir, rootPackage, override) {
  const path = override ?? join(rootDir, 'node_modules', '@changesets', 'cli', 'bin.js');
  if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Pinned local @changesets/cli is not installed at node_modules/@changesets/cli/bin.js');
  }
  const cliPackage = readJson(join(dirname(path), 'package.json'));
  if (rootPackage.devDependencies?.['@changesets/cli'] !== '3.2.0' || cliPackage.version !== '3.2.0') {
    throw new Error('Installed @changesets/cli must match the exact root pin 3.2.0');
  }
  return path;
}

function safeTemporaryDirectory(rootDir, requestedTempRoot) {
  const rootReal = realpathSync(rootDir);
  const tempRoot = realpathSync(requestedTempRoot ?? tmpdir());
  const tempRelative = relative(rootReal, tempRoot);
  if (tempRelative === '' || (!tempRelative.startsWith(`..${sep}`) && tempRelative !== '..' && !isAbsolute(tempRelative))) {
    throw new Error('System temporary directory must be outside the repository');
  }
  return mkdtempSync(join(tempRoot, 'grm-changesets-status-'));
}

/** Run Changesets status with its output outside the repository and a fixed timeout. */
function runChangesetsStatus(rootDir, cliPath, expectedChangesets, identity, { timeoutMs, temporaryRoot }) {
  const temporaryDirectory = safeTemporaryDirectory(rootDir, temporaryRoot);
  const outputPath = join(temporaryDirectory, 'status.json');
  const outputArgument = relative(realpathSync(rootDir), outputPath);
  try {
    const result = spawnSync(process.execPath, [cliPath, 'status', '--output', outputArgument], {
      cwd: rootDir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        PATHEXT: process.env.PATHEXT,
        SystemRoot: process.env.SystemRoot,
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        TMP: process.env.TMP,
        TEMP: process.env.TEMP,
        TMPDIR: process.env.TMPDIR,
        CI: 'true',
      },
      maxBuffer: 1024 * 1024,
      timeout: timeoutMs,
      killSignal: 'SIGTERM',
    });
    if (result.error?.code === 'ETIMEDOUT') {
      throw new Error(`Changesets status timed out after ${timeoutMs}ms`);
    }
    if (result.error) throw new Error(`Cannot run Changesets status: ${result.error.message}`);
    if (result.status !== 0) throw new Error(`Changesets status failed with exit code ${result.status}`);
    let status;
    try {
      status = JSON.parse(readFileSync(outputPath, 'utf8'));
    } catch (error) {
      throw new Error('Changesets status did not produce valid JSON outside the repository', { cause: error });
    }
    validateReleasePlan(status, identity, expectedChangesets);
    return status.releases[0] ?? null;
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

/** Validate root release metadata without changing files or claiming plugin-manifest coverage. */
export function checkChangesetRelease({
  rootDir = process.cwd(),
  cliPath,
  statusTimeoutMs = DEFAULT_STATUS_TIMEOUT_MS,
  temporaryRoot,
} = {}) {
  if (!Number.isSafeInteger(statusTimeoutMs) || statusTimeoutMs <= 0 || statusTimeoutMs > DEFAULT_STATUS_TIMEOUT_MS) {
    throw new Error(`Changesets status timeout must be between 1 and ${DEFAULT_STATUS_TIMEOUT_MS}ms`);
  }
  const resolvedRoot = realpathSync(resolve(rootDir));
  const rootPackage = readJson(join(resolvedRoot, 'package.json'));
  const lockfile = readJson(join(resolvedRoot, 'package-lock.json'));
  if (rootPackage.name !== 'gpt-repo-mcp') {
    throw new Error('Changesets validation is scoped to the gpt-repo-mcp root package');
  }
  const identity = validateReleaseVersions({ rootPackage, lockfile });
  validateChangesetsPin(rootPackage, lockfile);
  validateChangesetConfig(readJson(join(resolvedRoot, '.changeset', 'config.json')), rootPackage);

  // Changesets status can migrate legacy prerelease state while reading it.
  if (lstatSync(join(resolvedRoot, '.changeset', 'pre.json'), { throwIfNoEntry: false })) {
    throw new Error('Stable release validation does not support .changeset/pre.json');
  }
  const expectedChangesets = collectChangesetFiles(resolvedRoot);
  const expectedIds = expectedChangesets.map(file => file.id);
  let release = null;
  if (expectedIds.length > 0) {
    release = runChangesetsStatus(
      resolvedRoot,
      changesetsCliPath(resolvedRoot, rootPackage, cliPath),
      expectedChangesets,
      identity,
      { timeoutMs: statusTimeoutMs, temporaryRoot },
    );
  }
  return { ...identity, changesetFiles: expectedIds, release };
}

if (process.argv[1] && SCRIPT_PATH === process.argv[1]) {
  try {
    const result = checkChangesetRelease();
    process.stdout.write(`Changesets metadata is valid for ${result.name}@${result.version}; ${result.changesetFiles.length} changeset file(s)\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
