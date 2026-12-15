import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ProjectRequest } from '@multiharness/protocol';
import { ProjectGit } from '../src/runtime/projectGit.js';

function fixture(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mh-git-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'sample repo');
  const data = join(dir, 'state');
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  writeFileSync(join(cwd, 'file.txt'), 'original\n');
  writeFileSync(join(cwd, '.gitignore'), 'ignored\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('branch', 'feature');
  const gitService = new ProjectGit(cwd, data);
  const request = (action: ProjectRequest['action'], options: Partial<ProjectRequest> = {}) =>
    gitService.handle({ hostId: 'mac', cwd, action, ...options });
  return { dir, data, cwd, request, git };
}

test('Git groups nested paths and linked checkouts, creates a branch off a local remote ref and preserves it after removal', async t => {
  const { cwd, data, request, git } = fixture(t);
  mkdirSync(join(cwd, 'nested'));
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const summary = await request('inspect', { cwd: join(cwd, 'nested') });
  assert.equal(summary.root, cwd);
  assert.equal(summary.cwd, cwd);
  assert.equal(summary.branch, 'main');
  assert.equal(summary.branches.find(ref => ref.remote)?.name, 'origin/main');
  assert.equal(summary.branches.find(ref => ref.name === 'main')?.worktreePath, cwd);
  const created = await request('create', { branch: 'review/one', base: 'origin/main' });
  assert.notEqual(created.cwd, cwd);
  assert.equal(created.root, cwd);
  assert.equal(created.branch, 'review/one');
  assert.deepEqual(created.worktrees.map(tree => [tree.managed, tree.dirty]), [[false, false], [true, false]]);
  assert.equal(git('branch', '--show-current'), 'main');
  await assert.rejects(request('switch', { branch: 'review/one' }), /已在工作区/);
  const restarted = new ProjectGit(cwd, data);
  const removed = await restarted.handle({ action: 'remove', cwd: created.cwd, hostId: 'mac', worktreePath: created.cwd });
  assert.equal(removed.cwd, cwd);
  assert.equal(removed.worktrees.length, 1);
  assert.equal(existsSync(created.cwd), false);
  assert.equal(removed.branches.some(ref => ref.name === 'review/one'), true);
  const reused = await request('create', { branch: 'review/one', existing: true });
  assert.equal(reused.branch, 'review/one');
});

test('Git switch refuses dirty and active checkouts, diff includes staged and unstaged work and has a size bound', async t => {
  const { cwd, data, request, git } = fixture(t);
  const blocked = new ProjectGit(cwd, data, checkout => {
    assert.equal(checkout, cwd);
    throw new Error('active session');
  });
  await assert.rejects(blocked.handle({ action: 'switch', hostId: 'mac', cwd, branch: 'feature' }), /active session/);
  assert.equal((await request('switch', { branch: 'feature' })).branch, 'feature');
  writeFileSync(join(cwd, 'file.txt'), 'changed\n');
  git('commit', '-qam', 'feature');
  assert.match((await request('diff', { base: 'main' })).diff!, /\+changed/);
  writeFileSync(join(cwd, 'staged.txt'), 'staged content\n');
  git('add', 'staged.txt');
  writeFileSync(join(cwd, 'file.txt'), 'unstaged content\n');
  const summary = await request('diff');
  assert.equal(summary.worktrees[0].dirty, true);
  assert.match(summary.diff!, /\+staged content/);
  assert.match(summary.diff!, /\+unstaged content/);
  await assert.rejects(request('switch', { branch: 'main' }), /未提交/);
  writeFileSync(join(cwd, 'file.txt'), 'x'.repeat(500_000));
  const large = await request('diff');
  assert.equal(large.truncated, true);
  assert.ok(large.diff && Buffer.byteLength(large.diff) <= 192 * 1024);
});

test('Git removal is limited to managed clean checkouts and rejects ignored files, external worktrees and symlinks', async t => {
  const { cwd, data, request, git, dir } = fixture(t);
  const external = join(dir, 'external');
  git('worktree', 'add', '-q', external, 'feature');
  assert.deepEqual((await request('inspect')).worktrees.map(tree => tree.path), [cwd]);
  await assert.rejects(request('remove', { worktreePath: external }), /根目录/);
  await assert.rejects(request('remove', { worktreePath: cwd }), /只能移除/);
  const tree = (await request('create', { branch: 'isolated' })).cwd;
  const blocked = new ProjectGit(cwd, data, () => { throw new Error('active session'); });
  await assert.rejects(blocked.handle({ action: 'remove', hostId: 'mac', cwd, worktreePath: tree }), /active session/);
  const independent = new ProjectGit(dir);
  await assert.rejects(independent.handle({ hostId: 'mac', cwd, action: 'remove', worktreePath: tree }), /只能移除/);
  for (const name of ['ignored', 'untracked']) {
    writeFileSync(join(tree, name), 'preserve me');
    await assert.rejects(request('remove', { worktreePath: tree }), /无法移除/);
    assert.ok(existsSync(join(tree, name)));
    unlinkSync(join(tree, name));
  }
  git('-C', tree, 'update-index', '--assume-unchanged', 'file.txt');
  writeFileSync(join(tree, 'file.txt'), 'hidden work');
  await assert.rejects(request('remove', { worktreePath: tree }), /无法移除/);
  const alias = join(cwd, 'alias');
  symlinkSync(tree, alias, 'junction');
  await assert.rejects(request('remove', { worktreePath: alias }), /只能移除/);
  assert.ok(existsSync(tree));
});

test('Git handles ordinary directories and rejects option injection, unknown bases, root escapes and hook execution', async t => {
  const { cwd, dir, request, git } = fixture(t);
  const service = new ProjectGit(dir);
  assert.equal((await service.handle({ action: 'inspect', hostId: 'mac', cwd: dir })).git, false);
  await assert.rejects(request('inspect', { cwd: '..' }), /绝对目录/);
  const alias = join(cwd, 'escape');
  symlinkSync(dir, alias, 'junction');
  await assert.rejects(request('inspect', { cwd: alias }), /根目录/);
  unlinkSync(alias);
  for (const branch of ['--force', 'a/../b', 'refs/heads/main', '@{-1}', 'HEAD']) {
    await assert.rejects(request('create', { branch }), /分支名/);
  }
  await assert.rejects(request('create', { branch: 'evil', base: '--orphan' }), /基准分支/);
  const hooks = join(cwd, '.git', 'hooks');
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\ntouch hook-ran\n', { mode: 0o755 });
  git('config', 'core.hooksPath', hooks);
  git('config', 'diff.external', 'touch diff-ran');
  git('config', 'filter.fixture.clean', 'touch filter-ran; cat');
  git('config', 'filter.fixture.smudge', 'touch filter-ran; cat');
  writeFileSync(join(cwd, '.git', 'info', 'attributes'), '*.txt filter=fixture\n');
  assert.equal((await request('switch', { branch: 'feature' })).branch, 'feature');
  writeFileSync(join(cwd, 'file.txt'), 'change\n');
  assert.match((await request('diff')).diff!, /\+change/);
  for (const marker of ['hook-ran', 'filter-ran', 'diff-ran']) assert.ok(!existsSync(join(cwd, marker)));
  symlinkSync(dir, join(cwd, '.git', 'worktrees'), 'junction');
  await assert.rejects(request('create', { branch: 'blocked' }), /符号链接/);
});
