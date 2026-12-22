import { readFileSync, writeFileSync } from 'node:fs';

export function syncReleaseVersions({ rootPackage, lockfile, version = rootPackage.version }) {
  const validVersion = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value);
  if (!validVersion(rootPackage.version) || !validVersion(version)) {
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
  lockfile.version = version;
  lockfile.packages[''].version = version;
  rootPackage.version = version;
  return { rootPackage, lockfile };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const rootPackage = JSON.parse(readFileSync('package.json', 'utf8'));
  const lockfile = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  const result = syncReleaseVersions({ rootPackage, lockfile });
  writeFileSync('package.json', `${JSON.stringify(result.rootPackage, null, 2)}\n`);
  writeFileSync('package-lock.json', `${JSON.stringify(result.lockfile, null, 2)}\n`);
}
