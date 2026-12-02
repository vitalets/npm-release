import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const actionPath = fileURLToPath(new URL('../', import.meta.url));
const { runs: { steps } } = parse(readFileSync(join(actionPath, 'action.yml'), 'utf8'));

test('a failed publish restores the branch and tag so a retry uses the same version', context => {
  const repo = createRepository(context);
  const release = repo.prepareRelease();
  assert.equal(repo.remoteRef('refs/tags/v1.0.1'), release['release-sha']);

  const rollback = repo.rollback(release, { error: { code: 'E404' } });
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.equal(repo.remoteRef('refs/heads/main'), repo.originalSha);
  assert.equal(repo.remoteRef('refs/tags/v1.0.1'), '');

  repo.git('fetch', '--prune', '--prune-tags', 'origin');
  repo.git('reset', '--hard', 'origin/main');
  assert.equal(repo.prepareRelease()['tag-ref'], 'refs/tags/v1.0.1');
});

test('rollback preserves the refs if npm has the version or the lookup is inconclusive', context => {
  const repo = createRepository(context);
  const release = repo.prepareRelease();

  assert.equal(repo.rollback(release, '1.0.1').outputs['published-version'], 'present');
  assert.equal(repo.rollback(release, { error: { code: 'E503' } }).outputs['published-version'], 'unknown');
  assert.equal(repo.remoteRef('refs/heads/main'), release['release-sha']);
  assert.equal(repo.remoteRef('refs/tags/v1.0.1'), release['tag-sha']);
});

test('rollback leaves the tag intact if the branch advanced', context => {
  const repo = createRepository(context);
  const release = repo.prepareRelease();
  repo.git('commit', '--allow-empty', '-m', 'foo');
  const newerSha = repo.git('rev-parse', 'HEAD');
  repo.git('push', 'origin', 'main');

  assert.equal(repo.rollback(release, { error: { code: 'E404' } }).status, 1);
  assert.equal(repo.remoteRef('refs/heads/main'), newerSha);
  assert.equal(repo.remoteRef('refs/tags/v1.0.1'), release['tag-sha']);
});

function createRepository(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'npm-release-test-'));
  context.after(() => rmSync(root, { force: true, recursive: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git('init', '--bare', 'remote.git');
  git('init', '-b', 'main');
  git('config', 'user.name', 'foo');
  git('config', 'user.email', 'foo@example.com');
  git('config', 'commit.gpgSign', 'false');
  git('config', 'tag.gpgSign', 'false');
  git('remote', 'add', 'origin', join(root, 'remote.git'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: '@foo/bar',
    version: '1.0.0',
    publishConfig: { registry: 'https://example.com' },
  }));
  writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3}');
  git('add', 'package.json', 'package-lock.json');
  git('commit', '-m', 'Initial commit');
  git('push', 'origin', 'main');
  const originalSha = git('rev-parse', 'HEAD');

  writeFileSync(join(bin, 'npm'), `#!/usr/bin/env bash
[[ "$1" == view && "$2" == '@foo/bar@1.0.1' && " $* " == *' --registry=https://example.com '* ]] || exit 2
printf '%s\\n' "$NPM_RESPONSE"
exit "$NPM_STATUS"
`, { mode: 0o755 });

  const run = (id: string, env: NodeJS.ProcessEnv) => {
    const { run: script } = steps.find((step: { id?: string }) => step.id === id);
    const output = join(root, 'output');
    const githubEnv = join(root, 'env');
    writeFileSync(output, '');
    writeFileSync(githubEnv, '');
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
      cwd: root, encoding: 'utf8',
      env: { ...process.env, GITHUB_ACTION_PATH: actionPath, GITHUB_OUTPUT: output, GITHUB_ENV: githubEnv, ...env },
    });
    return { ...result, outputs: readKeyValues(output), env: readKeyValues(githubEnv) };
  };

  return {
    git,
    originalSha,
    remoteRef: (ref: string) => git('ls-remote', '--refs', 'origin', ref).split('\t')[0],
    prepareRelease: () => {
      const bump = run('bump-version', { CHANNEL: 'stable', VERSION_INCREMENT: 'patch' });
      assert.equal(bump.status, 0, bump.stderr);
      const commit = run('commit-release', { VERSION: bump.env.VERSION, CHANGELOG_UPDATED: 'false' });
      assert.equal(commit.status, 0, commit.stderr);
      return commit.outputs;
    },
    rollback: (release: Record<string, string>, response: { error: { code: string } } | string) =>
      run('rollback-release', {
        VERSION: release['tag-ref'].replace('refs/tags/v', ''),
        BRANCH_REF: release['branch-ref'],
        PREVIOUS_SHA: release['previous-sha'],
        RELEASE_SHA: release['release-sha'],
        TAG_REF: release['tag-ref'],
        TAG_SHA: release['tag-sha'],
        PATH: bin + delimiter + process.env.PATH,
        NPM_RESPONSE: JSON.stringify(response),
        NPM_STATUS: typeof response === 'string' ? '0' : '1',
      }),
  };
}

function readKeyValues(file: string): Record<string, string> {
  const lines = readFileSync(file, 'utf8').trimEnd().split('\n').filter(Boolean);
  return Object.fromEntries(lines.map(line => line.split('=')));
}
