import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import process from 'node:process';

// This script and its locked dependencies come from the protected first parent.
// Its index belongs to the disposable base worktree, never the PR checkout.
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 30_000 }).trim();
const { pull_request: pr } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const merge = process.env.GITHUB_SHA;
const base = git('rev-parse', 'HEAD');
if (pr.base.ref !== 'main' || pr.base.sha !== base || git('rev-parse', 'refs/heads/main') !== base
    || !/^[a-f0-9]{40}$/.test(merge) || git('show', '-s', '--format=%P', merge) !== base + ' ' + pr.head.sha) {
  throw new Error('Version comparison requires the exact main base and PR merge parents');
}
if (!Number.isSafeInteger(pr.base.repo.id) || pr.base.repo.id <= 0
    || pr.head.ref !== 'changeset-release/main' || pr.head.repo?.id !== pr.base.repo.id
    || pr.base.repo.full_name !== 'danielbyon/gpt-repo-mcp'
    || pr.user.login !== 'github-actions[bot]' || pr.user.id !== 41898282) {
  throw new Error('Only the same-repository Actions version PR may change the version');
}
git('merge-base', '--is-ancestor', base, pr.head.sha);
execFileSync(process.execPath, ['scripts/version-packages.mjs'], { stdio: 'inherit', timeout: 90_000 });
git('add', '--all');
const expected = git('write-tree');
if (git('rev-parse', merge + '^{tree}') !== expected || git('rev-parse', pr.head.sha + '^{tree}') !== expected) {
  throw new Error('Version PR head and merge must match the complete protected-base Changesets tree');
}
process.stdout.write('Verified protected-base version tree ' + expected + '\n');
