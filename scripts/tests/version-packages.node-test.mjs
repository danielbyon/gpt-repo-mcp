import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import process from 'node:process';
import { load } from 'js-yaml';

const plugin = 'plugins/gpt-repo-mcp/plugin.json';
const skill = 'plugins/gpt-repo-mcp/skills/gpt-repo-mcp/SKILL.md';
const files = [
  '.gitignore', '.changeset/config.json', 'package.json', 'package-lock.json', 'CHANGELOG.md',
  'scripts/check-changeset-release.mjs', 'scripts/sync-release-version.mjs',
  'scripts/version-packages.mjs', 'scripts/check-version-pr.mjs', plugin, skill,
];
const patch = '.changeset/fixture-patch.md';
const minor = '.changeset/fixture-minor.md';
const repository = { id: 123, full_name: 'danielbyon/gpt-repo-mcp' };

function fixture(t, bumps = ['patch'], withReadme = false) {
  const dir = mkdtempSync(join(tmpdir(), 'grm-version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'source');
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_DATE: '2020-01-02T03:04:05Z',
    GIT_COMMITTER_DATE: '2020-01-02T03:04:05Z',
    CI: 'true',
    npm_config_offline: 'true',
  };
  const path = name => join(cwd, name);
  const read = name => readFileSync(path(name), 'utf8');
  const write = (name, value) => writeFileSync(path(name), value);
  const json = name => JSON.parse(read(name));
  const update = (name, change) => {
    const data = json(name);
    change(data);
    write(name, JSON.stringify(data, null, 2) + '\n');
  };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const useCli = root => {
    mkdirSync(join(root, 'node_modules'));
    symlinkSync(resolve('node_modules/@changesets'), join(root, 'node_modules/@changesets'), 'junction');
  };
  for (const name of files) {
    mkdirSync(dirname(path(name)), { recursive: true });
    copyFileSync(name, path(name));
  }
  useCli(cwd);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  for (const bump of bumps) {
    write('.changeset/fixture-' + bump + '.md', '---\n"gpt-repo-mcp": ' + bump + '\n---\n\nSynthetic ' + bump + ' note.\n');
  }
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'Synthetic base');
    return git('rev-parse', 'HEAD');
  };
  if (withReadme) write('.changeset/README.md', 'Notes\n');
  const base = commit();
  const generate = () => spawnSync(process.execPath, ['scripts/version-packages.mjs'], { cwd, env, encoding: 'utf8' });
  const checkPlan = () => spawnSync(process.execPath, ['scripts/check-changeset-release.mjs'], { cwd, env, encoding: 'utf8' });
  let count = 0;
  function verify(editEvent = () => {}, parent = base, mergeTree, workflow = false) {
    git('add', '-A');
    const tree = git('write-tree');
    const head = git('commit-tree', tree, '-p', parent, '-m', 'Version');
    const merge = git('commit-tree', mergeTree ?? tree, '-p', base, '-p', head, '-m', 'Test merge');
    const pr = {
      user: { id: 41898282, login: 'github-actions[bot]' },
      base: { ref: 'main', sha: base, repo: repository },
      head: { ref: 'changeset-release/main', sha: head, repo: { ...repository } },
    };
    editEvent(pr);
    const event = join(dir, 'event.json');
    writeFileSync(event, JSON.stringify({ pull_request: pr }));
    if (workflow) {
      const steps = load(readFileSync('.github/workflows/ci.yml', 'utf8')).jobs['release-candidate-validation'].steps;
      const step = steps.find(s => s.name === 'Verify version PR from protected main');
      assert.equal(step.if, "github.event_name == 'pull_request'");
      assert.ok(steps.indexOf(step) < steps.findIndex(s => s.run?.startsWith('npm ci')));
      git('checkout', '-q', '--detach', merge);
      // Exercise the actual routing and worktree script offline. Supply the already
      // installed CLI in place of downloading the base lockfile a second time.
      const offline = [
        'npm() {',
        '  [[ "$*" == "ci --ignore-scripts --engine-strict" ]] || return 1',
        '  mkdir node_modules && ln -s "$CLI_DIR" node_modules/@changesets',
        '}',
      ].join('\n');
      return spawnSync('bash', ['-c', offline + '\n' + step.run], {
        cwd, encoding: 'utf8',
        env: { ...env, GITHUB_EVENT_PATH: event, GITHUB_SHA: merge, GITHUB_BASE_REF: 'main',
          GITHUB_HEAD_REF: pr.head.ref, RUNNER_TEMP: dir, CLI_DIR: resolve('node_modules/@changesets') },
      });
    }
    const checkout = join(dir, 'base-' + count++);
    git('worktree', 'add', '--quiet', '--detach', checkout, base);
    useCli(checkout);
    return spawnSync(process.execPath, ['scripts/check-version-pr.mjs'], {
      cwd: checkout, env: { ...env, GITHUB_SHA: merge, GITHUB_EVENT_PATH: event }, encoding: 'utf8',
    });
  }
  return { read, write, json, update, path, git, commit, generate, checkPlan, verify, base };
}

