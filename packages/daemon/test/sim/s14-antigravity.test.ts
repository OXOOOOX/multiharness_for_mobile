import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AntigravityAdapter } from '../../src/runtime/antigravity/adapter.js';
import { SqliteStore } from '../../src/store/sqliteStore.js';

async function runHookReceiverDryRun(payload: Record<string, unknown>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const scriptPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../../scripts/antigravity-hook-receiver.mjs',
  );
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, '--dry-run'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', c => { stdout += c; });
    child.stderr.setEncoding('utf8').on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload), 'utf8');
  });
}

test('S14: Antigravity hook sanitization, transcript authorization, incremental/rotation/path-guard reading, CLI isolation, and purge', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-sim-s14-'));
  const workspaceDir = path.join(root, 'workspace');
  const transcriptRoot = path.join(root, 'transcripts');
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(transcriptRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const store = new SqliteStore(path.join(root, 'data'));
  const adapter = new AntigravityAdapter(store, 'mac-sim');

  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const transcriptFile = path.join(transcriptRoot, 'conv-auth-1.jsonl');
  const outsideFile = path.join(outsideDir, 'forbidden.jsonl');
  fs.writeFileSync(outsideFile, JSON.stringify({ role: 'user', text: 'OUTSIDE_MARKER' }) + '\n', 'utf8');

  // 1. Hook receiver --dry-run strips lastUserInput and secret fields
  const rawHook = {
    conversationId: 'conv-auth-1',
    workspaceCwd: workspaceDir,
    eventType: 'turn_completed',
    surface: 'antigravity_desktop',
    timestamp: '2026-12-13T00:00:00.000Z',
    title: 'Desktop Session 1',
    transcriptPath: transcriptFile,
    lastUserInput: 'PRIVATE_USER_PROMPT_DO_NOT_FORWARD',
    secretField: 'PRIVATE_SECRET_DO_NOT_FORWARD',
  };
  const receiverResult = await runHookReceiverDryRun(rawHook);
  assert.equal(receiverResult.code, 0, receiverResult.stderr);
  const sanitizedHook = JSON.parse(receiverResult.stdout.trim()) as Record<string, unknown>;
  assert.equal(sanitizedHook.conversationId, 'conv-auth-1');
  assert.equal(sanitizedHook.surface, 'antigravity_desktop');
  assert.equal('lastUserInput' in sanitizedHook, false);
  assert.equal('secretField' in sanitizedHook, false);
  assert.equal(receiverResult.stdout.includes('PRIVATE_USER_PROMPT_DO_NOT_FORWARD'), false);
  assert.equal(receiverResult.stdout.includes('PRIVATE_SECRET_DO_NOT_FORWARD'), false);

  // Unbound project hook event is rejected
  assert.throws(() => adapter.handleHookEvent(rawHook), /未绑定/);

  // 2. Register binding, then ingest hook for unauthorized thread -> index_only, cannot read transcript
  const binding = adapter.registerBinding({
    bindingId: 'ag-bind-1',
    hostId: 'mac-sim',
    accountScope: 'acct-a',
    workspaceCwd: workspaceDir,
    allowedTranscriptRoot: transcriptRoot,
    enabled: true,
  });
  assert.equal(binding.enabled, true);

  const unauthState = adapter.handleHookEvent(rawHook);
  assert.equal(unauthState.authorizedRead, false);
  assert.equal(unauthState.observationMode, 'index_only');
  assert.equal(unauthState.granularity, 'metadata_only');
  assert.ok(unauthState.writeDisabledReason.length > 0);
  assert.throws(() => adapter.readThread(binding.bindingId, 'conv-auth-1'), /未获得只读授权/);

  // 3. Authorize thread -> incremental JSONL reading with partial line + append
  adapter.authorizeThread(binding.bindingId, 'conv-auth-1');

  const line1 = JSON.stringify({ messageId: 'm1', role: 'user', text: 'First question' }) + '\n';
  const line2Full = JSON.stringify({ messageId: 'm2', role: 'assistant', text: 'Second answer complete' }) + '\n';
  const splitIdx = Math.floor(line2Full.length / 2);
  fs.writeFileSync(transcriptFile, line1 + line2Full.slice(0, splitIdx), 'utf8');

  const slice1 = adapter.readThread(binding.bindingId, 'conv-auth-1', { transcriptPath: transcriptFile });
  assert.equal(slice1.thread.authorizedRead, true);
  assert.equal(slice1.thread.observationMode, 'snapshot_poll');
  assert.equal(slice1.thread.granularity, 'full_turn');
  assert.equal(slice1.messages.length, 1);
  assert.equal(slice1.messages[0].text, 'First question');

  // Append rest of partial line
  fs.appendFileSync(transcriptFile, line2Full.slice(splitIdx), 'utf8');
  const slice2 = adapter.readThread(binding.bindingId, 'conv-auth-1', { transcriptPath: transcriptFile });
  assert.equal(slice2.messages.length, 2);
  assert.equal(slice2.messages[1].text, 'Second answer complete');

  // 4. Size truncation & inode rotation set gapReason
  fs.writeFileSync(
    transcriptFile,
    JSON.stringify({ messageId: 'm3', role: 'user', text: 'Truncated' }) + '\n',
    'utf8',
  );
  const sliceTruncated = adapter.readThread(binding.bindingId, 'conv-auth-1', { transcriptPath: transcriptFile });
  assert.ok(sliceTruncated.gapReason?.includes('截断'));
  assert.equal(sliceTruncated.messages.length, 1);
  assert.equal(sliceTruncated.messages[0].text, 'Truncated');

  // Inode rotation via new temp file + rename
  const rotatedTmp = path.join(transcriptRoot, 'rotated-tmp.jsonl');
  fs.writeFileSync(
    rotatedTmp,
    JSON.stringify({ messageId: 'm4', role: 'assistant', text: 'Rotated new inode' }) + '\n',
    'utf8',
  );
  fs.renameSync(rotatedTmp, transcriptFile);
  const sliceRotated = adapter.readThread(binding.bindingId, 'conv-auth-1', { transcriptPath: transcriptFile });
  assert.ok(sliceRotated.gapReason?.includes('轮转'));
  assert.equal(sliceRotated.messages.length, 1);
  assert.equal(sliceRotated.messages[0].text, 'Rotated new inode');

  // 5. Reject symlink, '..' traversal, and outside-root path
  const symlinkPath = path.join(transcriptRoot, 'escape-link.jsonl');
  fs.symlinkSync(outsideFile, symlinkPath);
  assert.throws(
    () => adapter.readThread(binding.bindingId, 'conv-auth-1', { transcriptPath: symlinkPath }),
    /符号链接/,
  );
  assert.throws(
    () =>
      adapter.readThread(binding.bindingId, 'conv-auth-1', {
        transcriptPath: `${transcriptRoot}${path.sep}..${path.sep}outside${path.sep}forbidden.jsonl`,
      }),
    /非法路径跳转/,
  );
  assert.throws(
    () => adapter.readThread(binding.bindingId, 'conv-auth-1', { transcriptPath: outsideFile }),
    /超出/,
  );

  // 6. agy acp -32002 error and agy resume imported copy stay strictly isolated on antigravity_cli
  const cliErrState = adapter.recordCliAttempt({
    bindingId: binding.bindingId,
    conversationId: 'conv-auth-1',
    errorCode: -32002,
  });
  assert.equal(cliErrState.surface, 'antigravity_cli');
  assert.equal(cliErrState.authorizedRead, false);
  assert.ok(cliErrState.gapReason?.includes('-32002'));

  const cliImportCopy = adapter.recordCliAttempt({
    bindingId: binding.bindingId,
    conversationId: 'conv-auth-1',
    importedFromId: 'conv-auth-1',
    newThreadId: 'conv-cli-copy-99',
  });
  assert.equal(cliImportCopy.surface, 'antigravity_cli');
  assert.equal(cliImportCopy.isImportCopy, true);
  assert.equal(cliImportCopy.importedFromId, 'conv-auth-1');
  assert.equal(cliImportCopy.authorizedRead, false);

  // Verify original antigravity_desktop thread was NOT overwritten by CLI states
  const desktopThread = adapter
    .listThreads(binding.bindingId)
    .find(th => th.surface === 'antigravity_desktop' && th.conversationId === 'conv-auth-1')!;
  assert.equal(desktopThread.authorizedRead, true);
  assert.equal(desktopThread.isImportCopy, undefined);

  // 7. locateThread never pseudo-writes to original thread (writeDisabledReason always enforced)
  const locatedDesktop = adapter.locateThread(binding.bindingId, 'conv-auth-1', 'antigravity_desktop');
  assert.equal(locatedDesktop.ok, true);
  assert.equal(locatedDesktop.method, 'manual_hint');
  assert.ok(locatedDesktop.hint?.includes('已禁用'));
  assert.ok(desktopThread.writeDisabledReason.includes('已禁用'));

  // 8. revokeThread & disableBinding purge in-memory transcript buffers immediately
  adapter.revokeThread(binding.bindingId, 'conv-auth-1');
  const afterRevoke = adapter
    .listThreads(binding.bindingId)
    .find(th => th.surface === 'antigravity_desktop' && th.conversationId === 'conv-auth-1')!;
  assert.equal(afterRevoke.authorizedRead, false);
  assert.equal(afterRevoke.observationMode, 'index_only');
  assert.throws(() => adapter.readThread(binding.bindingId, 'conv-auth-1'), /未获得只读授权/);

  // Re-authorize and truncate file to empty to verify no stale buffered messages remain
  fs.writeFileSync(transcriptFile, '', 'utf8');
  adapter.authorizeThread(binding.bindingId, 'conv-auth-1');
  const sliceAfterPurge = adapter.readThread(binding.bindingId, 'conv-auth-1', { transcriptPath: transcriptFile });
  assert.equal(sliceAfterPurge.messages.length, 0);
  assert.equal(sliceAfterPurge.byteOffset, 0);

  // disableBinding also purges buffers and marks unavailable
  adapter.disableBinding(binding.bindingId);
  const afterDisable = adapter
    .listThreads(binding.bindingId)
    .find(th => th.surface === 'antigravity_desktop' && th.conversationId === 'conv-auth-1')!;
  assert.equal(afterDisable.authorizedRead, false);
  assert.equal(afterDisable.observationMode, 'unavailable');
  assert.throws(() => adapter.readThread(binding.bindingId, 'conv-auth-1'), /已禁用/);
});
