import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { syncReleaseVersions } from '../sync-release-version.mjs';

const SCRIPT = fileURLToPath(new URL('../sync-release-version.mjs', import.meta.url));

function withFixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'grm-sync-release-'));
  try {
    const crlfJson = value => JSON.stringify(value, null, 2).replaceAll('\n', '\r\n') + '\r\n';
    const packageBytes = crlfJson({ name: 'gpt-repo-mcp', version: '0.2.0', private: true });
    const lockBytes = crlfJson({
      name: 'gpt-repo-mcp', version: '0.2.0',
      packages: { '': { name: 'gpt-repo-mcp', version: '0.2.0' } },
    });
    writeFileSync(join(root, 'package.json'), packageBytes);
    writeFileSync(join(root, 'package-lock.json'), lockBytes);
    run({ root, packageBytes, lockBytes });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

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
      const beforePackage = globalThis.structuredClone(rootPackage);
      const beforeLock = globalThis.structuredClone(lockfile);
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

test('rejects non-canonical final SemVer components', () => {
  for (const version of ['01.2.3', '1.02.3', '1.2.03']) {
    assert.throws(() => syncReleaseVersions({
      rootPackage: { name: 'gpt-repo-mcp', version },
      lockfile: { name: 'gpt-repo-mcp', version, packages: { '': { name: 'gpt-repo-mcp', version } } },
    }), /final SemVer/);
  }
});

for (const args of [[], ['--check']]) {
  test(`version check (${args[0] ?? 'default'}) validates CRLF JSON without changing its bytes`, () => {
    withFixture(({ root, packageBytes, lockBytes }) => {
      const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /0\.2\.0/);
      assert.equal(readFileSync(join(root, 'package.json'), 'utf8'), packageBytes);
      assert.equal(readFileSync(join(root, 'package-lock.json'), 'utf8'), lockBytes);
    });
  });
}

test('read-only version checks reject non-canonical package and lockfile bytes without writes', () => {
  withFixture(({ root, packageBytes, lockBytes }) => {
    for (const args of [[], ['--check'], ['--dry-run']]) {
      for (const [name, original] of [['package.json', packageBytes], ['package-lock.json', lockBytes]]) {
        const nonCanonical = original.replace(/\r?\n$/, '');
        writeFileSync(join(root, name), nonCanonical);
        const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: 'utf8' });
        assert.equal(result.status, 1, `${name}: ${result.stderr}`);
        assert.match(result.stderr, /Unexpected JSON formatting or duplicate keys/);
        assert.equal(readFileSync(join(root, 'package.json'), 'utf8'),
          name === 'package.json' ? nonCanonical : packageBytes);
        assert.equal(readFileSync(join(root, 'package-lock.json'), 'utf8'),
          name === 'package-lock.json' ? nonCanonical : lockBytes);
        writeFileSync(join(root, name), original);
      }
    }
  });
});

test('dry run prints the exact byte changes without writing either file', () => {
  withFixture(({ root, packageBytes, lockBytes }) => {
    const result = spawnSync(process.execPath, [SCRIPT, '--dry-run'], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Would write package\.json with these exact bytes:/);
    assert.match(result.stdout, /Would write package-lock\.json with these exact bytes:/);
    assert.ok(result.stdout.includes(`${JSON.stringify(JSON.parse(packageBytes), null, 2)}\n`));
    assert.ok(result.stdout.includes(`${JSON.stringify(JSON.parse(lockBytes), null, 2)}\n`));
    assert.equal(readFileSync(join(root, 'package.json'), 'utf8'), packageBytes);
    assert.equal(readFileSync(join(root, 'package-lock.json'), 'utf8'), lockBytes);
  });
});

test('failed read-only version check leaves invalid bytes untouched', () => {
  withFixture(({ root, packageBytes, lockBytes }) => {
    const invalidLockBytes = lockBytes.replace('"version": "0.2.0"', '"version": "0.1.0"');
    writeFileSync(join(root, 'package-lock.json'), invalidLockBytes);
    for (const args of [[], ['--check'], ['--dry-run']]) {
      const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: 'utf8' });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /both lockfile versions/);
      assert.equal(readFileSync(join(root, 'package.json'), 'utf8'), packageBytes);
      assert.equal(readFileSync(join(root, 'package-lock.json'), 'utf8'), invalidLockBytes);
    }
  });
});