function rejects(result, reason) {
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, reason);
}

for (const bumps of [['patch'], ['patch', 'minor']]) {
  test('regenerates the full protected-base tree with the pinned CLI: ' + bumps.join('+'), t => {
    const f = fixture(t, bumps);
    const before = f.json('package-lock.json');
    const [major, minorVersion, patchVersion] = before.version.split('.').map(Number);
    const next = bumps.includes('minor') ? [major, minorVersion + 1, 0] : [major, minorVersion, patchVersion + 1];
    const version = next.join('.');
    const result = f.generate();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.json('package.json').version, version);
    before.version = before.packages[''].version = version;
    assert.equal(f.read('package-lock.json'), JSON.stringify(before, null, 2) + '\n');
    assert.equal(f.json(plugin).version, version);
    assert.deepEqual(f.read(skill).split('\n').filter(line => line.startsWith('Release SemVer:')),
      ['Release SemVer: ' + version]);
    for (const bump of bumps) {
      assert.equal(existsSync(f.path('.changeset/fixture-' + bump + '.md')), false);
      assert.ok(f.read('CHANGELOG.md').includes('Synthetic ' + bump + ' note.'));
    }
    assert.ok(f.read('CHANGELOG.md').includes('## ' + version + '\n'));
    const check = f.verify();
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /Verified protected-base version tree/);
    assert.equal(f.git('tag', '--list'), '');
  });
}

test('no pending bump cannot backfill an existing version', t => {
  const f = fixture(t, []);
  rejects(f.generate(), /No pending root release/);
  assert.equal(f.git('status', '--porcelain'), '');
  assert.equal(f.git('tag', '--list'), '');
});

test('rejects non-canonical plugin manifest bytes before version generation', t => {
  const f = fixture(t);
  f.write(plugin, f.read(plugin).trimEnd());
  f.git('add', plugin);
  f.git('commit', '-qm', 'Non-canonical plugin manifest formatting');

  rejects(f.generate(), /Unexpected JSON formatting or duplicate keys: plugins\/gpt-repo-mcp\/plugin\.json/);
  assert.equal(f.git('status', '--porcelain'), '');
  assert.equal(f.git('tag', '--list'), '');
  assert.ok(existsSync(f.path(patch)));
});

test('rejects an internally consistent wrong version, including when all Skill fields agree', t => {
  const f = fixture(t);
  assert.equal(f.generate().status, 0);
  const wrong = '99.99.99';
  f.update('package.json', p => { p.version = wrong; });
  f.update('package-lock.json', l => { l.version = l.packages[''].version = wrong; });
  rejects(f.verify(), /complete protected-base Changesets tree/);
  f.update(plugin, p => { p.version = wrong; });
  f.write(skill, f.read(skill).replace(/^Release SemVer:.*$/m, 'Release SemVer: ' + wrong));
  rejects(f.verify(), /complete protected-base Changesets tree/);
});

