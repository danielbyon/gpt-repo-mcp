import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const FINAL_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** Validate the package and lockfile version identities without changing either object. */
export function validateReleaseVersions({ rootPackage, lockfile }) {
  const validVersion = value => typeof value === 'string' && FINAL_SEMVER.test(value);
  if (!rootPackage || typeof rootPackage !== 'object' || Array.isArray(rootPackage)
      || !lockfile || typeof lockfile !== 'object' || Array.isArray(lockfile)) {
    throw new Error('Root package and lockfile must be JSON objects');
  }
  if (typeof rootPackage.name !== 'string' || rootPackage.name.trim() === '') {
    throw new Error('Root package name must be a non-empty string');
  }
  if (!validVersion(rootPackage.version)) {
    throw new Error('Root package version must be a final SemVer');
  }
  if (!validVersion(lockfile.version) || !validVersion(lockfile.packages?.['']?.version)
      || lockfile.version !== rootPackage.version
      || lockfile.packages[''].version !== rootPackage.version) {
    throw new Error('Root package and both lockfile versions must be valid and match');
  }
  if (lockfile.name !== rootPackage.name || lockfile.packages?.['']?.name !== rootPackage.name) {
    throw new Error('Root package and lockfile names must match');
  }
  return { name: rootPackage.name, version: rootPackage.version };
}

/** Set the same final version in the package and both lockfile root records. */
export function syncReleaseVersions({ rootPackage, lockfile, version = rootPackage?.version }) {
  validateReleaseVersions({ rootPackage, lockfile });
  if (typeof version !== 'string' || !FINAL_SEMVER.test(version)) {
    throw new Error('Requested version must be a final SemVer');
  }
  lockfile.version = version;
  lockfile.packages[''].version = version;
  rootPackage.version = version;
  return { rootPackage, lockfile };
}

function renderJson(value, newline) {
  return JSON.stringify(value, null, 2).replaceAll('\n', newline) + newline;
}

function readJson(path) {
  let text;
  let value;
  try {
    text = readFileSync(path, 'utf8');
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`Cannot read valid JSON from ${path}`, { cause: error });
  }
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const canonical = renderJson(value, newline);
  if (canonical !== text) {
    throw new Error(`Unexpected JSON formatting or duplicate keys: ${path}`);
  }
  return { value, newline };
}

export function runSyncReleaseVersion(args = process.argv.slice(2), cwd = process.cwd()) {
  if (args.length > 1 || (args.length === 1 && !['--check', '--dry-run'].includes(args[0]))) {
    throw new Error('Usage: sync-release-version.mjs [--check|--dry-run]');
  }
  const mode = args[0] ?? '--check';
  const packagePath = join(cwd, 'package.json');
  const lockPath = join(cwd, 'package-lock.json');
  const { value: rootPackage, newline: packageNewline } = readJson(packagePath);
  const { value: lockfile, newline: lockNewline } = readJson(lockPath);
  const identity = validateReleaseVersions({ rootPackage, lockfile });

  if (mode === '--check') {
    process.stdout.write(`Release versions are synchronized: ${identity.version}\n`);
    return;
  }

  const result = syncReleaseVersions({
    rootPackage: globalThis.structuredClone(rootPackage),
    lockfile: globalThis.structuredClone(lockfile),
  });
  const proposed = [
    [packagePath, renderJson(result.rootPackage, packageNewline)],
    [lockPath, renderJson(result.lockfile, lockNewline)],
  ];
  const changed = proposed.filter(([path, contents]) => readFileSync(path, 'utf8') !== contents);
  if (changed.length === 0) {
    process.stdout.write(`Release versions are synchronized: ${identity.version}; no files would change\n`);
    return;
  }
  for (const [path, contents] of changed) {
    process.stdout.write(`Would write ${relative(cwd, path)} with these exact bytes:\n${contents}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    runSyncReleaseVersion();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
