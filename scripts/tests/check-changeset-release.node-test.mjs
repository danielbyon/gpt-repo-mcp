import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { checkChangesetRelease } from '../check-changeset-release.mjs';

const EMPTY_STATUS = { changesets: [], releases: [] };
const PATCH_STATUS = {
  changesets: [{
    id: 'quiet-otters-patch',
    releases: [{ name: 'gpt-repo-mcp', type: 'patch' }],
  }],
  releases: [{
    name: 'gpt-repo-mcp',
    type: 'patch',
    oldVersion: '0.2.0',
    newVersion: '0.2.1',
    changesets: ['quiet-otters-patch'],
  }],
};

function withFixture(run, { changesets = [], status = PATCH_STATUS, failStatus = false, sleepStatus = false } = {}) {
  const temporaryRoot = mkdtempSync(join(tmpdir(), 'grm-changeset-check-'));
  const root = join(temporaryRoot, 'repo');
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
    baseBranch: 'main', access: 'restricted', commit: false, format: false,
    changelog: '@changesets/cli/changelog',
    privatePackages: { version: true, tag: true },
  }, null, 2)}\n`);
  for (const [path, contents] of changesets) {
    const target = join(root, '.changeset', path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, contents);
  }
  writeFileSync(join(root, 'fake-status.json'), JSON.stringify(status));
  if (failStatus) writeFileSync(join(root, 'changeset-status-fails'), '');
  if (sleepStatus) writeFileSync(join(root, 'changeset-status-sleeps'), '');
  writeFileSync(join(cliDirectory, 'package.json'), '{"name":"@changesets/cli","version":"3.2.0","type":"module"}\n');
  writeFileSync(join(cliDirectory, 'bin.js'), `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { isAbsolute, relative, resolve } from 'node:path';
    if (process.argv[2] !== 'status' || process.argv[3] !== '--output') process.exit(21);
    const output = process.argv[4];
    const resolvedOutput = resolve(process.cwd(), output);
    const fromRepo = relative(process.cwd(), resolvedOutput);
    if (isAbsolute(output) || fromRepo === '' || (!fromRepo.startsWith('..') && !isAbsolute(fromRepo))) process.exit(22);
    if (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.env.APP_TOKEN) process.exit(23);
    if (existsSync('changeset-status-fails')) process.exit(24);
    if (existsSync('changeset-status-sleeps')) await new Promise(resolve => setTimeout(resolve, 500));
    writeFileSync(resolvedOutput, readFileSync('fake-status.json'));
  `);
  try {
    run({ root, temporaryRoot, cliPath: join(cliDirectory, 'bin.js') });
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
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

function run(root, cliPath, temporaryRoot, extra = {}) {
  return checkChangesetRelease({ rootDir: root, cliPath, temporaryRoot, ...extra });
}

test('binds a standard changeset to the exact release plan without repository writes', () => {
  withFixture(({ root, cliPath, temporaryRoot }) => {
    const before = snapshot(root);
    const result = run(root, cliPath, temporaryRoot);
    assert.equal(result.name, 'gpt-repo-mcp');
    assert.equal(result.version, '0.2.0');
    assert.deepEqual(result.changesetFiles, ['quiet-otters-patch']);
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual(readdirSync(temporaryRoot), ['repo']);
  }, { changesets: [['quiet-otters-patch.md', '---\n"gpt-repo-mcp": patch\n---\nKeep the package version aligned.\n']] });
});

test('accepts an empty Changesets entry only when the release plan has no releases', () => {
  withFixture(({ root, cliPath, temporaryRoot }) => {
    assert.deepEqual(run(root, cliPath, temporaryRoot).changesetFiles, ['empty-release']);
    assert.deepEqual(readdirSync(temporaryRoot), ['repo']);
  }, {
    changesets: [['empty-release.md', '---\n---\n']],
    status: { changesets: [{ id: 'empty-release', releases: [] }], releases: [] },
  });
});

test('accepts a valid bootstrap with no changeset files and does not require the CLI', () => {
  withFixture(({ root }) => {
    const result = checkChangesetRelease({ rootDir: root });
    assert.deepEqual(result.changesetFiles, []);
  }, { status: EMPTY_STATUS });
});

test('requires the pinned changelog generator even with no pending changesets', () => {
  for (const changelog of [undefined, null, 'unconfigured']) {
    withFixture(({ root }) => {
      const configPath = join(root, '.changeset', 'config.json');
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      if (changelog === undefined) delete config.changelog;
      else config.changelog = changelog;
      writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

      assert.throws(
        () => checkChangesetRelease({ rootDir: root }),
        /pinned changelog generator/,
      );
    }, { status: EMPTY_STATUS });
  }
});

test('rejects pre.json before inventory or CLI execution, even with no entries', () => {
  const legacy = JSON.stringify({ mode: 'pre', tag: 'next', initialVersions: {}, changesets: ['probe'] });
  for (const state of [legacy, '{"mode":"pre","tag":"next"}', 'invalid JSON']) {
    for (const changesets of [[], [['probe.md', '---\n"gpt-repo-mcp": patch\n---\nFixture.\n']]]) {
      withFixture(({ root, temporaryRoot }) => {
        writeFileSync(join(root, '.changeset', 'pre.json'), state);
        const before = snapshot(root);
        assert.throws(() => run(root, join(root, 'missing-cli'), temporaryRoot), /does not support \.changeset\/pre\.json/);
        assert.deepEqual(snapshot(root), before);
      }, { changesets });
    }
  }
});

test('rejects a dangling pre.json symlink before parsing malformed Markdown', () => {
  withFixture(({ root }) => {
    const path = join(root, '.changeset', 'pre.json');
    symlinkSync('missing.json', path);
    assert.throws(() => checkChangesetRelease({ rootDir: root }), /does not support \.changeset\/pre\.json/);
    assert.equal(readlinkSync(path), 'missing.json');
  }, { changesets: [['probe.md', 'invalid']] });
});

test('real Changesets status needs local main on a detached checkout with origin/main', () => {
  withFixture(({ root, temporaryRoot }) => {
    const cli = join(import.meta.dirname, '../../node_modules/@changesets/cli/bin.js');
    const git = (...args) => execFileSync('git', args, {
      cwd: root, encoding: 'utf8', timeout: 5000,
      env: { PATH: process.env.PATH, HOME: temporaryRoot, GIT_CONFIG_NOSYSTEM: '1' },
    }).trim();
    const commit = () => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
    git('init', '-q', '-b', 'candidate');
    git('add', 'package.json', 'package-lock.json', '.changeset');
    commit();
    const base = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/remotes/origin/main', base);
    git('checkout', '-q', '--detach');
    const directory = join(root, '.changeset');
    writeFileSync(join(directory, 'probe.md'), '---\n"gpt-repo-mcp": patch\n---\nFixture.\n');
    git('add', '.changeset');
    commit();
    const head = git('rev-parse', 'HEAD');
    const before = snapshot(directory);
    assert.throws(() => run(root, cli, temporaryRoot), /Changesets status failed/);
    git('branch', '--no-track', 'main', base);
    assert.deepEqual(run(root, cli, temporaryRoot).changesetFiles, ['probe']);
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.deepEqual(snapshot(directory), before);
    assert.deepEqual(readdirSync(temporaryRoot), ['repo']);
  });
});

test('ignores the pinned CLI reader filenames and hidden Markdown files', () => {
  const ignored = ['README.md', 'readme.MD', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.hidden.md'];
  withFixture(({ root }) => {
    for (const name of ignored) writeFileSync(join(root, '.changeset', name), 'not a changeset\n');
    assert.deepEqual(checkChangesetRelease({ rootDir: root }).changesetFiles, []);
  }, { status: EMPTY_STATUS });
});

test('fails closed when pinned Changesets status rejects malformed source metadata', () => {
  for (const contents of ['not frontmatter\n', '---\n"other-package": patch\n---\nSummary.\n']) {
    withFixture(({ root, cliPath, temporaryRoot }) => {
      assert.throws(() => run(root, cliPath, temporaryRoot), /Changeset bad-entry/);
      assert.deepEqual(readdirSync(temporaryRoot), ['repo']);
    }, {
      changesets: [['bad-entry.md', contents]],
      status: EMPTY_STATUS,
      failStatus: true,
    });
  }
});

test('rejects a release plan with wrong bump, version, ID, or incomplete fields', () => {
  const changesets = [['quiet-otters-patch.md', '---\n"gpt-repo-mcp": patch\n---\nSummary.\n']];
  const invalidPlans = [
    { releases: [] },
    { changesets: [], releases: [] },
    { changesets: [{ id: 'other', releases: [{ name: 'gpt-repo-mcp', type: 'patch' }] }], releases: [] },
    {
      changesets: [{ id: 'quiet-otters-patch', releases: [{ name: 'gpt-repo-mcp', type: 'minor' }] }],
      releases: [{ ...PATCH_STATUS.releases[0], type: 'minor', newVersion: '0.3.0' }],
    },
    {
      changesets: PATCH_STATUS.changesets,
      releases: [{ ...PATCH_STATUS.releases[0], newVersion: '0.2.2' }],
    },
    {
      changesets: PATCH_STATUS.changesets,
      releases: [{ ...PATCH_STATUS.releases[0], oldVersion: '0.1.0' }],
    },
    {
      changesets: PATCH_STATUS.changesets,
      releases: [{ ...PATCH_STATUS.releases[0], changesets: ['other'] }],
    },
    { ...PATCH_STATUS, preState: { mode: 'pre', tag: 'next' } },
  ];
  for (const status of invalidPlans) {
    withFixture(({ root, cliPath, temporaryRoot }) => {
      writeFileSync(join(root, '.changeset', 'quiet-otters-patch.md'), changesets[0][1]);
      assert.throws(() => run(root, cliPath, temporaryRoot), /ReleasePlan|exact on-disk|missing or duplicate|unsupported release list|unsupported package or bump|does not match|pre-release state/);
    }, { changesets, status });
  }
});

test('accepts the highest aggregate bump and binds all contributing changeset IDs', () => {
  const changesets = [
    ['quiet-otters-patch.md', '---\n"gpt-repo-mcp": patch\n---\nPatch.\n'],
    ['bright-geese-minor.md', '---\n"gpt-repo-mcp": minor\n---\nMinor.\n'],
  ];
  const status = {
    changesets: [
      { id: 'quiet-otters-patch', releases: [{ name: 'gpt-repo-mcp', type: 'patch' }] },
      { id: 'bright-geese-minor', releases: [{ name: 'gpt-repo-mcp', type: 'minor' }] },
    ],
    releases: [{
      name: 'gpt-repo-mcp', type: 'minor', oldVersion: '0.2.0', newVersion: '0.3.0',
      changesets: ['quiet-otters-patch', 'bright-geese-minor'],
    }],
  };
  withFixture(({ root, cliPath, temporaryRoot }) => {
    const result = run(root, cliPath, temporaryRoot);
    assert.deepEqual(result.changesetFiles, ['bright-geese-minor', 'quiet-otters-patch']);
  }, { changesets, status });
});

test('computes a major release version from the pinned status plan', () => {
  withFixture(({ root, cliPath, temporaryRoot }) => {
    const status = {
      changesets: [{ id: 'major-change', releases: [{ name: 'gpt-repo-mcp', type: 'major' }] }],
      releases: [{
        name: 'gpt-repo-mcp', type: 'major', oldVersion: '0.2.0', newVersion: '1.0.0',
        changesets: ['major-change'],
      }],
    };
    writeFileSync(join(root, 'fake-status.json'), JSON.stringify(status));
    assert.deepEqual(run(root, cliPath, temporaryRoot).changesetFiles, ['major-change']);
  }, { changesets: [['major-change.md', '---\n"gpt-repo-mcp": major\n---\nBreaking change.\n']] });
});

test('rejects a CLI version mismatch and status failure', () => {
  withFixture(({ root, cliPath, temporaryRoot }) => {
    writeFileSync(join(root, 'node_modules', '@changesets', 'cli', 'package.json'),
      '{"name":"@changesets/cli","version":"3.2.1","type":"module"}\n');
    assert.throws(() => run(root, cliPath, temporaryRoot), /exact root pin 3\.2\.0/);
  }, { changesets: [['quiet-otters-patch.md', '---\n"gpt-repo-mcp": patch\n---\nSummary.\n']] });
  withFixture(({ root, cliPath, temporaryRoot }) => {
    assert.throws(() => run(root, cliPath, temporaryRoot), /Changesets status failed/);
    assert.deepEqual(readdirSync(temporaryRoot), ['repo']);
  }, { changesets: [['quiet-otters-patch.md', '---\n"gpt-repo-mcp": patch\n---\nSummary.\n']], failStatus: true });
});

test('times out Changesets status and removes its temporary output directory', () => {
  withFixture(({ root, cliPath, temporaryRoot }) => {
    assert.throws(() => run(root, cliPath, temporaryRoot, { statusTimeoutMs: 100 }), /timed out after 100ms/);
    assert.deepEqual(readdirSync(temporaryRoot), ['repo']);
  }, {
    changesets: [['quiet-otters-patch.md', '---\n"gpt-repo-mcp": patch\n---\nSummary.\n']],
    sleepStatus: true,
  });
});
