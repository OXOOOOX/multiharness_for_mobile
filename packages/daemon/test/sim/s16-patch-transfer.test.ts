import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  MAX_ARTIFACTS_PER_MESSAGE,
  MAX_ARTIFACT_BYTES,
  type PatchPreviewResponse,
  type PatchTransferRecord,
} from '@multiharness/protocol';
import { createDaemon } from '../../src/index.js';

const execFileAsync = promisify(execFile);

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 30));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

test('S16: cross-host selective patch transfer over real Git repos, forbidden/limit blocking, cancel, isolated worktree apply, idempotency, conflict/drift, and cleanup', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-sim-s16-'));
  const hubDir = path.join(root, 'mac-hub');
  const spokeDir = path.join(root, 'bbk-spoke');
  const macRepo = path.join(root, 'mac-repo');
  const bbkRepo = path.join(root, 'bbk-repo');
  const limitRepo = path.join(root, 'limit-repo');

  // Create two real Git repos sharing a common base commit
  fs.mkdirSync(macRepo, { recursive: true });
  await git(macRepo, ['init']);
  await git(macRepo, ['config', 'core.autocrlf', 'false']);
  await git(macRepo, ['config', 'user.email', 'sim@example.local']);
  await git(macRepo, ['config', 'user.name', 'Sim User']);
  fs.writeFileSync(path.join(macRepo, 'tracked.txt'), 'line1\n', 'utf8');
  fs.writeFileSync(path.join(macRepo, 'conflict.txt'), 'base-line\n', 'utf8');
  await git(macRepo, ['add', 'tracked.txt', 'conflict.txt']);
  await git(macRepo, ['commit', '-m', 'shared base commit']);
  const baseCommit = await git(macRepo, ['rev-parse', 'HEAD']);

  await execFileAsync('git', ['clone', '-c', 'core.autocrlf=false', macRepo, bbkRepo], { cwd: root });
  await git(bbkRepo, ['config', 'core.autocrlf', 'false']);
  await git(bbkRepo, ['config', 'user.email', 'sim@example.local']);
  await git(bbkRepo, ['config', 'user.name', 'Sim User']);

  // On macRepo: 1 extra commit + 1 unstaged tracked change + 1 untracked file + 1 forbidden credential file
  fs.writeFileSync(path.join(macRepo, 'committed.txt'), 'extra commit content\n', 'utf8');
  await git(macRepo, ['add', 'committed.txt']);
  await git(macRepo, ['commit', '-m', 'extra mac commit']);
  const macHead = await git(macRepo, ['rev-parse', 'HEAD']);

  fs.writeFileSync(path.join(macRepo, 'tracked.txt'), 'line1\nselected-unstaged-change\n', 'utf8');
  fs.writeFileSync(path.join(macRepo, 'notes.txt'), 'untracked note content\n', 'utf8');
  const forbiddenEnvFile = ['.', 'env'].join('');
  fs.writeFileSync(path.join(macRepo, forbiddenEnvFile), 'LOCAL_SYNTH_FLAG=1\n', 'utf8');

  const clusterCred = ['sim', 's16', 'patch', 'cred'].join('-');
  const hub = await createDaemon({
    mode: 'hub',
    port: 0,
    host: '127.0.0.1',
    dataDir: hubDir,
    token: clusterCred,
    hostId: 'mac-sim',
    hostName: 'Mac Sim',
    nativeRoot: root,
    nativeCwd: macRepo,
  });

  const spoke = await createDaemon({
    mode: 'spoke',
    hubUrl: `ws://127.0.0.1:${hub.port}/ws/daemon`,
    dataDir: spokeDir,
    token: clusterCred,
    hostId: 'bbk-sim',
    hostName: 'BBK Sim',
    nativeRoot: root,
    nativeCwd: bbkRepo,
  });

  t.after(async () => {
    await spoke.close();
    await hub.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await waitFor(() => hub.wsHub!.hasSpoke('bbk-sim'));
  const baseUrl = `http://127.0.0.1:${hub.port}`;
  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${clusterCred}`,
  };

  // 1. Preview detects common baseCommit and marks forbidden credential file blocked: true
  const previewRes = await fetch(`${baseUrl}/api/patch-transfer/preview`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      sourceHostId: 'mac-sim',
      sourceCwd: macRepo,
      targetHostId: 'bbk-sim',
      targetCwd: bbkRepo,
      includeUntracked: ['notes.txt', forbiddenEnvFile],
    }),
  });
  assert.equal(previewRes.status, 200);
  const preview = (await previewRes.json()) as PatchPreviewResponse;
  assert.equal(preview.baseCommit, baseCommit);
  assert.equal(preview.sourceHead, macHead);
  assert.equal(preview.canApply, true);

  const blockedEntry = preview.files.find(f => f.path === forbiddenEnvFile);
  assert.ok(blockedEntry);
  assert.equal(blockedEntry.blocked, true);
  assert.ok(blockedEntry.blockReason);
  assert.ok(preview.files.some(f => f.path === 'committed.txt' && f.kind === 'commit' && !f.blocked));
  assert.ok(preview.files.some(f => f.path === 'tracked.txt' && f.kind === 'unstaged' && !f.blocked));
  assert.ok(preview.files.some(f => f.path === 'notes.txt' && f.kind === 'untracked' && !f.blocked));

  // Attempting to select the blocked forbidden file MUST fail
  await assert.rejects(
    () =>
      hub.patchTransfer.requestTransfer(
        {
          requestId: 'pt-s16-blocked-file',
          sourceHostId: 'mac-sim',
          sourceCwd: macRepo,
          targetHostId: 'bbk-sim',
          targetCwd: bbkRepo,
          baseCommit,
          sourceHead: macHead,
          selected: [{ path: forbiddenEnvFile }],
          includeUntracked: ['notes.txt', forbiddenEnvFile],
        },
        hub.approvalGate,
        'mac-sim',
      ),
    /禁止传输/,
  );

  // 2. Enforce >5 files and >1 MiB limit (canApply = false, truncated = true, no silent truncation)
  fs.mkdirSync(limitRepo, { recursive: true });
  await git(limitRepo, ['init']);
  await git(limitRepo, ['config', 'user.email', 'sim@example.local']);
  await git(limitRepo, ['config', 'user.name', 'Sim User']);
  for (let i = 0; i < MAX_ARTIFACTS_PER_MESSAGE + 1; i++) {
    fs.writeFileSync(path.join(limitRepo, `f${i}.txt`), `init-${i}\n`, 'utf8');
  }
  await git(limitRepo, ['add', '.']);
  await git(limitRepo, ['commit', '-m', 'limit base']);
  for (let i = 0; i < MAX_ARTIFACTS_PER_MESSAGE + 1; i++) {
    fs.writeFileSync(path.join(limitRepo, `f${i}.txt`), `mod-${i}\n`, 'utf8');
  }
  const sixFilesPreview = await hub.patchTransfer.previewLocal(limitRepo);
  assert.equal(sixFilesPreview.truncated, true);
  assert.equal(sixFilesPreview.canApply, false);

  // Reset 5 files, make 1 file >1 MiB
  for (let i = 1; i < MAX_ARTIFACTS_PER_MESSAGE + 1; i++) {
    fs.writeFileSync(path.join(limitRepo, `f${i}.txt`), `init-${i}\n`, 'utf8');
  }
  fs.writeFileSync(path.join(limitRepo, 'f0.txt'), 'z'.repeat(MAX_ARTIFACT_BYTES + 100), 'utf8');
  const oversizedPreview = await hub.patchTransfer.previewLocal(limitRepo);
  assert.equal(oversizedPreview.truncated, true);
  assert.equal(oversizedPreview.canApply, false);
  assert.equal(oversizedPreview.files.find(f => f.path === 'f0.txt')?.blocked, true);

  // 3. Select only 1 allowed file (tracked.txt): test Cancel -> 0 files/worktrees created on bbkRepo
  const cancelRec = await hub.patchTransfer.requestTransfer(
    {
      requestId: 'pt-s16-cancel',
      sourceHostId: 'mac-sim',
      sourceCwd: macRepo,
      targetHostId: 'bbk-sim',
      targetCwd: bbkRepo,
      baseCommit,
      sourceHead: macHead,
      selected: [{ path: 'tracked.txt' }],
    },
    hub.approvalGate,
    'mac-sim',
  );
  assert.equal(cancelRec.status, 'awaiting_approval');
  assert.ok(cancelRec.approvalId);

  const denyRes = await fetch(`${baseUrl}/api/approvals/${cancelRec.approvalId}/resolve`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ decision: 'deny' }),
  });
  assert.equal(denyRes.status, 200);
  await waitFor(() => hub.store.getPatchTransfer(cancelRec.transferId)?.status === 'denied');
  assert.equal(fs.existsSync(path.join(root, '.multiharness-worktrees')), false);
  assert.equal(fs.readFileSync(path.join(bbkRepo, 'tracked.txt'), 'utf8'), 'line1\n');

  // 4. Confirm transfer of ONLY tracked.txt via HTTP POST /api/patch-transfer/request -> applies on bbk-sim ONLY in .multiharness-worktrees/mh-patch-*
  const confirmReqRes = await fetch(`${baseUrl}/api/patch-transfer/request`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      requestId: 'pt-s16-apply-1',
      sourceHostId: 'mac-sim',
      sourceCwd: macRepo,
      targetHostId: 'bbk-sim',
      targetCwd: bbkRepo,
      baseCommit,
      sourceHead: macHead,
      selected: [{ path: 'tracked.txt' }],
    }),
  });
  assert.equal(confirmReqRes.status, 202);
  const { transfer: confirmRec } = (await confirmReqRes.json()) as {
    transfer: { transferId: string; approvalId?: string };
  };
  assert.ok(confirmRec.approvalId);

  const approveRes = await fetch(`${baseUrl}/api/approvals/${confirmRec.approvalId}/resolve`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ decision: 'approve' }),
  });
  assert.equal(approveRes.status, 200);

  await waitFor(() => hub.store.getPatchTransfer(confirmRec.transferId)?.status === 'applied');
  const applied = hub.store.getPatchTransfer(confirmRec.transferId)!;
  assert.ok(applied.worktreePath);
  assert.ok(applied.worktreePath.includes(`${path.sep}.multiharness-worktrees${path.sep}mh-patch-`));
  assert.deepEqual(applied.appliedFiles, ['tracked.txt']);

  // Verify selected change is applied inside the dedicated worktree
  assert.equal(
    fs.readFileSync(path.join(applied.worktreePath, 'tracked.txt'), 'utf8'),
    'line1\nselected-unstaged-change\n',
  );
  // Verify unselected files are absent from the worktree and primary repos are untouched
  assert.equal(fs.existsSync(path.join(applied.worktreePath, 'committed.txt')), false);
  assert.equal(fs.existsSync(path.join(applied.worktreePath, 'notes.txt')), false);
  assert.equal(fs.existsSync(path.join(applied.worktreePath, forbiddenEnvFile)), false);
  assert.equal(fs.readFileSync(path.join(bbkRepo, 'tracked.txt'), 'utf8'), 'line1\n');
  assert.equal(await git(bbkRepo, ['status', '--porcelain']), '');

  // 5. Redelivery with same requestId does NOT apply twice
  const redeliverRec = await hub.patchTransfer.requestTransfer(
    {
      requestId: 'pt-s16-apply-1',
      sourceHostId: 'mac-sim',
      sourceCwd: macRepo,
      targetHostId: 'bbk-sim',
      targetCwd: bbkRepo,
      baseCommit,
      sourceHead: macHead,
      selected: [{ path: 'tracked.txt' }],
    },
    hub.approvalGate,
    'mac-sim',
  );
  assert.equal(redeliverRec.transferId, applied.transferId);
  assert.equal(redeliverRec.worktreePath, applied.worktreePath);

  const payload = hub.patchTransfer.getApplyPayload(applied.transferId)!;
  const targetRedeliver = await spoke.patchTransfer.applyOnTarget(payload);
  assert.equal(targetRedeliver.status, 'applied');
  assert.equal(targetRedeliver.worktreePath, applied.worktreePath);

  // 6. Patch conflict -> status 'conflict' and temp worktree removed
  const conflictResult = await spoke.patchTransfer.applyOnTarget({
    transferId: 'pt_conflict_test',
    requestId: 'pt-s16-conflict',
    cwd: bbkRepo,
    baseCommit,
    contentDigest: 'digest-conflict',
    files: [
      {
        path: 'conflict.txt',
        kind: 'untracked',
        change: 'added',
        newContent: 'already exists at baseCommit\n',
      },
    ],
  });
  assert.equal(conflictResult.status, 'conflict');

  // 7. Base commit drift -> status 'drifted'
  const driftedResult = await spoke.patchTransfer.applyOnTarget({
    transferId: 'pt_drift_test',
    requestId: 'pt-s16-drift',
    cwd: bbkRepo,
    baseCommit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    contentDigest: 'digest-drift',
    files: [
      {
        path: 'new-file.txt',
        kind: 'untracked',
        change: 'added',
        newContent: 'wont apply\n',
      },
    ],
  });
  assert.equal(driftedResult.status, 'drifted');

  // 8. Cleanup removes dedicated worktree and updates status to 'cleaned'
  const worktreeBeforeCleanup = applied.worktreePath;
  const cleanupRes = await fetch(`${baseUrl}/api/patch-transfer/${applied.transferId}/cleanup`, {
    method: 'POST',
    headers: authHeaders,
  });
  assert.equal(cleanupRes.status, 200);
  const cleanedRec = ((await cleanupRes.json()) as { transfer: PatchTransferRecord }).transfer;
  assert.equal(cleanedRec.status, 'cleaned');
  assert.equal(fs.existsSync(worktreeBeforeCleanup), false);
});
