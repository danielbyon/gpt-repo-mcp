import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkChangesetRelease } from '../check-changeset-release.mjs';

function withFixture(run, { withChangeset = false, failStatus = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'grm-changeset-check-'));
  const cliDirectory = join(root, 'node_modules', '@changesets', 'cli');
  mkdirSync(join(root, '.changeset'), { recursive: true });
  mkdirSync(cliDirectory, { recursive: true });
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: 'gpt-repo-mcp', version: '0.2.0', private: true,
    devDependencies: { '@changesets/cli': '3.2.0' },
  }, null, 2)}\n`);
  writeFileSync(join(root, 'package-lock.json'), `${JSON.stringify({
    name: 'gpt-repo-mcp', version: '0.2.0',
    packages: { '': {
      name: 'gpt-repo-mcp', version: '0.2.0',
      devDependencies: { '@changesets/cli': '3.2.0' },
    } },
  }, null, 2)}\n`);
  writeFileSync(join(root, '.changeset', 'config.json'), `${JSON.stringify({
    baseBranch: 'main', access: 'restricted', commit: false,
    privatePackages: { version: true, tag: true },
  }, null, 2)}\n`);
  if (withChangeset) {
    writeFileSync(join(root, '.changeset', 'quiet-otters-patch.md'),
      '---\n"gpt-repo-mcp": patch\n---\nKeep the package version aligned.\n');
  }
  writeFileSync(join(cliDirectory, 'package.json'), '{"name":"@changesets/cli","version":"3.2.0","type":"module"}\n');
  writeFileSync(join(cliDirectory, 'bin.js'), `
    import { existsSync, writeFileSync } from 'node:fs';
    import { isAbsolute, relative } from 'node:path';
    if (process.argv[2] !== 'status' || process.argv[3] !== '--output') process.exit(21);
    const output = process.argv[4];
    if (isAbsolute(output)) process.exit(22);
    const fromRepo = relative(process.cwd(), output);
    if (fromRepo === '' || (!fromRepo.startsWith('..') && !isAbsolute(fromRepo))) process.exit(23);
    if (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.env.APP_TOKEN) process.exit(24);
    if (existsSync('changeset-status-fails')) process.exit(25);
    writeFileSync(output, JSON.stringify({ releases: [] }));
  `);
  if (failStatus) mkdirSync(join(root, 'changeset-status-fails'));
  try {
    run({ root, cliPath: join(cliDirectory, 'bin.js') });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function snapshot(directory) {
  const files = [];
  function visit(path, prefix = '') {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const fullPath = join(path, entry.name);
      if (entry.isDirectory()) visit(fullPath, relativePath);
      else if (entry.isFile()) files.push([relativePath, readFileSync(fullPath)]);
    }
  }
  visit(directory);
  return files;
}

test('accepts valid private package metadata and a standard changeset without repository writes', () => {
  withFixture(({ root, cliPath }) => {
    const before = snapshot(root);
    const result = checkChangesetRelease({ rootDir: root, cliPath });
    assert.equal(result.name, 'gpt-repo-mcp');
    assert.equal(result.version, '0.2.0');
    assert.deepEqual(result.changesetFiles, ['quiet-otters-patch.md']);
    assert.deepEqual(snapshot(root), before);
  }, { withChangeset: true });
});

test('accepts a valid bootstrap with no changeset files', () => {
  withFixture(({ root }) => {
    const result = checkChangesetRelease({ rootDir: root });
    assert.deepEqual(result.changesetFiles, []);
  });
});

test('rejects malformed changeset frontmatter and summary before invoking Changesets', () => {
  withFixture(({ root, cliPath }) => {
    const path = join(root, '.changeset', 'bad-entry.md');
    writeFileSync(path, 'not frontmatter\n');
    assert.throws(() => checkChangesetRelease({ rootDir: root, cliPath }), /must start with YAML frontmatter/);
    writeFileSync(path, '---\n"gpt-repo-mcp": patch\n---\n   \n');
    assert.throws(() => checkChangesetRelease({ rootDir: root, cliPath }), /must include a summary/);
  });
});

test('rejects unsupported packages, bump kinds, and duplicate declarations', () => {
  withFixture(({ root, cliPath }) => {
    const path = join(root, '.changeset', 'bad-entry.md');
    for (const frontmatter of [
      '"other-package": patch',
      '"gpt-repo-mcp": prerelease',
      '"gpt-repo-mcp": patch\n"gpt-repo-mcp": minor',
    ]) {
      writeFileSync(path, `---\n${frontmatter}\n---\nSummary.\n`);
      assert.throws(() => checkChangesetRelease({ rootDir: root, cliPath }));
    }
  });
});

test('rejects mismatched lock version before running Changesets', () => {
  withFixture(({ root, cliPath }) => {
    const path = join(root, 'package-lock.json');
    const original = readFileSync(path, 'utf8');
    writeFileSync(path, original.replace('"version": "0.2.0"', '"version": "0.1.0"'));
    assert.throws(() => checkChangesetRelease({ rootDir: root, cliPath }), /both lockfile versions/);
    assert.match(readFileSync(path, 'utf8'), /0\.1\.0/);
  });
});

test('rejects a different root package identity', () => {
  withFixture(({ root, cliPath }) => {
    const path = join(root, 'package.json');
    const packageJson = JSON.parse(readFileSync(path, 'utf8'));
    packageJson.name = 'other-package';
    writeFileSync(path, JSON.stringify(packageJson));
    assert.throws(() => checkChangesetRelease({ rootDir: root, cliPath }), /scoped to the gpt-repo-mcp root package/);
  });
});

test('rejects release config drift', () => {
  withFixture(({ root, cliPath }) => {
    const path = join(root, '.changeset', 'config.json');
    const config = JSON.parse(readFileSync(path, 'utf8'));
    config.access = 'public';
    writeFileSync(path, JSON.stringify(config));
    assert.throws(() => checkChangesetRelease({ rootDir: root, cliPath }), /restricted access/);
  });
});

test('fails when Changesets status cannot validate metadata', () => {
  withFixture(({ root, cliPath }) => {
    assert.throws(() => checkChangesetRelease({ rootDir: root, cliPath }), /Changesets status failed/);
  }, { failStatus: true, withChangeset: true });
});

test('requires the exact pinned Changesets CLI version', () => {
  withFixture(({ root, cliPath }) => {
    writeFileSync(join(root, 'node_modules', '@changesets', 'cli', 'package.json'),
      '{"name":"@changesets/cli","version":"3.2.1","type":"module"}\n');
    assert.throws(() => checkChangesetRelease({ rootDir: root, cliPath }), /exact root pin 3\.2\.0/);
  }, { withChangeset: true });
});