test('rejects stale metadata, unconsumed entries, dependency drift and unrelated edits independently', t => {
  const f = fixture(t, ['minor', 'patch']);
  const prior = Object.fromEntries([plugin, skill, minor, patch].map(name => [name, f.read(name)]));
  assert.equal(f.generate().status, 0);
  for (const name of [plugin, skill, minor, patch, 'CHANGELOG.md', 'package-lock.json', 'scripts/version-packages.mjs']) {
    const saved = existsSync(f.path(name)) ? f.read(name) : null;
    if (name === 'package-lock.json') {
      f.update(name, lock => { lock.packages['node_modules/typescript'].resolved += '-different'; });
    } else {
      f.write(name, prior[name] ?? saved + '\n');
    }
    rejects(f.verify(), /complete protected-base Changesets tree/);
    if (saved === null) rmSync(f.path(name));
    else f.write(name, saved);
  }
});

test('rejects missing or conflicting original metadata before consuming changesets', t => {
  for (const change of ['marker missing', 'marker duplicate', 'marker indented duplicate', 'marker malformed', 'lock', 'plugin']) {
    const f = fixture(t);
    if (change === 'lock') f.update('package-lock.json', l => { delete l.packages[''].version; });
    else if (change === 'plugin') f.update(plugin, p => { p.version = '99.0.0'; });
    else if (change === 'marker indented duplicate') {
      f.write(skill, f.read(skill).replace(/^Release SemVer:.*$/m, '$&\n  $&'));
    }
    else f.write(skill, f.read(skill).replace(/^Release SemVer:.*$/m, {
      'marker missing': '', 'marker duplicate': '$&\n$&', 'marker malformed': 'Release SemVer: x',
    }[change]));
    f.commit();
    rejects(f.generate(), /marker|lockfile versions|Plugin does not match/);
    assert.equal(f.git('status', '--porcelain'), '');
    assert.ok(existsSync(f.path(patch)));
  }
});

test('rejects missing, automatic or unsupported Changesets formatting before version generation', t => {
  for (const format of [undefined, 'auto', 'unsupported']) {
    const f = fixture(t);
    f.update('.changeset/config.json', config => {
      if (format === undefined) delete config.format;
      else config.format = format;
    });
    f.commit();

    rejects(f.generate(), /Changesets config must set format to false/);
    assert.equal(f.git('status', '--porcelain'), '');
    assert.ok(existsSync(f.path(patch)));
  }
});

test('format false keeps generated version tree independent of parent Prettier config', t => {
  const plain = fixture(t);
  const parentFormatter = fixture(t);
  assert.equal(plain.base, parentFormatter.base, 'fixture source commits must match');
  writeFileSync(join(parentFormatter.path('..'), '.prettierrc.json'), '{"singleQuote":true}\n');

  for (const f of [plain, parentFormatter]) {
    const result = f.generate();
    assert.equal(result.status, 0, result.stderr);
    f.git('add', '-A');
  }

  assert.equal(plain.git('write-tree'), parentFormatter.git('write-tree'));
});

test('binds event identities, PR author, source repository, branch and exact base', t => {
  const f = fixture(t);
  assert.equal(f.generate().status, 0);
  for (const edit of [
    pr => { pr.head.repo.id++; }, pr => { pr.user.id++; }, pr => { pr.head.ref = 'ordinary'; },
  ]) rejects(f.verify(edit), /same-repository Actions version PR/);
  for (const edit of [pr => { pr.base.sha = pr.head.sha; }, pr => { pr.head.sha = pr.base.sha; }]) {
    rejects(f.verify(edit), /exact main base and PR merge parents/);
  }
});

test('rejects a stale source parent and a merge tree that differs from the generated head', t => {
  const f = fixture(t);
  assert.equal(f.generate().status, 0);
  const baseTree = f.git('rev-parse', 'HEAD^{tree}');
  const stale = f.git('commit-tree', baseTree, '-m', 'Another history');
  rejects(f.verify(undefined, stale), /merge-base --is-ancestor/);
  rejects(f.verify(undefined, f.base, baseTree), /complete protected-base Changesets tree/);
});

