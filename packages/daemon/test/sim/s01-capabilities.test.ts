import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { DetectedHarness, HarnessRemoteAgentSummary, SourceCapabilityProfile } from '@multiharness/protocol';
import { AcpClient } from '../../src/adapters/acpClient.js';
import { DeepSeekAdapter } from '../../src/adapters/deepseek.js';
import { discoverDeepSeekModels } from '../../src/adapters/deepseekModels.js';
import { HarnessRemoteAdapter, type HarnessRemoteStreamEvent } from '../../src/adapters/harnessRemote.js';
import { NativeAgent } from '../../src/adapters/nativeAgent.js';
import { CapabilityRegistry, capabilityScopeKey, probeLocalCapabilities } from '../../src/runtime/capabilities.js';
import { ObservationManager } from '../../src/runtime/observer.js';
import { OrcaClient } from '../../src/runtime/orca/client.js';
import { ORCA_OUTPUT_MAX_BYTES, parseOrcaAgents } from '../../src/runtime/orca/normalize.js';
import { SqliteStore } from '../../src/store/sqliteStore.js';

function makeDetectedHarness(overrides: Partial<DetectedHarness> & Pick<DetectedHarness, 'kind' | 'displayName'>): DetectedHarness {
  return {
    available: true,
    capabilities: {
      streamingJson: true,
      resumeSession: true,
      worktreeSupport: false,
      interactiveApproval: false,
    },
    ...overrides,
  };
}

