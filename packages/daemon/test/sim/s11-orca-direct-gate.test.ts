import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  OrcaPluginWorker,
  createMockOrcaHost,
} from '../../../../apps/orca-plugin/src/index.js';
import { createDaemon } from '../../src/index.js';
import {
  classifyOrcaDispatchOutcome,
  evaluateOrcaDirectSend,
  type OrcaDispatchOutcome,
} from '../../src/runtime/orca/directSendGate.js';

test('S11: Orca direct send gate stays disabled by default, rejects unproven probes, and maps outcomes accurately', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-sim-s11-'));
  const hubDir = path.join(root, 'hub');
  const workspaceDir = path.join(root, 'repo');
  fs.mkdirSync(workspaceDir, { recursive: true });

  const adminCred = ['sim', 's11', 'cred'].join('-');
  const hub = await createDaemon({
    mode: 'hub',
    port: 0,
    host: '127.0.0.1',
    dataDir: hubDir,
    token: adminCred,
    hostId: 'mac-sim',
    hostName: 'Mac Sim',
    nativeRoot: root,
    nativeCwd: workspaceDir,
    features: {
      orcaReadOnly: true,
      orcaPlugin: true,
      desktopUserSession: false,
    },
  });

  t.after(async () => {
    await hub.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${hub.port}`;
  // orcaPlugin: true enables desktopUserSession, so obtain a web_user session via pairing code exchange
  const codeRes = await fetch(`${baseUrl}/api/auth/pairing-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminCred}` },
    body: JSON.stringify({ kind: 'web_user' }),
  });
  assert.equal(codeRes.status, 200);
  const { code } = (await codeRes.json()) as { code: string };
  const exchangeRes = await fetch(`${baseUrl}/api/auth/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(exchangeRes.status, 200);
  const { token: webSessionToken } = (await exchangeRes.json()) as { token: string };

  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${webSessionToken}`,
  };

  // 1. Default state: orcaDirectSend is ALWAYS false and cannot be force-enabled before admission
  const initialFeaturesRes = await fetch(`${baseUrl}/api/features`, { headers: authHeaders });
  assert.equal(initialFeaturesRes.status, 200);
  const initialFeatures = (await initialFeaturesRes.json()) as {
    features: { orcaDirectSend: boolean };
  };
  assert.equal(initialFeatures.features.orcaDirectSend, false);

  const initialStatusRes = await fetch(`${baseUrl}/api/orca/status`, { headers: authHeaders });
  assert.equal(initialStatusRes.status, 200);
  const initialStatus = (await initialStatusRes.json()) as {
    directSendGate: { admitted: boolean; enabled: boolean };
  };
  assert.equal(initialStatus.directSendGate.admitted, false);
  assert.equal(initialStatus.directSendGate.enabled, false);

  const unAdmittedEnableRes = await fetch(`${baseUrl}/api/features`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ orcaDirectSend: true }),
  });
  assert.equal(unAdmittedEnableRes.status, 400);
  assert.equal(hub.getFeatures().orcaDirectSend, false);

  // 2. Unit & HTTP probe tests for every blocking condition:
  //    argv-passed prompts, non-blocking tool hooks, or accepted-only receipts
  const argvGate = evaluateOrcaDirectSend({
    agentId: 'orca-agent-1',
    orcaVersion: '1.10.0',
    stdinOnlyProven: true,
    toolApprovalBlockProven: true,
    receiptCorrelationProven: true,
    argvUsed: true,
    forceEnableFlag: true,
  });
  assert.equal(argvGate.admitted, false);
  assert.equal(argvGate.enabled, false);

  const nonBlockingGate = evaluateOrcaDirectSend({
    agentId: 'orca-agent-1',
    orcaVersion: '1.10.0',
    stdinOnlyProven: true,
    toolApprovalBlockProven: true,
    receiptCorrelationProven: true,
    nonBlockingHooks: true,
    forceEnableFlag: true,
  });
  assert.equal(nonBlockingGate.admitted, false);
  assert.equal(nonBlockingGate.enabled, false);

  const acceptedOnlyGate = evaluateOrcaDirectSend({
    agentId: 'orca-agent-1',
    orcaVersion: '1.10.0',
    stdinOnlyProven: true,
    toolApprovalBlockProven: true,
    receiptCorrelationProven: true,
    acceptedOnlyReceipt: true,
    forceEnableFlag: true,
  });
  assert.equal(acceptedOnlyGate.admitted, false);
  assert.equal(acceptedOnlyGate.enabled, false);

  for (const probePayload of [
    {
      agentId: 'orca-argv',
      stdinOnlyProven: true,
      toolApprovalBlockProven: true,
      receiptCorrelationProven: true,
      argvUsed: true,
    },
    {
      agentId: 'orca-nonblocking',
      stdinOnlyProven: true,
      toolApprovalBlockProven: true,
      receiptCorrelationProven: true,
      nonBlockingHooks: true,
    },
    {
      agentId: 'orca-accepted-only',
      stdinOnlyProven: true,
      toolApprovalBlockProven: true,
      receiptCorrelationProven: true,
      acceptedOnlyReceipt: true,
    },
  ]) {
    const probeRes = await fetch(`${baseUrl}/api/orca/direct-send/probe`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(probePayload),
    });
    assert.equal(probeRes.status, 200);
    const probeJson = (await probeRes.json()) as {
      directSendGate: { admitted: boolean; enabled: boolean; reasons: string[] };
    };
    assert.equal(probeJson.directSendGate.admitted, false);
    assert.equal(probeJson.directSendGate.enabled, false);
    assert.ok(probeJson.directSendGate.reasons.length > 0);

    // Feature toggle still rejected
    const rejectEnable = await fetch(`${baseUrl}/api/features`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ orcaDirectSend: true }),
    });
    assert.equal(rejectEnable.status, 400);
    assert.equal(hub.getFeatures().orcaDirectSend, false);
  }

  // Manual locate fallback remains intact when direct send is blocked
  const host = createMockOrcaHost({
    apiVersion: '1.10.0',
    grantedPermissions: ['workspace:read', 'agent:read'],
    workspaces: [{ id: 'ws-1', name: 'repo', cwd: workspaceDir, hostId: 'mac-sim' }],
    activeWorkspaceId: 'ws-1',
  });
  const worker = new OrcaPluginWorker({ hostApi: host, hubBaseUrl: baseUrl });
  worker.start();
  t.after(() => worker.stop());

  const locateRes = await worker.handlePanelRequest({
    action: 'locate_workspace',
    cwd: workspaceDir,
    userInitiated: true,
  });
  assert.equal(locateRes.ok, true);
  if (locateRes.ok && locateRes.action === 'locate_workspace') {
    assert.equal(locateRes.data.located, false);
    assert.equal(locateRes.data.reason, 'PERMISSION_DENIED');
    assert.ok(locateRes.data.manualHint?.includes(workspaceDir));
  }

  // 3. Even when all 3 proofs pass, enabled remains false by default until explicitly turned on
  const admittedDefaultOff = evaluateOrcaDirectSend({
    agentId: 'orca-verified',
    orcaVersion: '1.10.0',
    stdinOnlyProven: true,
    toolApprovalBlockProven: true,
    receiptCorrelationProven: true,
  });
  assert.equal(admittedDefaultOff.admitted, true);
  assert.equal(admittedDefaultOff.enabled, false);

  const probeOkRes = await fetch(`${baseUrl}/api/orca/direct-send/probe`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      agentId: 'orca-verified',
      orcaVersion: '1.10.0',
      stdinOnlyProven: true,
      toolApprovalBlockProven: true,
      receiptCorrelationProven: true,
    }),
  });
  assert.equal(probeOkRes.status, 200);
  const probeOkJson = (await probeOkRes.json()) as {
    directSendGate: { admitted: boolean; enabled: boolean };
  };
  assert.equal(probeOkJson.directSendGate.admitted, true);
  assert.equal(probeOkJson.directSendGate.enabled, false);

  // 4. Outcome classification never treats 'accepted' or unknown/exit-0-without-done as completed_verified
  assert.equal(classifyOrcaDispatchOutcome('accepted'), 'awaiting_completion');
  assert.equal(classifyOrcaDispatchOutcome('done'), 'completed_verified');
  assert.equal(classifyOrcaDispatchOutcome('late'), 'needs_reconcile');
  assert.equal(classifyOrcaDispatchOutcome('shared'), 'needs_reconcile');
  assert.equal(classifyOrcaDispatchOutcome('unproven'), 'needs_reconcile');
  assert.equal(classifyOrcaDispatchOutcome('fenced'), 'needs_reconcile');
  assert.equal(classifyOrcaDispatchOutcome('refused'), 'denied');
  assert.equal(
    classifyOrcaDispatchOutcome('exit_zero_without_done' as OrcaDispatchOutcome),
    'failed',
  );
  assert.notEqual(classifyOrcaDispatchOutcome('accepted'), 'completed_verified');
});
