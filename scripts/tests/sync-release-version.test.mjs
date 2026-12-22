import test from 'node:test';
import assert from 'node:assert/strict';
import { syncReleaseVersions } from '../sync-release-version.mjs';

test('synchronizes root package and lockfile versions', () => {
  const result = syncReleaseVersions({
    rootPackage: { name: 'gpt-repo-mcp', version: '0.2.0' },
    lockfile: { name: 'gpt-repo-mcp', version: '0.2.0', packages: { '': { name: 'gpt-repo-mcp', version: '0.2.0' } } },
    version: '0.3.0',
  });
  assert.equal(result.rootPackage.version, '0.3.0');
  assert.equal(result.lockfile.version, '0.3.0');
  assert.equal(result.lockfile.packages[''].version, '0.3.0');
});

test('rejects mismatched root lock identity', () => {
  assert.throws(() => syncReleaseVersions({
    rootPackage: { name: 'gpt-repo-mcp', version: '0.2.0' },
    lockfile: { name: 'other', version: '0.2.0', packages: { '': { name: 'other', version: '0.2.0' } } },
  }), /names must match/);
});

test('rejects either missing, invalid, or mismatched lockfile root version without mutation', () => {
  for (const location of ['version', 'packages']) {
    for (const bad of [undefined, 'bad', '0.1.0']) {
      const rootPackage = { name: 'gpt-repo-mcp', version: '0.2.0' };
      const lockfile = { name: 'gpt-repo-mcp', version: '0.2.0', packages: { '': { name: 'gpt-repo-mcp', version: '0.2.0' } } };
      if (location === 'version') lockfile.version = bad;
      else lockfile.packages[''].version = bad;
      const beforePackage = structuredClone(rootPackage);
      const beforeLock = structuredClone(lockfile);
      assert.throws(() => syncReleaseVersions({ rootPackage, lockfile, version: '0.3.0' }), /both lockfile versions/);
      assert.deepEqual(rootPackage, beforePackage);
      assert.deepEqual(lockfile, beforeLock);
    }
  }
});

test('rejects prerelease and malformed root versions', () => {
  for (const version of ['0.3.0-rc.1', '0.3', 'latest']) {
    assert.throws(() => syncReleaseVersions({
      rootPackage: { name: 'gpt-repo-mcp', version: '0.2.0' },
      lockfile: { name: 'gpt-repo-mcp', version: '0.2.0', packages: { '': { name: 'gpt-repo-mcp', version: '0.2.0' } } },
      version,
    }), /final SemVer/);
  }
});