test('S01/A1/T1/T2: capability probing across Codex modes, Antigravity App vs CLI, Gemini login, dsh offline, Gateway SSE drop & Orca degradation', async (t) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'mh-sim-s01-'));
  const store = new SqliteStore(join(tmpRoot, 'db'));
  let fakeNow = Date.parse('2026-12-13T00:00:00.000Z');
  const registry = new CapabilityRegistry(store, () => fakeNow);

  t.after(() => {
    store.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  // 1. Codex modes: live_events vs snapshot_poll vs index_only + not_installed / unsupported_protocol
  const readyProfiles = probeLocalCapabilities({
    hostId: 'mac-sim',
    accountScope: 'acct-a',
    simulated: true,
    antigravityConfigured: true,
    orcaEnabled: true,
    orcaAvailable: true,
    orcaVersion: '1.2.0',
    harnessRemoteAgents: [{ id: 'opencode-1', label: 'OpenCode', backend: 'opencode', state: 'ready' }],
    harnesses: [
      makeDetectedHarness({ kind: 'codex', displayName: 'Codex', binaryPath: '/usr/bin/codex', version: '0.10.0', acp: true }),
      makeDetectedHarness({ kind: 'gemini', displayName: 'Gemini CLI', binaryPath: '/usr/bin/gemini', version: '1.0.0', available: false, acp: false }),
      makeDetectedHarness({ kind: 'deepseek', displayName: 'DSH', binaryPath: '/usr/bin/dsh', version: '2.0.0', available: false, acp: true, note: '本地模型离线' }),
      makeDetectedHarness({ kind: 'harness_remote', displayName: 'Gateway', binaryPath: 'http://127.0.0.1:4097', version: '1 agents', available: true }),
    ],
  });

  const byKind = new Map(readyProfiles.map((p) => [p.sourceKind, p]));

  const codexDesktop = byKind.get('codex_desktop')!;
  assert.equal(codexDesktop.availability, 'ready');
  assert.equal(codexDesktop.canDiscover, true);
  assert.equal(codexDesktop.canReadReplay, true);
  assert.equal(codexDesktop.canFollowReadonly, false);
  assert.equal(codexDesktop.canContinueSameThread, true);
  assert.equal(codexDesktop.canReleaseHandoff, true);
  assert.equal(codexDesktop.canLocateExact, true);
  assert.equal(codexDesktop.isSimulated, true);

  // Record explicit runtime-verified Codex modes (live_events, snapshot_poll, index_only) into CapabilityRegistry
  const liveProfile: SourceCapabilityProfile = {
    ...codexDesktop,
    observationMode: 'live_events',
    granularity: 'streaming_delta',
    canFollowReadonly: true,
  };
  registry.record(liveProfile);
  assert.equal(registry.get({ hostId: 'mac-sim', accountScope: 'acct-a', sourceKind: 'codex_desktop' })?.observationMode, 'live_events');

  const pollProfile: SourceCapabilityProfile = {
    ...codexDesktop,
    sourceKind: 'codex_cli',
    scopeKey: capabilityScopeKey('mac-sim', 'acct-a', 'codex_cli'),
    observationMode: 'snapshot_poll',
    granularity: 'full_turn',
    canFollowReadonly: true,
  };
  registry.record(pollProfile);
  assert.equal(registry.get({ hostId: 'mac-sim', accountScope: 'acct-a', sourceKind: 'codex_cli' })?.observationMode, 'snapshot_poll');

  const indexOnlyCodex: SourceCapabilityProfile = {
    ...codexDesktop,
    sourceKind: 'codex_cli',
    scopeKey: capabilityScopeKey('mac-sim', 'acct-index', 'codex_cli'),
    accountScope: 'acct-index',
    observationMode: 'index_only',
    granularity: 'metadata_only',
    canReadReplay: false,
    canFollowReadonly: false,
    canContinueSameThread: false,
    canReleaseHandoff: false,
  };
  registry.record(indexOnlyCodex);
  assert.equal(registry.get({ hostId: 'mac-sim', accountScope: 'acct-index', sourceKind: 'codex_cli' })?.observationMode, 'index_only');

  // Codex unsupported_protocol & not_installed
  const noAcpCodex = probeLocalCapabilities({
    hostId: 'mac-sim',
    harnesses: [makeDetectedHarness({ kind: 'codex', displayName: 'Codex', binaryPath: '/usr/bin/codex', acp: false })],
  }).find((p) => p.sourceKind === 'codex_cli')!;
  assert.equal(noAcpCodex.availability, 'unsupported_protocol');
  assert.equal(noAcpCodex.canContinueSameThread, false);

  const missingCodex = probeLocalCapabilities({ hostId: 'mac-sim', harnesses: [] }).find((p) => p.sourceKind === 'codex_cli')!;
  assert.equal(missingCodex.availability, 'not_installed');
  assert.equal(missingCodex.canDiscover, false);
  assert.equal(missingCodex.canLocateExact, false);

  // 2. Antigravity App vs CLI strict separation
  const agDesktop = byKind.get('antigravity_desktop')!;
  const agCli = byKind.get('antigravity_cli')!;
  assert.equal(agDesktop.availability, 'ready');
  assert.equal(agDesktop.canDiscover, true);
  assert.equal(agDesktop.canReadReplay, true);
  assert.equal(agDesktop.canFollowReadonly, false);
  assert.equal(agDesktop.canContinueSameThread, false);
  assert.equal(agDesktop.canReleaseHandoff, false);
  assert.equal(agDesktop.canLocateExact, true);
  assert.equal(agDesktop.observationMode, 'index_only');

  assert.equal(agCli.availability, 'unsupported_protocol');
  assert.equal(agCli.canDiscover, true);
  assert.equal(agCli.canReadReplay, false);
  assert.equal(agCli.canFollowReadonly, false);
  assert.equal(agCli.canContinueSameThread, false);
  assert.equal(agCli.canReleaseHandoff, false);
  assert.equal(agCli.canLocateExact, false);
  assert.equal(agCli.granularity, 'none');

  const unauthAg = probeLocalCapabilities({ hostId: 'mac-sim', harnesses: [], antigravityConfigured: false });
  assert.equal(unauthAg.find((p) => p.sourceKind === 'antigravity_desktop')?.availability, 'unauthorized');
  assert.equal(unauthAg.find((p) => p.sourceKind === 'antigravity_cli')?.availability, 'unverified');

  // 3. Gemini CLI not_logged_in vs ready
  const geminiNotLoggedIn = byKind.get('gemini_cli')!;
  assert.equal(geminiNotLoggedIn.availability, 'not_logged_in');
  assert.equal(geminiNotLoggedIn.canDiscover, false);
  assert.equal(geminiNotLoggedIn.canReadReplay, false);
  assert.equal(geminiNotLoggedIn.canContinueSameThread, false);
  assert.equal(geminiNotLoggedIn.canReleaseHandoff, false);
  assert.equal(geminiNotLoggedIn.canLocateExact, false);
  assert.equal(geminiNotLoggedIn.backgroundHistoryIsolation, 'may_leave_trace');

  // 4. dsh local model offline (both via probeLocalCapabilities and real DeepSeekAdapter / discoverDeepSeekModels)
  const dshOffline = byKind.get('dsh')!;
  assert.equal(dshOffline.availability, 'unverified');
  assert.equal(dshOffline.canDiscover, false);
  assert.equal(dshOffline.canReadReplay, false);
  assert.equal(dshOffline.canContinueSameThread, false);
  assert.equal(dshOffline.observationMode, 'unavailable');

  // Closed loopback server probe for discoverDeepSeekModels & DeepSeekAdapter
  const closedServer = http.createServer();
  await new Promise<void>((resolve) => closedServer.listen(0, '127.0.0.1', () => resolve()));
  const closedPort = (closedServer.address() as { port: number }).port;
  await new Promise<void>((resolve) => closedServer.close(() => resolve()));

  const patchDir = join(tmpRoot, 'dsh');
  mkdirSync(patchDir, { recursive: true });
  const patchFile = join(patchDir, 'cordis.patch.yml');
  writeFileSync(
    patchFile,
    JSON.stringify([
      { id: 'agent-default-model', config: { provider: 'local', model: 'qwen-offline' } },
      {
        id: 'llm-pi-ai',
        config: {
          providers: {
            local: {
              baseURL: `http://127.0.0.1:${closedPort}/v1`,
              models: [{ id: 'qwen-offline', name: 'Offline Qwen' }],
            },
          },
        },
      },
    ]),
  );
  const oldPatch = process.env.DSH_LOCAL_PATCH;
  const oldDshBin = process.env.DSH_BIN;
  process.env.DSH_LOCAL_PATCH = patchFile;
  const fakeDsh = join(patchDir, 'fake-dsh.cjs');
  writeFileSync(fakeDsh, '#!/usr/bin/env node\nconsole.log("dsh-sim 1.0.0");\n', { mode: 0o755 });
  const fakeDshBin = process.platform === 'win32'
    ? (() => {
        const cmd = join(patchDir, 'fake-dsh.cmd');
        writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${fakeDsh}" %*\r\n`);
        return cmd;
      })()
    : fakeDsh;
  process.env.DSH_BIN = fakeDshBin;
  t.after(() => {
    if (oldPatch === undefined) delete process.env.DSH_LOCAL_PATCH;
    else process.env.DSH_LOCAL_PATCH = oldPatch;
    if (oldDshBin === undefined) delete process.env.DSH_BIN;
    else process.env.DSH_BIN = oldDshBin;
  });

  const models = await discoverDeepSeekModels();
  assert.equal(models.length, 1);
  assert.equal(models[0].id, 'qwen-offline');
  assert.equal(models[0].available, false);
  const dshDetect = await new DeepSeekAdapter().detect();
  assert.equal(dshDetect.available, true);
  assert.equal(dshDetect.defaultModel, 'qwen-offline');

  // 5. Gateway SSE interrupted -> falls back to polling and does not crash
  let sseHits = 0;
  let pollStatusHits = 0;
  const gwServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/v1/machine') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ agents: [{ id: 'gw-a1', label: 'Gateway A1', backend: 'opencode', state: 'ready' }] }));
      return;
    }
    if (reqUrl.pathname === '/v1/agents/gw-a1/event') {
      sseHits++;
      if (sseHits === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ type: 'session.status', sessionId: 'gw-s1', status: 'busy' })}\n\n`);
        setTimeout(() => res.destroy(new Error('SSE stream dropped')), 25);
        return;
      }
      res.writeHead(501);
      res.end();
      return;
    }
    if (reqUrl.pathname === '/v1/agents/gw-a1/session/status') {
      pollStatusHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ 'gw-s1': { type: 'idle' } }));
      return;
    }
    if (reqUrl.pathname === '/v1/agents/gw-a1/session/gw-s1/message') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        { info: { id: 'm1', sessionID: 'gw-s1', role: 'user' }, parts: [{ type: 'text', text: 'hello gateway' }] },
        { info: { id: 'm2', sessionID: 'gw-s1', role: 'assistant' }, parts: [{ type: 'text', text: 'gateway reply' }] },
      ]));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => gwServer.listen(0, '127.0.0.1', () => resolve()));
  const gwPort = (gwServer.address() as { port: number }).port;
  t.after(async () => {
    await new Promise<void>((resolve) => gwServer.close(() => resolve()));
  });

  const gwAdapter = new HarnessRemoteAdapter({ url: `http://127.0.0.1:${gwPort}`, pollIntervalMs: 500 });
  const gwDetected = await gwAdapter.detect();
  assert.equal(gwDetected.available, true);

  const gwEvents: HarnessRemoteStreamEvent[] = [];
  const sseAbort = new AbortController();
  const subPromise = gwAdapter.subscribeEvents(
    'gw-a1',
    tmpRoot,
    'gw-s1',
    (ev) => {
      gwEvents.push(ev);
      if (gwEvents.some((e) => e.type === 'messages' && e.messages?.length === 2)) {
        sseAbort.abort();
      }
    },
    sseAbort.signal,
  );
  await subPromise;
  assert.ok(sseHits >= 1);
  assert.ok(pollStatusHits >= 1);
  assert.ok(gwEvents.some((e) => e.type === 'status' && e.status === 'busy'));
  assert.ok(gwEvents.some((e) => e.type === 'error' && e.stale === true));
  assert.ok(gwEvents.some((e) => e.type === 'messages' && e.messages?.[1]?.text === 'gateway reply'));

  // Gateway offline capability probe
  const gwOffline = probeLocalCapabilities({
    hostId: 'mac-sim',
    harnesses: [makeDetectedHarness({ kind: 'harness_remote', displayName: 'Gateway', binaryPath: 'http://127.0.0.1:4097', available: false })],
    harnessRemoteAgents: [] as HarnessRemoteAgentSummary[],
  }).find((p) => p.sourceKind === 'harness_remote')!;
  assert.equal(gwOffline.availability, 'offline');
  assert.equal(gwOffline.canDiscover, false);

  // 6. Orca absent, version changed invalidation, malformed JSON, >2 MiB output, and sensitive field stripping
  const orcaAbsent = probeLocalCapabilities({
    hostId: 'mac-sim',
    harnesses: [],
    orcaEnabled: true,
    orcaAvailable: false,
  }).find((p) => p.sourceKind === 'orca')!;
  assert.equal(orcaAbsent.availability, 'not_installed');
  assert.equal(orcaAbsent.canDiscover, false);
  assert.equal(orcaAbsent.canReadReplay, false);
  assert.equal(orcaAbsent.canContinueSameThread, false);

  registry.recordHostCapabilities('mac-sim', readyProfiles);
  assert.equal(registry.get({ hostId: 'mac-sim', accountScope: 'acct-a', sourceKind: 'orca', version: '1.2.0' })?.availability, 'ready');
  // Version changed invalidates cached entry cleanly
  assert.equal(registry.get({ hostId: 'mac-sim', accountScope: 'acct-a', sourceKind: 'orca', version: '2.0.0' }), undefined);
  assert.equal(registry.list('mac-sim').some((p) => p.sourceKind === 'orca'), false);

  const orcaAbsentClient = new OrcaClient({
    enabled: true,
    resolveBin: async () => null,
    now: () => fakeNow,
  });
  const missingRes = await orcaAbsentClient.status();
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.status, 'not_installed');

  const malformedClient = new OrcaClient({
    enabled: true,
    resolveBin: async () => '/usr/bin/orca',
    execRunner: async () => ({ stdout: '{not-valid-json', exitCode: 0 }),
    now: () => fakeNow,
  });
  const badJsonRes = await malformedClient.listAgents();
  assert.equal(badJsonRes.ok, false);
  assert.equal(badJsonRes.status, 'error');
  assert.match(badJsonRes.error ?? '', /JSON/);

  const hugeClient = new OrcaClient({
    enabled: true,
    resolveBin: async () => '/usr/bin/orca',
    execRunner: async () => ({ stdout: 'x'.repeat(ORCA_OUTPUT_MAX_BYTES + 32), exitCode: 0 }),
    now: () => fakeNow,
  });
  const hugeRes = await hugeClient.listAgents();
  assert.equal(hugeRes.ok, false);
  assert.match(hugeRes.error ?? '', /2 MiB/);

  const badVersionClient = new OrcaClient({
    enabled: true,
    resolveBin: async () => '/usr/bin/orca',
    execRunner: async () => ({ stdout: JSON.stringify({ schemaVersion: 99, agents: [] }), exitCode: 0 }),
    now: () => fakeNow,
  });
  const verRes = await badVersionClient.listAgents();
  assert.equal(verRes.ok, false);
  assert.match(verRes.error ?? '', /schema/);

  // Real Orca 1.4.307 stopped status envelope must report ok: false (not ready)
  const stoppedEnvelopeClient = new OrcaClient({
    enabled: true,
    resolveBin: async () => '/usr/bin/orca',
    execRunner: async () => ({
      stdout: JSON.stringify({
        id: 'local-status',
        ok: true,
        result: {
          app: { running: false, pid: null },
          runtime: { state: 'not_running', reachable: false, runtimeId: null },
          graph: { state: 'not_running' },
        },
        _meta: { runtimeId: 'none' },
      }),
      exitCode: 0,
    }),
    now: () => fakeNow,
  });
  const stoppedStatusRes = await stoppedEnvelopeClient.status();
  assert.equal(stoppedStatusRes.ok, false);
  assert.equal(stoppedStatusRes.status, 'error');

  // Real Orca 1.4.307 envelope formats for status, hosts, projects, worktrees, and agents
  const liveEnvelopeClient = new OrcaClient({
    enabled: true,
    resolveBin: async () => '/usr/bin/orca',
    execRunner: async (_bin, args) => {
      const cmd = args.join(' ');
      if (cmd.startsWith('status')) {
        return {
          stdout: JSON.stringify({
            id: 's1',
            ok: true,
            result: {
              runtime: { state: 'ready', reachable: true, runtimeId: 'rt-14307', appVersion: '1.4.307' },
              graph: { state: 'ready' },
            },
            _meta: { runtimeId: 'rt-14307' },
          }),
          exitCode: 0,
        };
      }
      if (cmd.startsWith('host list')) {
        return {
          stdout: JSON.stringify({
            id: 'local',
            ok: true,
            result: {
              hosts: [
                { id: 'local', kind: 'local', name: 'this machine', machineName: 'Mac' },
                { id: 'ssh-1', kind: 'ssh', name: 'bbk', connected: false },
              ],
            },
          }),
          exitCode: 0,
        };
      }
      if (cmd.startsWith('project list')) {
        return {
          stdout: JSON.stringify({
            id: 'p1',
            ok: true,
            result: { projects: [{ id: 'repo:1', displayName: 'demo-proj', sourceRepoIds: ['1'] }] },
          }),
          exitCode: 0,
        };
      }
      if (cmd.startsWith('worktree list')) {
        return {
          stdout: JSON.stringify({
            id: 'w1',
            ok: true,
            result: {
              worktrees: [
                { id: '1::/tmp/demo', instanceId: 'inst-1', repoId: '1', projectId: 'repo:1', hostId: 'local', path: '/tmp/demo', branch: 'main' },
              ],
            },
          }),
          exitCode: 0,
        };
      }
      return {
        stdout: JSON.stringify({
          id: 'a1',
          ok: true,
          result: { agents: [{ id: 'oa-env-1', hostId: 'local', worktreeId: '1::/tmp/demo', agentType: 'codex', status: 'idle', displayName: 'Agent 1' }] },
        }),
        exitCode: 0,
      };
    },
    now: () => fakeNow,
  });
  const liveStatus = await liveEnvelopeClient.status();
  assert.equal(liveStatus.ok, true);
  assert.equal(liveStatus.connection.runtimeId, 'rt-14307');
  assert.equal(liveStatus.connection.version, '1.4.307');
  const liveHosts = await liveEnvelopeClient.listHosts();
  assert.equal(liveHosts.ok, true);
  assert.equal(liveHosts.ok && liveHosts.data.find(h => h.orcaHostId === 'local')?.online, true);
  assert.equal(liveHosts.ok && liveHosts.data.find(h => h.orcaHostId === 'ssh-1')?.online, false);
  const liveProjs = await liveEnvelopeClient.listProjects();
  assert.equal(liveProjs.ok && liveProjs.data[0]?.name, 'demo-proj');
  const liveWts = await liveEnvelopeClient.listWorktrees();
  assert.equal(liveWts.ok && liveWts.data[0]?.instanceId, 'inst-1');
  const liveAgents = await liveEnvelopeClient.listAgents();
  assert.equal(liveAgents.ok && liveAgents.data[0]?.displayName, 'Agent 1');

  // parseOrcaAgents strips sensitive lastAssistantMessage, prompt, command, env, token
  const sanitized = parseOrcaAgents(
    JSON.stringify({
      agents: [
        {
          id: 'oa-1',
          hostId: 'oh-1',
          worktreeId: 'wt-1',
          agentType: 'codex',
          status: 'running',
          displayName: 'Safe Agent Title',
          lastAssistantMessage: 'SECRET_ASSISTANT_BODY_MUST_STRIP',
          prompt: 'SECRET_PROMPT_MUST_STRIP',
          command: 'codex --secret',
          env: { SECRET_KEY: 'must-strip' },
          token: 'secret-val',
        },
      ],
    }),
    { connectionId: 'orca-sim', generation: 3 },
  );
  assert.equal(sanitized.length, 1);
  assert.equal(sanitized[0].displayName, 'Safe Agent Title');
  const serializedObs = JSON.stringify(sanitized[0]);
  assert.equal(serializedObs.includes('SECRET_ASSISTANT_BODY_MUST_STRIP'), false);
  assert.equal(serializedObs.includes('SECRET_PROMPT_MUST_STRIP'), false);
  assert.equal(serializedObs.includes('codex --secret'), false);
  assert.equal('lastAssistantMessage' in (sanitized[0] as unknown as Record<string, unknown>), false);
});

