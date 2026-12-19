import { createHash } from 'node:crypto';
import {
  directoryKey, projectSessionKey, type BridgeSessionsRequest, type BridgeSessionsResponse,
  type HostInfo, type NativeRequest, type NativeResponse, type ProjectDirectory,
  type ProjectRequest, type ProjectResponse, type SessionSummary, type SuggestionRequest,
} from '@multiharness/protocol';
import { isProjectPath } from './assistant.js';

export interface ObservationDeps {
  hosts: HostInfo[];
  sessions: SessionSummary[];
  project: (input: ProjectRequest) => Promise<ProjectResponse>;
  native: (input: NativeRequest) => Promise<NativeResponse>;
  bridge: (input: BridgeSessionsRequest) => Promise<BridgeSessionsResponse>;
}

export interface BotObservation extends Pick<SuggestionRequest, 'tasks' | 'branches'> {
  tips: (ProjectDirectory & { text: string; rowKey?: string })[];
  fingerprint: string;
  warnings: string[];
  online: number;
  onlineMembers: ProjectDirectory[];
}

type Task = BotObservation['tasks'][number];
type Row = Task & { dir: ProjectDirectory; time: number };
type Source = Pick<NativeRequest, 'harness'> | { harness: 'harness_remote'; remoteAgentId: string };
type Checkout = { dir: ProjectDirectory; host: HostInfo; branch?: { name: string; dirty: boolean; commit: string } };

function label(value: string, max: number) {
  return value.replace(/[\x00-\x1f]+/g, ' ').trim().slice(0, max);
}

