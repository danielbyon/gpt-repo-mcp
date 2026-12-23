import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateReleaseVersions } from './sync-release-version.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);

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

/** Accept the single-package Changesets format used by this private root package. */
function validateChangesetFiles(rootDir, packageName) {
  const directory = join(rootDir, '.changeset');
  const files = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'README.md')
    .map(entry => entry.name)
    .sort();
  for (const file of files) {
    const lines = readFileSync(join(directory, file), 'utf8').split(/\r?\n/);
    if (lines[0] !== '---') throw new Error(`Changeset ${file} must start with YAML frontmatter`);
    const closing = lines.indexOf('---', 1);
    if (closing < 0) throw new Error(`Changeset ${file} has no closing frontmatter delimiter`);
    const declarations = lines.slice(1, closing).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
    if (declarations.length !== 1) throw new Error(`Changeset ${file} must declare exactly one package`);
    const match = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9@._/-]+)):\s*(patch|minor|major)$/.exec(declarations[0]);
    if (!match) throw new Error(`Changeset ${file} must use a package name and patch, minor, or major bump`);
    const declaredPackage = match[1] ?? match[2] ?? match[3];
    if (declaredPackage !== packageName) throw new Error(`Changeset ${file} names unsupported package ${declaredPackage}`);
    if (!lines.slice(closing + 1).join('\n').trim()) throw new Error(`Changeset ${file} must include a summary`);
  }
  return files;
}

function changesetsCliPath(rootDir, rootPackage, override) {
  const path = override ?? join(rootDir, 'node_modules', '@changesets', 'cli', 'bin.js');
  if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Pinned local @changesets/cli is not installed at node_modules/@changesets/cli/bin.js');
  }
  const cliPackagePath = join(dirname(path), 'package.json');
  const cliPackage = readJson(cliPackagePath);
  if (rootPackage.devDependencies?.['@changesets/cli'] !== '3.2.0' || cliPackage.version !== '3.2.0') {
    throw new Error('Installed @changesets/cli must match the exact root pin 3.2.0');
  }
  return path;
}

function safeTemporaryDirectory(rootDir) {
  const rootReal = realpathSync(rootDir);
  const tempRoot = realpathSync(tmpdir());
  const tempRelative = relative(rootReal, tempRoot);
  if (tempRelative === '' || (!tempRelative.startsWith(`..${sep}`) && tempRelative !== '..' && !isAbsolute(tempRelative))) {
    throw new Error('System temporary directory must be outside the repository');
  }
  return mkdtempSync(join(tempRoot, 'grm-changesets-status-'));
}

/** Run Changesets status with output isolated from the repository checkout. */
function runChangesetsStatus(rootDir, cliPath) {
  const temporaryDirectory = safeTemporaryDirectory(rootDir);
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
    });
    if (result.error) throw new Error(`Cannot run Changesets status: ${result.error.message}`);
    if (result.status !== 0) {
      throw new Error(`Changesets status failed with exit code ${result.status}`);
    }
    let status;
    try {
      status = JSON.parse(readFileSync(outputPath, 'utf8'));
    } catch (error) {
      throw new Error('Changesets status did not produce valid JSON outside the repository', { cause: error });
    }
    if (!status || typeof status !== 'object' || Array.isArray(status)) {
      throw new Error('Changesets status output must be a JSON object');
    }
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

/** Validate root release metadata without changing files or claiming plugin-manifest coverage. */
export function checkChangesetRelease({ rootDir = process.cwd(), cliPath } = {}) {
  const resolvedRoot = resolve(rootDir);
  const rootPackage = readJson(join(resolvedRoot, 'package.json'));
  const lockfile = readJson(join(resolvedRoot, 'package-lock.json'));
  if (rootPackage.name !== 'gpt-repo-mcp') {
    throw new Error('Changesets validation is scoped to the gpt-repo-mcp root package');
  }
  const identity = validateReleaseVersions({ rootPackage, lockfile });
  validateChangesetsPin(rootPackage, lockfile);
  validateChangesetConfig(readJson(join(resolvedRoot, '.changeset', 'config.json')), rootPackage);

  const changeFiles = validateChangesetFiles(resolvedRoot, rootPackage.name);
  if (changeFiles.length > 0) {
    runChangesetsStatus(resolvedRoot, changesetsCliPath(resolvedRoot, rootPackage, cliPath));
  }
  return { ...identity, changesetFiles: changeFiles };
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