test('S01/T1: read-only probe and replay never trigger session/load, session/resume, or session/prompt', async (t) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'mh-sim-s01-acp-'));
  const methodLogPath = join(tmpRoot, 'methods.log');
  const peerScript = join(tmpRoot, 'readonly-peer.cjs');
  writeFileSync(
    peerScript,
    `#!/usr/bin/env node
    const fs = require('node:fs');
    const rl = require('node:readline').createInterface({ input: process.stdin });
    const logPath = ${JSON.stringify(methodLogPath)};
    const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const { id, method, params } = JSON.parse(line);
      fs.appendFileSync(logPath, method + '\\n');
      if (method === 'initialize') {
        send({
          id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {} } },
            _meta: { sessionRead: { supported: true } },
          },
        });
      } else if (method === 'session/list') {
        send({ id, result: { sessions: [{ sessionId: 'ext-ro-1', title: 'Readonly Thread', cwd: params.cwd || ${JSON.stringify(tmpRoot)} }] } });
      } else if (method === '_session/read') {
        send({
          id,
          result: {
            cursorId: 'c1',
            generation: 1,
            messages: [
              { messageId: 'm1', role: 'user', text: 'Inspect log only' },
              { messageId: 'm2', role: 'assistant', text: 'Replay result' },
            ],
          },
        });
      } else if (method === 'session/load' || method === 'session/resume' || method === 'session/prompt') {
        send({ id, error: { code: -32001, message: 'FORBIDDEN_MUTATION_IN_READONLY_PROBE' } });
      } else if (id !== undefined) {
        send({ id, result: {} });
      }
    });
    `,
    { mode: 0o755 },
  );

  // Verify via NativeAgent (using gemini/deepseek stdio launcher) + AcpClient + ObservationManager
  const acp = new AcpClient({
    bin: process.execPath,
    args: [peerScript],
    cwd: tmpRoot,
    onUpdate: () => {},
    onPermission: async () => ({ decision: 'deny' }),
  });

  const observer = new ObservationManager();
  t.after(async () => {
    await observer.close();
    await acp.close();
  });

  const init = await acp.initialize();
  assert.equal(init._meta.sessionRead.supported, true);

  const scan = await observer.scanProject({
    hostId: 'mac-sim',
    sourceKind: 'codex_desktop',
    cwd: tmpRoot,
    scanner: {
      list: async (cursor) => {
        const res = await acp.request('session/list', { cwd: tmpRoot, cursor });
        return {
          entries: res.sessions.map((s: { sessionId: string; title: string; cwd: string }) => ({
            externalSessionId: s.sessionId,
            title: s.title,
            cwd: s.cwd,
          })),
        };
      },
    },
  });
  assert.equal(scan.entries.length, 1);

  const state = await observer.subscribe(
    'client-1',
    { hostId: 'mac-sim', sourceKind: 'codex_desktop', cwd: tmpRoot, externalSessionId: 'ext-ro-1' },
    {
      read: async (cursorId) => acp.request('_session/read', { sessionId: 'ext-ro-1', cwd: tmpRoot, cursorId }),
      close: () => {},
    },
  );
  assert.equal(state.messages.length, 2);
  assert.equal(state.messages[0].text, 'Inspect log only');

  const peerBinary = process.platform === 'win32'
    ? (() => {
        const cmd = join(tmpRoot, 'readonly-peer.cmd');
        writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${peerScript}" %*\r\n`);
        return cmd;
      })()
    : peerScript;
  // Also check NativeAgent.readTranscript / preview on non-codex returns safe note without invoking load/resume/prompt
  const dshAgent = new NativeAgent(
    { kind: 'gemini', displayName: 'Gemini', available: true, binaryPath: peerBinary, acp: true, capabilities: { streamingJson: true, resumeSession: true, worktreeSupport: false, interactiveApproval: false } },
    tmpRoot,
    () => {},
  );
  t.after(async () => {
    await dshAgent.close();
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await dshAgent.initialize();
  const preview = await dshAgent.preview('ext-ro-1');
  assert.match(preview.note ?? '', /只读回放/);

  const called = (await import('node:fs')).readFileSync(methodLogPath, 'utf8').trim().split('\n');
  assert.ok(called.includes('initialize'));
  assert.ok(called.includes('session/list'));
  assert.ok(called.includes('_session/read'));
  assert.equal(called.includes('session/load'), false);
  assert.equal(called.includes('session/resume'), false);
  assert.equal(called.includes('session/prompt'), false);
});
