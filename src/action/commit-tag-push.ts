/**
 * Pushes the release commit and tag and records the refs needed for rollback.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

try {
  commitTagAndPush();
} catch (error) {
  console.error(`::error::${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}

function commitTagAndPush() {
  const { VERSION, GITHUB_OUTPUT, CHANGELOG_UPDATED } = process.env;
  if (!VERSION || !GITHUB_OUTPUT) throw new Error('VERSION and GITHUB_OUTPUT are required');

  const tag = `v${VERSION}`;
  const tagRef = `refs/tags/${tag}`;
  const branchRef = findBranchRef();
  const previousSha = checkRemoteRefs(branchRef, tagRef);

  runGit('add', 'package.json', 'package-lock.json');
  if (CHANGELOG_UPDATED === 'true') runGit('add', 'CHANGELOG.md');
  runGit('commit', '--no-verify', '-m', tag);
  runGit('tag', tag);

  const releaseSha = readGit('rev-parse', 'HEAD');
  const tagSha = readGit('rev-parse', tagRef);
  runGit('push', '--atomic', '--no-verify', '--no-follow-tags',
    `--force-with-lease=${branchRef}:${previousSha}`,
    `--force-with-lease=${tagRef}:`,
    'origin', `${releaseSha}:${branchRef}`, `${tagRef}:${tagRef}`);

  appendFileSync(GITHUB_OUTPUT, [
    `branch-ref=${branchRef}`,
    `previous-sha=${previousSha}`,
    `release-sha=${releaseSha}`,
    `tag-ref=${tagRef}`,
    `tag-sha=${tagSha}`,
    '',
  ].join('\n'));
}

function findBranchRef() {
  const result = spawnSync('git', ['symbolic-ref', '--quiet', 'HEAD'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  });
  const branchRef = result.status === 0 ? result.stdout.trim() : process.env.GITHUB_REF;
  if (!branchRef?.startsWith('refs/heads/')) throw new Error('Release requires a branch checkout');
  return branchRef;
}

function checkRemoteRefs(branchRef: string, tagRef: string) {
  const remoteRefs = new Map<string, string>();
  const refs = readGit('ls-remote', '--refs', 'origin', branchRef, tagRef);
  for (const line of refs.split('\n')) {
    const [sha, ref] = line.split('\t');
    if (ref) remoteRefs.set(ref, sha);
  }
  if (remoteRefs.has(tagRef)) throw new Error(`Release tag already exists on origin: ${tagRef}`);

  const previousSha = remoteRefs.get(branchRef) ?? '';
  if (previousSha) {
    const result = spawnSync('git', ['merge-base', '--is-ancestor', previousSha, 'HEAD'], { stdio: 'inherit' });
    if (result.status !== 0) throw new Error(`The checkout is behind or diverged from ${branchRef} on origin`);
  }
  return previousSha;
}

function readGit(...args: string[]) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

function runGit(...args: string[]) {
  execFileSync('git', args, { stdio: 'inherit' });
}