test('an existing or higher final tag vetoes generation without changing any ref', t => {
  for (const offset of [1, 10]) {
    const f = fixture(t);
    const parts = f.json('package.json').version.split('.').map(Number);
    parts[2] += offset;
    f.git('tag', 'v' + parts.join('.'), f.base);
    const refs = f.git('show-ref');
    rejects(f.generate(), /Existing or newer version tag/);
    assert.equal(f.git('show-ref'), refs);
    assert.equal(f.git('status', '--porcelain'), '');
  }
});

test('CI reserves version changes and the release branch for exact generated trees', t => {
  const ordinary = pr => { pr.head.ref = 'feature'; };
  for (const scenario of ['ordinary', 'generated', 'manual', 'reserved-no-bump', 'incomplete']) {
    const f = fixture(t);
    if (scenario === 'ordinary') f.write('README.md', 'Ordinary revision\n');
    else if (scenario === 'reserved-no-bump') rmSync(f.path(patch));
    else {
      assert.equal(f.generate().status, 0);
      if (scenario === 'incomplete') f.git('restore', 'CHANGELOG.md');
    }
    const regular = scenario === 'ordinary' || scenario === 'manual';
    const result = f.verify(regular ? ordinary : undefined, f.base, undefined, true);
    if (scenario === 'manual') {
      rejects(result, /same-repository Actions version PR/);
    } else if (scenario === 'reserved-no-bump' || scenario === 'incomplete') {
      rejects(result, /complete protected-base Changesets tree/);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.includes('Verified protected-base version tree'), scenario === 'generated');
    }
    assert.equal(f.git('worktree', 'list', '--porcelain').split('worktree ').length, 2);
  }
});

test('ordinary withdrawal still validates the remaining Changesets plan', t => {
  for (const remaining of ['none', 'valid', 'invalid']) {
    const f = fixture(t, remaining === 'none' ? ['patch'] : ['patch', 'minor']);
    rmSync(f.path(patch));
    if (remaining === 'invalid') f.write(minor, 'Missing frontmatter\n');
    const route = f.verify(pr => { pr.head.ref = 'withdraw'; }, f.base, undefined, true);
    assert.equal(route.status, 0, route.stderr);
    assert.doesNotMatch(route.stdout, /Verified protected-base version tree/);
    const plan = f.checkPlan();
    if (remaining === 'invalid') rejects(plan, /fixture-minor must start with YAML frontmatter/);
    else assert.equal(plan.status, 0, plan.stderr);
  }
});

function nextPatch(f) {
  const parts = f.json('package.json').version.split('.').map(Number);
  parts[2]++;
  return parts.join('.');
}

test('rejects existing target headings in dated and undated changelog formats', t => {
  for (const heading of ['## X - 2026-12-23', '## X', '## [X]', '## [X] - 2026-12-23']) {
    const f = fixture(t);
    f.write('CHANGELOG.md', f.read('CHANGELOG.md') + '\n' + heading.replace('X', nextPatch(f)) + '\r\n');
    f.commit();
    rejects(f.generate(), /already contains/);
    assert.equal(f.git('status', '--porcelain'), '');
  }
});

test('preserves adjacent changelog versions and consumes a Unicode changeset filename', t => {
  const f = fixture(t);
  f.git('mv', patch, '.changeset/旅.md');
  const adjacent = '## ' + nextPatch(f) + '0 - 2026-12-23';
  f.write('CHANGELOG.md', f.read('CHANGELOG.md') + '\n' + adjacent + '\n');
  f.commit();
  const result = f.generate();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(f.read('CHANGELOG.md').includes(adjacent));
});

test('removing ignored Changesets documentation does not require a version PR', t => {
  const f = fixture(t, ['patch'], true);
  rmSync(f.path('.changeset/README.md'));
  const result = f.verify(pr => { pr.head.ref = 'docs'; }, f.base, undefined, true);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.includes('Verified protected-base version tree'), false);
});