// Queue at most three read-only operations across all workspaces. An in-flight
// RPC has its own timeout; a stopped bot discards its response and queues no more.
async function pool(jobs: (() => Promise<void>)[], signal: AbortSignal) {
  signal.throwIfAborted();
  let abort!: () => void;
  const stop = new Promise<never>((_, reject) => { abort = () => reject(signal.reason); });
  signal.addEventListener('abort', abort, { once: true });
  let next = 0;
  try {
    const workers = Array.from({ length: Math.min(3, jobs.length) }, async () => {
      while (next < jobs.length) {
        signal.throwIfAborted();
        await jobs[next++]();
      }
    });
    await Promise.race([Promise.all(workers), stop]);
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function sources(host: HostInfo) {
  const result = new Map<string, Source>();
  for (const harness of host.harnesses) {
    if (!harness) continue;
    const { kind, acp, available } = harness;
    if (acp && (kind === 'codex' || kind === 'deepseek' || (kind === 'gemini' && available) || (kind === 'antigravity' && available))) {
      result.set(kind, { harness: kind });
    }
  }
  for (const agent of (Array.isArray(host.harnessRemoteAgents) ? host.harnessRemoteAgents : [])) {
    const id = agent?.id;
    if (typeof id !== 'string' || !id.trim()) continue;
    result.set('gateway/' + id, { harness: 'harness_remote', remoteAgentId: id });
    if (result.size >= 8) break;
  }
  return result.values();
}

function rules(entries: [string, Row][], checkouts: Checkout[]): BotObservation['tips'] {
  const tips: BotObservation['tips'] = [];
  const running = new Map<string, number>();
  for (const [rowKey, row] of entries) {
    const action = row.state === 'awaiting_approval' ? '核对待审批操作' :
      row.state === 'awaiting_input' ? '补充所需信息' : row.state === 'failed' ? '查看失败原因' : '';
    if (action && tips.length < 6) {
      tips.push({ ...row.dir, rowKey, text: action + ' · ' + row.title.slice(0, 60) });
    }
    if (row.state === 'running') {
      const key = directoryKey(row.dir);
      running.set(key, (running.get(key) ?? 0) + 1);
    }
  }
  for (const { dir, branch } of checkouts) {
    if ((running.get(directoryKey(dir)) ?? 0) > 1) {
      tips.push({ ...dir, text: '多个 Agent 正在同一目录执行。为下一项任务新建独立工作区。' });
    }
    if (branch?.dirty) tips.push({ ...dir, text: '检查 ' + branch.name + ' 的未提交改动。' });
  }
  return tips.slice(0, 12);
}

const priority = ['awaiting_approval', 'awaiting_input', 'failed', 'running', 'idle', '已发现', 'completed', 'aborted'];

export async function observeProject(
  members: ProjectDirectory[], deps: ObservationDeps, signal: AbortSignal,
): Promise<BotObservation> {
  signal.throwIfAborted();
  if (!members.length || members.length > 8) throw new Error('每个 Bot 可巡视 1 到 8 个工作区。');
  const warnings = new Set<string>();
  const scopes = new Map<string, Checkout>();
  const dirs = new Map(members.map(({ hostId, cwd }) => [directoryKey({ hostId, cwd }), { hostId, cwd }]));
  await pool([...dirs].map(([key, dir]) => async () => {
    const host = deps.hosts.find(h => h.hostId === dir.hostId);
    if (!host?.online || host.mode === 'hub-only') {
      warnings.add((host?.name || '目标设备') + ' 离线或不可执行，已跳过。');
      return;
    }
    if (!isProjectPath(dir.cwd, host.platform)) {
      warnings.add(host.name + ' 的目录无效。');
      return;
    }
    try {
      const info = await deps.project({ ...dir, action: 'inspect' });
      signal.throwIfAborted();
      // A moved path, alias or parent checkout must not silently expand the bot's scope.
      const matches = (cwd: string) => directoryKey({ hostId: dir.hostId, cwd }) === key;
      if (typeof info.git !== 'boolean' || !matches(info.cwd)) throw new Error();
      const checkout: Checkout = { dir, host };
      if (info.git) {
        const tree = info.worktrees.find(w => matches(w.path));
        if (!tree || typeof tree.dirty !== 'boolean') throw new Error();
        checkout.branch = { name: label(tree.branch || 'HEAD', 240), dirty: tree.dirty, commit: tree.commit };
      }
      scopes.set(key, checkout);
    } catch {
      signal.throwIfAborted();
      warnings.add(host.name + ' 工作区无法核实，请检查目录或设备连接。');
    }
  }), signal);

  const checkouts = [...dirs.keys()].flatMap(key => scopes.get(key) ?? []);
  const rows = new Map<string, Row>();
  for (const s of deps.sessions) {
    const cwd = s.worktreePath || s.cwd;
    if (typeof cwd !== 'string' || typeof s.title !== 'string' ||
        typeof s.harness !== 'string' || (s.remoteAgentId && typeof s.remoteAgentId !== 'string')) continue;
    const checkout = scopes.get(directoryKey({ hostId: s.hostId, cwd }));
    if (!checkout || s.address?.hostId !== s.hostId || s.address.harness !== s.harness ||
        s.address.sessionId !== s.sessionId || !priority.includes(s.status)) continue;
    rows.set(projectSessionKey(s), {
      dir: checkout.dir, title: label(s.title, 240) || '未命名会话', state: s.status,
      agent: label(s.remoteAgentId || s.harness, 80), time: Date.parse(s.updatedAt) || 0,
    });
  }

  // Only query the first scoped metadata page. Never preview, attach, resume,
  // enumerate unrelated projects or send a prompt to any device.
  await pool(checkouts.flatMap(({ dir, host }) => [...sources(host)].map(source => async () => {
    const gateway = source.harness === 'harness_remote';
    const agent = gateway ? source.remoteAgentId : source.harness;
    try {
      const page = gateway
        ? await deps.bridge({ ...dir, remoteAgentId: source.remoteAgentId, action: 'list' })
        : await deps.native({ ...dir, harness: source.harness, action: 'list' });
      signal.throwIfAborted();
      for (const entry of (page.entries ?? []).slice(0, 24)) {
        if (!entry || typeof entry.cwd !== 'string' || typeof entry.externalSessionId !== 'string' ||
            !entry.externalSessionId || entry.externalSessionId.length > 512 || typeof entry.title !== 'string' ||
            directoryKey({ hostId: dir.hostId, cwd: entry.cwd }) !== directoryKey(dir)) continue;
        const key = projectSessionKey({ ...dir, ...source, externalSessionId: entry.externalSessionId });
        if (rows.has(key)) continue;
        rows.set(key, { dir, title: label(entry.title, 240) || '未命名会话', agent: label(agent, 80),
          state: '已发现', time: Date.parse(entry.updatedAt ?? '') || 0 });
      }
    } catch {
      signal.throwIfAborted();
      warnings.add(host.name + ' · ' + label(agent, 80) + ' 暂时无法读取会话列表。');
    }
  })), signal);

  // Timestamps affect display priority only. Heartbeats, token usage, source
  // order and repeated status updates must not consume additional model calls.
  const compare = ([a]: [string, unknown], [b]: [string, unknown]) => a < b ? -1 : a > b ? 1 : 0;
  const entries = [...rows.entries()].sort(compare);
  const fingerprint = createHash('sha256').update(JSON.stringify({
    checkouts: [...scopes].sort(compare).map(([key, c]) => [key, c.branch]),
    tasks: entries.map(([key, r]) => [key, r.title, r.agent, r.state]),
  })).digest('hex');
  entries.sort(([, a], [, b]) => priority.indexOf(a.state) - priority.indexOf(b.state) || b.time - a.time);
  return {
    tasks: entries.slice(0, 12).map(([, { title, state, agent }]) => ({ title, state, agent })),
    branches: checkouts.flatMap(({ branch }) => branch ? [{ name: branch.name, dirty: branch.dirty }] : []),
    tips: rules(entries, checkouts), fingerprint, warnings: [...warnings].sort().slice(0, 8),
    online: checkouts.length, onlineMembers: checkouts.map(c => c.dir),
  };
}
