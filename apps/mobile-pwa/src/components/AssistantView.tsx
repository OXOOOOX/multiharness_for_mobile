import { type CSSProperties, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_ASSISTANT_PROFILE_ID,
  type AgentMode,
  type ApprovalRequest,
  type AssistantJob,
  type AssistantKind,
  type AssistantMemoryState,
  type AssistantProfile,
  type ExecutionPlan,
  type ExperimentComparison,
  type ExternalVisibility,
  type HostInfo,
  type JobStatus,
  type LrTrialMetrics,
  type OrcaDraft,
  type PlanStep,
  type ProjectGroup,
  type ReferencedSessionRef,
  type ResolveApprovalInput,
  type SessionEvent,
  type SessionSummary,
  type SubmitExperimentInput,
  type SubmitJobInput,
  type SubmitPlanInput,
  type SwarmSubtaskState,
} from '@multiharness/protocol';
import {
  AlertTriangle,
  ArrowUp,
  ArrowUpRight,
  BarChart2,
  BookMarked,
  Brain,
  Check,
  ChevronDown,
  CircleCheck,
  Eye,
  EyeOff,
  FlaskConical,
  Folder,
  GitBranch,
  Layers,
  LoaderCircle,
  PanelRight,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Route,
  ShieldCheck,
  Square,
  X,
} from 'lucide-react';
import { navigation, platformLabel } from './HostBar';
import { AgentIcon, brandStyle } from './AgentIcon';
import { ProfileIcon } from './AssistantProfileModal';
import { accessModeShort } from './WorkspaceManagerModal';
import {
  clearDraft,
  loadDraft,
  newRequestId,
  saveDraft,
  type FollowUpNativeProposal,
  type MultiHarnessApi,
} from '../lib/api';

const AssistantIcon = navigation.assistant.icon;

export const assistantNames: Record<AssistantKind, string> = {
  codex: 'Codex',
  gemini: 'Gemini',
  deepseek: 'DeepSeek',
  antigravity: 'Antigravity',
};

type Selection = Pick<SubmitJobInput, 'model' | 'thinking'>;
type Preferences = { assistant?: AssistantKind } & Partial<Record<AssistantKind, Selection>>;

export function preferenceKey(url: string, hostId?: string) {
  if (!hostId) return '';
  try {
    // Do not include any URL credentials, query string or pairing token.
    const { origin, pathname } = new URL(url || '/', window.location.origin);
    return 'multiharness.assistant.' + JSON.stringify([origin, pathname, hostId]);
  } catch {
    return '';
  }
}

export function readPreferences(key: string): Preferences {
  if (!key) return {};
  try {
    const stored = JSON.parse(localStorage.getItem(key) || '{}');
    const prefs: Preferences = {};
    for (const id of Object.keys(assistantNames) as AssistantKind[]) {
      if (stored.assistant === id) prefs.assistant = id;
      const choice = stored[id];
      if (typeof choice?.model === 'string' && typeof choice?.thinking === 'string') {
        prefs[id] = { model: choice.model, thinking: choice.thinking };
      }
    }
    return prefs;
  } catch {
    return {};
  }
}

const levels = new Map(
  Object.entries({
    off: '关闭',
    on: '开启',
    none: '无',
    minimal: '最小',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最大',
    ultra: '超高',
    persistent: '持续',
  }),
);
const modeNames: Record<AgentMode, string> = {
  auto: '自动',
  native: 'APP可见',
  background: '静默后台',
};
const modeOptions: Array<{ key: AgentMode; label: string; desc: string }> = [
  { key: 'auto', label: '自动', desc: '按任务性质自动选择 APP 可见或静默后台' },
  { key: 'native', label: 'APP可见', desc: '以原生会话执行，可在对应客户端 App 中查看与接管' },
  { key: 'background', label: '静默后台', desc: '后台只读执行，不打扰客户端会话列表' },
];

const THINKING_ORDER = [
  'off',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'on',
  'persistent',
];
const THINKING_RANK = new Map(THINKING_ORDER.map((v, i) => [v, i]));
function sortThinkingLevels(items: string[]) {
  return [...items].sort((a, b) => {
    const ra = THINKING_RANK.get(a.toLowerCase()) ?? 999;
    const rb = THINKING_RANK.get(b.toLowerCase()) ?? 999;
    return ra - rb;
  });
}

function thinkingLabel(value: string) {
  return levels.get(value.toLowerCase()) ?? value;
}

export function thinkingOption(value: string) {
  const label = thinkingLabel(value);
  return label === value ? value : label + ' · ' + value;
}

const statusLabels: Record<JobStatus, string> = {
  planning: '正在规划',
  awaiting_approval: '待审批',
  dispatching: '派发中',
  running: '执行中',
  reconnecting: '等待重连',
  completed: '已完成',
  denied: '已拒绝',
  failed: '失败',
  interrupted: '已中断',
};

const planStatusLabels: Record<ExecutionPlan['status'], string> = {
  draft: '草稿',
  awaiting_approval: '待审批',
  approved: '已批准',
  running: '执行中',
  completed: '已完成',
  partial_failed: '部分失败',
  denied: '已拒绝',
  expired: '已过期',
  cancelled: '已取消',
  needs_reconcile: '待对账',
};

const visibilityLabels: Record<ExternalVisibility, string> = {
  verified_visible: '原端可见',
  unverified: '未验证',
  isolated_verified: '已验证无痕隔离',
  may_leave_trace: '外部可能留痕',
  not_applicable: '不适用',
};

const shortTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const logTime = new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium', hour12: false });

function jobTarget(job: AssistantJob, hosts: HostInfo[]) {
  if (!job.plan || job.plan.kind === 'reply' || job.plan.kind === 'swarm') return;
  const hostId = job.plan.hostId;
  return hosts.find((host) => host.hostId === hostId);
}

const subtaskStatusLabels: Record<SwarmSubtaskState['status'], string> = {
  pending: '待派发',
  dispatching: '派发中',
  running: '执行中',
  reconnecting: '等待重连',
  completed: '已完成',
  failed: '失败',
  interrupted: '已中断',
};

function formatIdleDuration(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem ? `${min} 分 ${rem} 秒` : `${min} 分钟`;
}

function shortToolLabel(name: string): string {
  const trimmed = name.replace(/\s+/g, ' ').trim();
  return trimmed.length > 48 ? trimmed.slice(0, 48) + '…' : trimmed;
}

function SwarmSubtasksPanel({
  subtasks,
  hosts,
  sessions,
  approvals,
  eventsBySession,
  onNative,
  onAbortSession,
  job,
}: {
  subtasks: SwarmSubtaskState[];
  hosts: HostInfo[];
  sessions: SessionSummary[];
  approvals: ApprovalRequest[];
  eventsBySession?: Record<string, SessionEvent[]>;
  onNative: AssistantProps['onNative'];
  onAbortSession?: (sessionId: string) => Promise<void>;
  job: AssistantJob;
}) {
  const hasActive = subtasks.some((s) => ['dispatching', 'running', 'reconnecting'].includes(s.status));
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [abortingId, setAbortingId] = useState<string | null>(null);

  useEffect(() => {
    if (!hasActive) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, [hasActive]);

  const doneCount = subtasks.filter((s) => s.status === 'completed').length;
  return (
    <section className="swarm-panel" aria-label="蜂群子任务进度">
      <div className="swarm-panel-head">
        <span>蜂群子任务（{doneCount}/{subtasks.length} 完成）</span>
        <span className="badge accent">并行 subagents</span>
      </div>
      <div className="swarm-grid">
        {subtasks.map((sub) => {
          const hostName = sub.result?.hostName || hosts.find((h) => h.hostId === sub.plan.hostId)?.name || sub.plan.hostId;
          const linkedSession =
            (sub.result?.sessionId ? sessions.find((s) => s.sessionId === sub.result?.sessionId) : undefined) ??
            sessions.find((s) => s.taskId === sub.executionId);
          const isSubActive = ['dispatching', 'running', 'reconnecting'].includes(sub.status);
          const events = linkedSession ? (eventsBySession?.[linkedSession.sessionId] ?? []) : [];
          const pendingCount = linkedSession
            ? approvals.filter((a) => a.state === 'pending' && a.sessionId === linkedSession.sessionId).length
            : 0;
          const lastEvent = events.at(-1);
          const lastActiveIso = lastEvent?.ts ?? linkedSession?.updatedAt ?? sub.updatedAt;
          const idleMs = Math.max(0, nowMs - (Date.parse(lastActiveIso) || nowMs));
          const isStale = isSubActive && pendingCount === 0 && idleMs >= 120_000;

          let phaseText = subtaskStatusLabels[sub.status];
          if (isSubActive) {
            if (pendingCount > 0) {
              phaseText = `等待审批（${pendingCount}）`;
            } else if (lastEvent) {
              const resolvedCalls = new Set(
                events.filter((e) => e.type === 'tool_result').map((e) => e.callId),
              );
              const pendingCall = [...events]
                .reverse()
                .find((e): e is Extract<SessionEvent, { type: 'tool_call' }> =>
                  e.type === 'tool_call' && !resolvedCalls.has(e.callId),
                );
              if (pendingCall && lastEvent.type !== 'chunk') {
                phaseText = `调用工具：${shortToolLabel(pendingCall.toolName)}`;
              } else if (lastEvent.type === 'tool_result') {
                phaseText = `工具返回：${shortToolLabel(lastEvent.toolName)}（${lastEvent.ok ? '成功' : '失败'}）`;
              } else if (lastEvent.type === 'chunk') {
                phaseText = `正在输出（${events.length} 条流事件）`;
              } else if (lastEvent.type === 'tool_call') {
                phaseText = `调用工具：${shortToolLabel(lastEvent.toolName)}`;
              }
            }
          }

          const previewText = isSubActive
            ? events
                .filter((e): e is Extract<SessionEvent, { type: 'chunk' }> => e.type === 'chunk' && e.role === 'assistant')
                .slice(-60)
                .map((e) => e.text)
                .join('')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(-140)
            : '';

          const canAbort = Boolean(
            isSubActive &&
              linkedSession &&
              onAbortSession &&
              ['running', 'awaiting_approval'].includes(linkedSession.status),
          );

          return (
            <div key={sub.subtaskId} className="swarm-subtask-card">
              <div className="swarm-subtask-head">
                <strong>{sub.label}</strong>
                <span className={'badge ' + (sub.status === 'completed' ? 'ok' : sub.status === 'failed' || sub.status === 'interrupted' ? 'danger' : 'accent')}>
                  {subtaskStatusLabels[sub.status]}
                </span>
              </div>
              <div className="swarm-subtask-meta">
                <span>{assistantNames[sub.plan.harness]} ({hostName})</span>
                <span>· {sub.plan.mode === 'native' ? 'APP可见' : '静默后台'}</span>
                {sub.result?.elapsedMs !== undefined && <span>· {sub.result.elapsedMs} ms</span>}
              </div>
              {isSubActive && (
                <div className="swarm-live-brief" aria-live="polite">
                  <div className="swarm-live-phase">
                    <span>{phaseText}</span>
                    <span className={isStale ? 'swarm-live-stale' : 'muted'}>
                      {isStale ? `⚠ 静默 ${formatIdleDuration(idleMs)}` : `活跃于 ${formatIdleDuration(idleMs)} 前`}
                    </span>
                  </div>
                  {previewText && (
                    <div className="swarm-live-preview" title={previewText}>
                      …{previewText}
                    </div>
                  )}
                </div>
              )}
              {sub.error && <div className="job-error" style={{ fontSize: 11 }}>{sub.error}</div>}
              {sub.result?.output && (
                <details className="swarm-subtask-output">
                  <summary>查看子任务输出</summary>
                  <pre>{sub.result.output}</pre>
                </details>
              )}
              {(linkedSession || canAbort) && (
                <div className="swarm-subtask-actions">
                  {linkedSession && (
                    <button
                      type="button"
                      className="session-link"
                      style={{ marginTop: 0, fontSize: 11 }}
                      onClick={() => onNative(job, linkedSession)}
                    >
                      {isSubActive ? '查看实时会话' : '打开原生会话'} <ArrowUpRight size={13} />
                    </button>
                  )}
                  {canAbort && linkedSession && (
                    <button
                      type="button"
                      className="btn ws-small-btn"
                      style={{ minHeight: 24, padding: '2px 8px', fontSize: 11 }}
                      disabled={abortingId === linkedSession.sessionId}
                      onClick={async () => {
                        setAbortingId(linkedSession.sessionId);
                        try {
                          await onAbortSession!(linkedSession.sessionId);
                        } finally {
                          setAbortingId(null);
                        }
                      }}
                    >
                      <Square size={10} />
                      <span>{abortingId === linkedSession.sessionId ? '中止中' : '中止'}</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function active(job: AssistantJob) {
  return ['planning', 'awaiting_approval', 'dispatching', 'running', 'reconnecting'].includes(job.status);
}

interface AssistantProps {
  seed?: { goal: string; cwd: string };
  retractedComposer?: { draft: string; attachedProjectIds: string[] } | null;
  onConsumeRetracted?: () => void;
  onRetractToNew?: (payload: { draft: string; attachedProjectIds: string[] }) => void;
  orcaDraft?: OrcaDraft | null;
  api?: MultiHarnessApi;
  hosts: HostInfo[];
  hub?: HostInfo;
  hubBaseUrl?: string;
  jobs: AssistantJob[];
  approvals: ApprovalRequest[];
  plans?: ExecutionPlan[];
  experiments?: ExperimentComparison[];
  connected: boolean;
  onSubmit: (input: SubmitJobInput) => Promise<void>;
  onResolve: (input: ResolveApprovalInput) => Promise<void>;
  onPlanUpdated?: (plan: ExecutionPlan) => void;
  onExperimentUpdated?: (exp: ExperimentComparison) => void;
  onSelectThread?: (threadId: string | null) => void;
  onNew: () => void;
  sessions: SessionSummary[];
  eventsBySession?: Record<string, SessionEvent[]>;
  onAbortSession?: (sessionId: string) => Promise<void>;
  groups?: ProjectGroup[];
  profiles?: AssistantProfile[];
  activeProfile?: AssistantProfile;
  onSelectProfile?: (profileId: string) => void;
  onOpenProfileModal?: (opts?: { editId?: string | null; create?: boolean }) => void;
  assistantMemory?: AssistantMemoryState;
  scopedMemory?: AssistantMemoryState;
  onOpenMemory?: () => void;
  onMemoryUpdated?: (memory: AssistantMemoryState, scope?: string) => void;
  activeProjectId?: string | null;
  onSelectProject?: (id: string | null) => void;
  onOpenWorkspaces?: (opts?: { editId?: string | null; create?: boolean }) => void;
  onNative: (job: AssistantJob, session?: SessionSummary) => void;
}

interface JobApprovalProps {
  job: AssistantJob;
  approval?: ApprovalRequest;
  target?: HostInfo;
  connected: boolean;
  onResolve: AssistantProps['onResolve'];
}

function JobApproval({ job, approval, target, hosts = [], groups = [], connected, onResolve }: JobApprovalProps & { hosts?: HostInfo[]; groups?: ProjectGroup[] }) {
  const [resolving, setResolving] = useState(false);
  const [error, setError] = useState('');
  const plan = job.plan;
  if (!plan || plan.kind === 'reply') return null;

  const decide = async (decision: 'approve' | 'deny') => {
    if (!approval || approval.state !== 'pending' || resolving) return;
    setResolving(true);
    setError('');
    try {
      await onResolve({ approvalId: approval.id, decision });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setResolving(false);
    }
  };

  const disabled = !connected || resolving || approval?.state !== 'pending';
  if (plan.kind === 'swarm') {
    const anyOffline = plan.subtasks.some((st) => !hosts.some((h) => h.hostId === st.hostId && h.online));
    const hasNative = plan.subtasks.some((st) => st.mode === 'native');
    return (
      <section className="approval-sheet">
        <h3>
          <ShieldCheck size={18} />
          确认蜂群执行
          <span className="badge accent">蜂群编排 · {plan.subtasks.length} 个子任务</span>
          {hasNative && <span className="badge danger">高风险</span>}
        </h3>
        {plan.message && <p className="muted" style={{ margin: '6px 0' }}>{plan.message}</p>}
        <div className="swarm-approval-list">
          {plan.subtasks.map((st, idx) => {
            const h = hosts.find((x) => x.hostId === st.hostId);
            const g = st.projectGroupId ? groups.find((x) => x.id === st.projectGroupId) : undefined;
            return (
              <div key={st.subtaskId} className="swarm-subtask-card">
                <div className="swarm-subtask-head">
                  <strong>{idx + 1}. {st.label}</strong>
                  <span className={'badge ' + (st.mode === 'native' ? 'danger' : 'neutral')}>
                    {st.mode === 'native' ? 'APP可见' : '静默后台'}
                  </span>
                </div>
                <div className="swarm-subtask-meta">
                  <span>{assistantNames[st.harness]} ({h?.name ?? st.hostId})</span>
                  {!h?.online && <span className="job-error">· 离线</span>}
                  {g && <span>· 项目 {g.name}</span>}
                </div>
                <div className="job-text" style={{ fontSize: 12 }}>{st.prompt}</div>
              </div>
            );
          })}
        </div>
        {error && <p className="error-banner" role="alert">{error}</p>}
        <div className="row-gap">
          <button className="btn primary" disabled={disabled || anyOffline} onClick={() => void decide('approve')}>
            <Check size={15} />批准并并行派发 {plan.subtasks.length} 个子任务
          </button>
          <button className="btn" disabled={disabled} onClick={() => void decide('deny')}>
            <X size={15} />拒绝
          </button>
        </div>
      </section>
    );
  }
  const channelLabel =
    plan.kind === 'train-smoke'
      ? '双学习率/冒烟计算'
      : plan.mode === 'native'
        ? '原生 ACP'
        : '后台只读';

  return (
    <section className="approval-sheet">
      <h3>
        <ShieldCheck size={18} />
        确认执行
        <span className="badge accent">{channelLabel}</span>
        {(approval?.risk === 'high' || (plan.kind === 'agent' && plan.mode === 'native')) && (
          <span className="badge danger">高风险</span>
        )}
      </h3>
      {approval?.visibilityNotice && (
        <div className="error-banner" role="note" style={{ marginTop: 8 }}>
          <AlertTriangle size={15} />
          <span>{approval.visibilityNotice}</span>
        </div>
      )}
      <dl className="properties">
        <dt>执行设备</dt>
        <dd>{target?.name || plan.hostId}{!target?.online && ' · 离线，等待重新连接'}</dd>
        <dt>助理模型</dt>
        <dd>{assistantNames[job.assistant]} · {job.model || '客户端默认'}{job.thinking ? ` (${thinkingLabel(job.thinking)})` : ''}</dd>
        <dt>执行通道</dt>
        <dd>
          {plan.kind === 'agent'
            ? `${assistantNames[plan.harness]} · ${channelLabel}（执行端沿用其设备默认配置）`
            : 'CPU 训练一轮 · train-smoke'}
        </dd>
        <dt>路由原因</dt>
        <dd>{plan.message || (plan.kind === 'agent' && plan.mode === 'native' ? '涉及项目操作或原生上下文' : '只读分析任务')}</dd>
        <dt>预计可见性</dt>
        <dd>
          <span className="badge">
            {plan.kind === 'agent' && plan.mode === 'native' ? '原端线程可见' : '平台折叠（外部留痕按来源配置）'}
          </span>
        </dd>
        {plan.kind === 'agent' && plan.mode === 'native' && (
          <>
            {plan.projectGroupId && (() => {
              const g = groups.find((x) => x.id === plan.projectGroupId);
              const member = g?.members.find((m) => m.hostId === plan.hostId);
              const effectiveAccess = member?.accessMode ?? g?.accessMode ?? 'approval_required';
              return (
                <>
                  <dt>所属项目</dt>
                  <dd>
                    {g?.name || plan.projectGroupId}
                    <span className={'ws-perm-badge ' + effectiveAccess} style={{ marginLeft: 6 }}>
                      {accessModeShort[effectiveAccess]}
                    </span>
                  </dd>
                </>
              );
            })()}
            <dt>项目目录</dt><dd className="mono">{plan.cwd || target?.nativeCwd}</dd>
            <dt>权限</dt><dd>在目标项目中启动原生 Agent，可能修改文件。工具授权请求会单独显示。</dd>
          </>
        )}
        {plan.kind === 'agent' && <><dt>完整指令</dt><dd className="job-text">{plan.prompt}</dd></>}
      </dl>
      {error && <p className="error-banner" role="alert">{error}</p>}
      <div className="row-gap">
        <button className="btn primary" disabled={disabled || !target?.online} onClick={() => void decide('approve')}>
          <Check size={15} />批准执行
        </button>
        <button className="btn" disabled={disabled} onClick={() => void decide('deny')}>
          <X size={15} />拒绝
        </button>
      </div>
    </section>
  );
}

function JobReply({ job }: { job: AssistantJob }) {
  const result = job.result;
  const message = job.error || job.summary || (job.status === 'denied' ? '已拒绝本次派工。' : job.plan?.message)
    || statusLabels[job.status];
  return (
    <>
      <div className={'job-text' + (job.error ? ' job-error' : '')}>{message}</div>
      {job.status === 'completed' && result?.epochs !== undefined && (
        <div className="results">
          <h3><CircleCheck size={21} />训练完成</h3>
          <dl>
            <dt>训练轮数</dt><dd>{result.epochs}</dd>
            <dt>初始损失</dt><dd>{result.lossBefore}</dd>
            <dt>最终损失</dt><dd>{result.lossAfter}</dd>
            <dt>耗时</dt><dd>{result.elapsedMs} ms</dd>
          </dl>
        </div>
      )}
      {result?.output && result.output !== message && (
        <details className="raw-output"><summary>查看执行输出</summary><pre>{result.output}</pre></details>
      )}
    </>
  );
}

function NativeJobLink({ job, sessions, approvals, onNative }: Pick<AssistantProps, 'sessions' | 'approvals' | 'onNative'> & {
  job: AssistantJob;
}) {
  const plan = job.plan;
  if (plan?.kind !== 'agent') return null;
  if (plan.mode !== 'native') {
    if (job.status !== 'completed' || !job.result) return null;
    const linked = sessions.find(s => s.native && s.taskId === job.id);
    if (linked) return <button className="session-link" onClick={() => onNative(job, linked)}>
      打开原生会话 <ArrowUpRight size={15} />
    </button>;
    return <button className="session-link" onClick={() => onNative(job)}>
      转为原生会话 <ArrowUpRight size={15} />
    </button>;
  }
  const session = sessions.find((s) => s.native && s.hostId === plan.hostId && s.harness === plan.harness &&
    (job.result?.sessionId ? s.sessionId === job.result.sessionId : s.taskId === job.id));
  if (!session) return job.result?.sessionId ? <p className="empty-note">当前列表中未找到原生会话，请在执行设备上查看。</p> : null;
  const pending = approvals.some((a) => a.state === 'pending' && a.sessionId === session.sessionId &&
    a.address.hostId === session.hostId && a.address.harness === session.harness);
  return <button className="session-link" onClick={() => onNative(job, session)}>
    {pending ? '查看原生会话并审批' : '打开原生会话'} <ArrowUpRight size={15} />
  </button>;
}

function Inspector({ jobs, job, hosts, groups = [], onSelect, onClose }: {
  jobs: AssistantJob[];
  job?: AssistantJob;
  hosts: HostInfo[];
  groups?: ProjectGroup[];
  onSelect: (jobId: string) => void;
  onClose: () => void;
}) {
  const target = job && jobTarget(job, hosts);
  const platform = job?.result?.platform || target?.platform;
  const hostName = job?.result?.hostName || target?.name;
  const boundGroup = job?.projectGroupId ? groups.find((g) => g.id === job.projectGroupId) : undefined;
  return (
    <aside className="inspector" aria-label="任务详情">
      <header className="pane-title">
        <h2>任务详情</h2>
        {job && (
          <span className={'badge ' + job.status}>
            {job.status === 'completed' && <Check size={14} />}{statusLabels[job.status]}
          </span>
        )}
        <button className="icon-button compact-only" onClick={onClose} aria-label="关闭详情"><X size={18} /></button>
      </header>
      <div className="inspector-body">
        {job ? (
          <>
            {jobs.length > 1 && (
              <select className="select job-picker" aria-label="查看本次对话的任务"
                value={job.id} onChange={(e) => onSelect(e.target.value)}>
                {jobs.map((entry) => (
                  <option key={entry.id} value={entry.id}>{shortTime.format(new Date(entry.createdAt))} · {entry.goal}</option>
                ))}
              </select>
            )}
            <dl className="properties">
              <dt>任务 ID</dt><dd className="job-id" title={job.id}>{job.id}</dd>
              <dt>助理端</dt><dd>{assistantNames[job.assistant]}</dd>
              <dt>助理模型</dt><dd>{job.model || '客户端默认'}</dd>
              <dt>助理 Thinking</dt><dd>{job.thinking ? thinkingOption(job.thinking) : '客户端默认'}</dd>
              {hostName && <><dt>执行设备</dt><dd>{hostName}</dd></>}
              {platform && <><dt>环境</dt><dd>{platformLabel(platform)}</dd></>}
              {job.plan?.kind === 'swarm' && (
                <>
                  <dt>执行方式</dt><dd>蜂群并行 · {job.plan.subtasks.length} 个子任务</dd>
                </>
              )}
              {job.plan?.kind === 'agent' && <>
                <dt>执行通道</dt><dd>{assistantNames[job.plan.harness]} · {job.plan.mode === 'native' ? '原生 ACP' : '后台只读'}</dd>
                <dt>执行端配置</dt><dd>沿用设备默认模型与 Thinking</dd>
                {job.plan.cwd && <><dt>项目目录</dt><dd className="mono">{job.plan.cwd}</dd></>}
              </>}
              {job.strictNoTrace && <><dt>无痕校验</dt><dd>已开启（仅允许已验证隔离通道）</dd></>}
              {job.projectGroupId && <><dt>工作目录</dt><dd>{boundGroup?.name || job.projectGroupId}</dd></>}
              {job.result && <>
                <dt>耗时</dt><dd>{job.result.elapsedMs} ms</dd>
                <dt>退出码</dt><dd>{job.result.exitCode}</dd>
              </>}
            </dl>
            <h3>执行日志</h3>
            <ol className={'timeline ' + job.status}>
              {job.logs.map((log, index) => (
                <li key={index}>
                  <time dateTime={log.at}>{logTime.format(new Date(log.at))}</time>
                  <span>{log.message}</span>
                </li>
              ))}
            </ol>
          </>
        ) : (
          <p className="empty-note">发送任务后，在这里查看执行设备、进度与日志。</p>
        )}
      </div>
    </aside>
  );
}

function LossSparkline({ curve, color }: { curve: number[]; color: string }) {
  if (!curve.length) return <div className="muted" style={{ fontSize: 12 }}>暂无损失曲线点</div>;
  const w = 220;
  const h = 54;
  const min = Math.min(...curve);
  const max = Math.max(...curve);
  const span = max - min || 1;
  const points = curve
    .map((v, idx) => {
      const x = curve.length === 1 ? w / 2 : (idx / (curve.length - 1)) * (w - 8) + 4;
      const y = h - 6 - ((v - min) / span) * (h - 12);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg width="100%" viewBox={`0 0 ${w} ${h}`} style={{ background: 'var(--bg-elev)', borderRadius: 6 }}>
      <polyline fill="none" stroke={color} strokeWidth="2" points={points} />
    </svg>
  );
}

function ExperimentCard({
  exp,
  hosts,
  approvals,
  api,
  connected,
  onResolve,
  onUpdated,
}: {
  exp: ExperimentComparison;
  hosts: HostInfo[];
  approvals: ApprovalRequest[];
  api?: MultiHarnessApi;
  connected: boolean;
  onResolve: (input: ResolveApprovalInput) => Promise<void>;
  onUpdated?: (exp: ExperimentComparison) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const approval = approvals.find((a) => a.id === exp.approvalId);
  const hostName = hosts.find((h) => h.hostId === exp.spec.hostId)?.name || exp.spec.hostId;
  const canCancel = exp.status === 'running' || exp.status === 'awaiting_approval';

  const handleCancel = async () => {
    if (!api || busy) return;
    setBusy(true);
    setErr('');
    try {
      const next = await api.cancelExperiment(exp.experimentId);
      onUpdated?.(next);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const renderTrial = (t: LrTrialMetrics, color: string) => (
    <div key={t.trialIndex} className="card" style={{ padding: 10 }}>
      <div className="row-gap" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
        <strong>LR #{t.trialIndex + 1}: {t.learningRate}</strong>
        <span className={'badge ' + (t.status === 'completed' ? 'ok' : t.status === 'failed' ? 'danger' : 'accent')}>
          {t.status}
        </span>
      </div>
      <LossSparkline curve={t.lossCurve} color={color} />
      <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
        轮次 {t.epochsCompleted}/{t.epochsRequested} · 耗时 {t.elapsedMs} ms
      </div>
      <div className="mono" style={{ fontSize: 12, marginTop: 2 }}>
        Loss: {t.initialLoss?.toFixed(4) ?? '—'} → {t.finalLoss?.toFixed(4) ?? '—'}
        {t.accuracy !== undefined ? ` · Acc ${(t.accuracy * 100).toFixed(1)}%` : ''}
      </div>
      {t.checksum && <div className="mono muted" style={{ fontSize: 11 }}>校验 {t.checksum.slice(0, 12)}</div>}
      {t.error && <div className="job-error" style={{ fontSize: 12 }}>{t.error}</div>}
    </div>
  );

  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <div className="card-header">
        <div className="row-gap">
          <FlaskConical size={16} />
          <strong>双学习率实验 · {exp.spec.templateId}</strong>
          <span className="badge">{hostName}</span>
          <span className="badge">{exp.gpuProbe}</span>
        </div>
        <div className="row-gap">
          <span className={'badge ' + (exp.comparable ? 'ok' : 'warn')}>
            {exp.comparable ? '可比较' : '不可比较'}
          </span>
          {exp.comparable && exp.winnerLr !== undefined && (
            <span className="badge accent">胜出 LR: {exp.winnerLr}</span>
          )}
          <span className={'badge ' + (exp.status === 'completed' ? 'ok' : exp.status === 'failed' ? 'danger' : 'warn')}>
            {exp.status}
          </span>
        </div>
      </div>

      <div className="muted mono" style={{ fontSize: 12, marginBottom: 8 }}>
        数据集: {exp.spec.datasetId} · Seed: {exp.spec.seed} · Epochs: {exp.spec.epochs} ·
        Commit: {exp.spec.codeCommit.slice(0, 8)}{exp.spec.codeDirty ? ' (dirty)' : ''} ·
        Digest: {exp.spec.inputDigest.slice(0, 10)}
      </div>

      {!exp.comparable && exp.incomparableReason && (
        <p className="badge warn" style={{ marginBottom: 8 }}>
          条件不一致，禁止评胜负：{exp.incomparableReason}
        </p>
      )}
      {exp.summary && <p style={{ margin: '0 0 8px' }}>{exp.summary}</p>}
      {err && <p className="error-banner">{err}</p>}

      <div className="grid-2">
        {renderTrial(exp.trials[0], '#4847ec')}
        {renderTrial(exp.trials[1], '#187842')}
      </div>

      <div className="row-gap" style={{ marginTop: 10 }}>
        {exp.status === 'awaiting_approval' && approval?.state === 'pending' && (
          <>
            <button
              type="button"
              className="btn primary"
              disabled={!connected || busy}
              onClick={() => void onResolve({ approvalId: approval.id, decision: 'approve' })}
            >
              <Check size={14} />批准运行双学习率实验
            </button>
            <button
              type="button"
              className="btn"
              disabled={!connected || busy}
              onClick={() => void onResolve({ approvalId: approval.id, decision: 'deny' })}
            >
              <X size={14} />拒绝
            </button>
          </>
        )}
        {canCancel && api && (
          <button type="button" className="btn danger" disabled={busy} onClick={() => void handleCancel()}>
            <Square size={13} />取消实验
          </button>
        )}
      </div>
    </div>
  );
}

function PlanCard({
  plan,
  hosts,
  approvals,
  sessions,
  api,
  connected,
  onResolve,
  onPlanUpdated,
}: {
  plan: ExecutionPlan;
  hosts: HostInfo[];
  approvals: ApprovalRequest[];
  sessions: SessionSummary[];
  api?: MultiHarnessApi;
  connected: boolean;
  onResolve: (input: ResolveApprovalInput) => Promise<void>;
  onPlanUpdated?: (plan: ExecutionPlan) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [followUps, setFollowUps] = useState<FollowUpNativeProposal[]>([]);
  const [showWriteback, setShowWriteback] = useState(false);
  const [selectedStepIds, setSelectedStepIds] = useState<Set<string>>(
    () => new Set(plan.receipts.filter((r) => r.status === 'completed' && r.output).map((r) => r.stepId)),
  );
  const [editedContent, setEditedContent] = useState('');
  const [wbHostId, setWbHostId] = useState(plan.steps[0]?.hostId ?? hosts[0]?.hostId ?? '');
  const [wbHarness, setWbHarness] = useState<AssistantKind>(plan.steps[0]?.harness ?? 'codex');
  const [wbCwd, setWbCwd] = useState(plan.steps[0]?.cwd ?? '');
  const [wbSessionId, setWbSessionId] = useState(
    () => plan.receipts.find((r) => r.sessionId)?.sessionId ?? '',
  );
  const [wbSentNote, setWbSentNote] = useState('');

  const approval = approvals.find((a) => a.id === plan.approvalId);
  const hostName = (id: string) => hosts.find((h) => h.hostId === id)?.name || id;
  const blockedReceipts = plan.receipts.filter((r) => r.status === 'blocked');

  const openWriteback = () => {
    const completed = plan.receipts.filter((r) => r.status === 'completed' && r.output);
    const chosen = new Set(completed.map((r) => r.stepId));
    setSelectedStepIds(chosen);
    const text = completed
      .map((r) => {
        const title = plan.steps.find((s) => s.stepId === r.stepId)?.title || r.stepId;
        return `### ${title}\n${r.output}`;
      })
      .join('\n\n');
    setEditedContent(text);
    setShowWriteback(true);
  };

  const handleCancelPlan = async () => {
    if (!api || busy) return;
    setBusy(true);
    setError('');
    try {
      const updated = await api.cancelPlan(plan.planId);
      onPlanUpdated?.(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const loadFollowUps = async () => {
    if (!api || busy) return;
    setBusy(true);
    setError('');
    try {
      const detail = await api.getPlan(plan.planId);
      onPlanUpdated?.(detail.plan);
      setFollowUps(detail.followUps ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const submitFollowUpPlan = async (proposal: FollowUpNativeProposal) => {
    if (!api || busy) return;
    setBusy(true);
    setError('');
    try {
      const created = await api.submitPlan({
        ...proposal.suggestedInput,
        requestId: newRequestId(),
      });
      onPlanUpdated?.(created);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const submitWriteback = async () => {
    if (!api || busy || !editedContent.trim() || !wbCwd.trim()) return;
    setBusy(true);
    setError('');
    setWbSentNote('');
    try {
      const res = await api.prepareWriteback(plan.planId, {
        requestId: newRequestId(),
        targetHostId: wbHostId,
        targetHarness: wbHarness,
        targetCwd: wbCwd.trim(),
        sessionId: wbSessionId.trim() || undefined,
        editedContent: editedContent.trim(),
        selectedStepIds: [...selectedStepIds],
      });
      if (res.plan) onPlanUpdated?.(res.plan);
      setWbSentNote(`已提交写回审批请求 (${res.approval.id.slice(0, 8)})，请在审批中心或上方批准。`);
      setShowWriteback(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <div className="card-header">
        <div className="row-gap">
          <Layers size={16} />
          <strong>{plan.intent}</strong>
          <span className="badge mono">v{plan.version} · {plan.digest.slice(0, 10)}</span>
          {plan.strictNoTrace && <span className="badge ok"><EyeOff size={12} />严格无痕</span>}
        </div>
        <span className={'badge ' + (plan.status === 'completed' ? 'ok' : plan.status === 'partial_failed' ? 'danger' : 'accent')}>
          {planStatusLabels[plan.status]}
        </span>
      </div>

      {plan.visibilityNotice && (
        <div className="error-banner" role="note" style={{ marginBottom: 8 }}>
          <AlertTriangle size={15} />
          <span>{plan.visibilityNotice}</span>
        </div>
      )}

      <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
        通道: {plan.chosenMode} · 允许步骤 {plan.allowedStepIds.length}/{plan.steps.length} ·
        有效期至 {new Date(plan.expiresAt).toLocaleTimeString('zh-CN')}
      </div>

      {error && <p className="error-banner">{error}</p>}
      {wbSentNote && <p className="badge ok" style={{ marginBottom: 8 }}>{wbSentNote}</p>}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {plan.steps.map((step: PlanStep) => {
          const receipt = plan.receipts.find((r) => r.stepId === step.stepId);
          return (
            <details key={step.stepId} className="card" style={{ padding: '8px 12px' }}>
              <summary className="row-gap" style={{ justifyContent: 'space-between', listStyle: 'none' }}>
                <div className="row-gap">
                  <strong>{step.title}</strong>
                  <span className="badge">{step.readOnly ? '只读' : '可写'}</span>
                  <span className="badge">{hostName(step.hostId)}</span>
                  <span className="badge">{step.harness || step.kind}</span>
                  <span className="badge">{visibilityLabels[step.estimatedVisibility]}</span>
                </div>
                <span className={'badge ' + (receipt?.status === 'completed' ? 'ok' : receipt?.status === 'failed' || receipt?.status === 'blocked' ? 'danger' : 'neutral')}>
                  {receipt?.status ?? '待批准'}
                </span>
              </summary>
              <div style={{ marginTop: 8, fontSize: 13 }}>
                <div className="muted">
                  路由原因: {step.reason} · 模型: {step.model || '沿用执行端默认'}
                  {step.thinking ? ` (${thinkingLabel(step.thinking)})` : ''}
                  {step.cwd ? ` · 目录 ${step.cwd}` : ''}
                </div>
                {step.inputSlice && (
                  <pre className="code-block" style={{ marginTop: 6, maxHeight: 120 }}>{step.inputSlice}</pre>
                )}
                {receipt?.output && (
                  <pre className="code-block" style={{ marginTop: 6, maxHeight: 200 }}>{receipt.output}</pre>
                )}
                {receipt?.error && (
                  <p className="error-banner" style={{ marginTop: 6 }}>{receipt.error}</p>
                )}
                {receipt?.requestedTool && (
                  <p className="badge warn" style={{ marginTop: 6 }}>
                    受阻工具申请：{receipt.requestedTool}
                  </p>
                )}
              </div>
            </details>
          );
        })}
      </div>

      <div className="row-gap" style={{ marginTop: 10 }}>
        {plan.status === 'awaiting_approval' && approval?.state === 'pending' && (
          <>
            <button
              type="button"
              className="btn primary"
              disabled={!connected || busy}
              onClick={() => void onResolve({ approvalId: approval.id, decision: 'approve' })}
            >
              <Check size={14} />一键批准计划内只读子任务 ({plan.allowedStepIds.length})
            </button>
            <button
              type="button"
              className="btn"
              disabled={!connected || busy}
              onClick={() => void onResolve({ approvalId: approval.id, decision: 'deny' })}
            >
              <X size={14} />拒绝
            </button>
          </>
        )}
        {['awaiting_approval', 'approved', 'running'].includes(plan.status) && api && (
          <button type="button" className="btn danger" disabled={busy} onClick={() => void handleCancelPlan()}>
            <Square size={13} />取消计划
          </button>
        )}
        {(blockedReceipts.length > 0 || plan.status === 'partial_failed') && api && (
          <button type="button" className="btn" disabled={busy} onClick={() => void loadFollowUps()}>
            查看受阻工具与原生跟进建议
          </button>
        )}
        {plan.receipts.some((r) => r.status === 'completed' && r.output) && api && (
          <button type="button" className="btn" disabled={busy} onClick={openWriteback}>
            选择结论并编辑回写…
          </button>
        )}
      </div>

      {followUps.length > 0 && (
        <div className="card" style={{ marginTop: 10, padding: 10, borderColor: 'var(--warn)' }}>
          <div className="title-sm" style={{ marginBottom: 6 }}>原生跟进提案（需单独审批）</div>
          {followUps.map((f) => (
            <div key={f.stepId} className="row-gap" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
              <span style={{ fontSize: 13 }}>
                步骤 <code>{f.stepId}</code> 请求工具 <strong>{f.requestedTool}</strong>
              </span>
              <button type="button" className="btn primary" disabled={busy} onClick={() => void submitFollowUpPlan(f)}>
                生成原生跟进计划
              </button>
            </div>
          ))}
        </div>
      )}

      {showWriteback && (
        <div className="card" style={{ marginTop: 10, padding: 12, borderColor: 'var(--accent)' }}>
          <div className="title-sm" style={{ marginBottom: 8 }}>编辑结果并提交回写审批</div>
          <div className="row-gap" style={{ marginBottom: 8 }}>
            {plan.receipts
              .filter((r) => r.status === 'completed' && r.output)
              .map((r) => (
                <label key={r.stepId} className="row-gap" style={{ fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={selectedStepIds.has(r.stepId)}
                    onChange={(e) => {
                      const next = new Set(selectedStepIds);
                      if (e.target.checked) next.add(r.stepId);
                      else next.delete(r.stepId);
                      setSelectedStepIds(next);
                    }}
                  />
                  <span>{plan.steps.find((s) => s.stepId === r.stepId)?.title || r.stepId}</span>
                </label>
              ))}
          </div>
          <div className="grid-2">
            <label className="field">目标设备
              <select className="select" value={wbHostId} onChange={(e) => setWbHostId(e.target.value)}>
                {hosts.filter((h) => h.mode !== 'hub-only').map((h) => (
                  <option key={h.hostId} value={h.hostId}>{h.name}</option>
                ))}
              </select>
            </label>
            <label className="field">目标 Agent
              <select className="select" value={wbHarness} onChange={(e) => setWbHarness(e.target.value as AssistantKind)}>
                {(Object.keys(assistantNames) as AssistantKind[]).map((k) => (
                  <option key={k} value={k}>{assistantNames[k]}</option>
                ))}
              </select>
            </label>
            <label className="field">目标目录
              <input className="input mono" value={wbCwd} onChange={(e) => setWbCwd(e.target.value)} />
            </label>
            <label className="field">绑定原生会话（可选）
              <select className="select" value={wbSessionId} onChange={(e) => setWbSessionId(e.target.value)}>
                <option value="">自动/新建或由审批绑定</option>
                {sessions.filter((s) => s.native && s.hostId === wbHostId).map((s) => (
                  <option key={s.sessionId} value={s.sessionId}>{s.title} ({s.sessionId.slice(0, 8)})</option>
                ))}
              </select>
            </label>
          </div>
          <label className="field">待写回内容（可编辑）
            <textarea className="textarea" rows={5} value={editedContent} onChange={(e) => setEditedContent(e.target.value)} />
          </label>
          <div className="row-gap">
            <button type="button" className="btn" onClick={() => setShowWriteback(false)}>取消</button>
            <button type="button" className="btn primary" disabled={busy || !editedContent.trim() || !wbCwd.trim()}
              onClick={() => void submitWriteback()}>
              提交回写审批
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function AssistantView({
  seed,
  retractedComposer,
  onConsumeRetracted,
  onRetractToNew,
  orcaDraft,
  api,
  hosts,
  hub,
  hubBaseUrl = '',
  jobs,
  approvals,
  plans = [],
  experiments = [],
  connected,
  onSubmit,
  onResolve,
  onPlanUpdated,
  onExperimentUpdated,
  onSelectThread,
  onNew,
  sessions,
  eventsBySession,
  onAbortSession,
  groups = [],
  profiles = [],
  activeProfile,
  onSelectProfile,
  onOpenProfileModal,
  assistantMemory,
  scopedMemory,
  onOpenMemory,
  onMemoryUpdated,
  activeProjectId,
  onSelectProject,
  onOpenWorkspaces,
  onNative,
}: AssistantProps) {
  const latest = jobs.at(-1);
  const currentProfile: AssistantProfile = activeProfile ?? profiles[0] ?? {
    id: DEFAULT_ASSISTANT_PROFILE_ID,
    name: '通用助理',
    role: '跨设备统筹与日常协作总助',
    icon: 'sparkles',
    maxParallelSubagents: 3,
    isDefault: true,
    createdAt: '',
    updatedAt: '',
  };
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const profileMenuRef = useRef<HTMLDivElement>(null);
  const storageKey = preferenceKey(hubBaseUrl, hub?.hostId);
  const [prefs, setPrefs] = useState(() => readPreferences(storageKey));
  // An existing conversation takes precedence over settings from another one.
  const [choice, setChoice] = useState<Preferences>({});
  const [mode, setMode] = useState<AgentMode>(
    seed ? 'native' : latest?.mode ?? currentProfile.defaultMode ?? 'auto',
  );
  const [strictNoTrace, setStrictNoTrace] = useState(false);
  const [cwd, setCwd] = useState(orcaDraft?.cwd ?? seed?.cwd ?? latest?.cwd ?? '');
  const [attachedProjectIds, setAttachedProjectIds] = useState<string[]>(() => {
    if (retractedComposer?.attachedProjectIds) return retractedComposer.attachedProjectIds;
    if (latest?.attachedProjectIds?.length) return latest.attachedProjectIds;
    if (activeProjectId) return [activeProjectId];
    if (latest?.projectGroupId) return [latest.projectGroupId];
    if (currentProfile.defaultProjectIds?.length) {
      return currentProfile.defaultProjectIds.filter((id) => groups.some((g) => g.id === id));
    }
    return [];
  });
  const activeProjectMounted = useRef(false);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [attachCompact, setAttachCompact] = useState(
    () => typeof window !== 'undefined' && window.innerWidth <= 540,
  );
  const attachMenuRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLFormElement>(null);
  const [referencedSessions, setReferencedSessions] = useState<ReferencedSessionRef[]>([]);
  const [continueSession, setContinueSession] = useState<ReferencedSessionRef | null>(null);
  const [discoveredNative, setDiscoveredNative] = useState<ReferencedSessionRef[]>([]);
  const [loadingNative, setLoadingNative] = useState(false);
  const [rememberedJobId, setRememberedJobId] = useState<string | null>(null);
  const [customPathOpen, setCustomPathOpen] = useState(Boolean(orcaDraft?.cwd || seed?.cwd || latest?.cwd));
  const projectGroupId = attachedProjectIds.length === 1 ? attachedProjectIds[0] : '';

  useEffect(() => {
    const el = composerRef.current;
    const evaluate = (width: number) => {
      const compact =
        window.innerWidth <= 540 ||
        width < 460 ||
        (attachedProjectIds.length >= 3 && width < 620);
      setAttachCompact(compact);
    };
    if (!el) {
      evaluate(window.innerWidth);
      return;
    }
    evaluate(el.getBoundingClientRect().width || window.innerWidth);
    if (typeof ResizeObserver === 'undefined') {
      const onResize = () => evaluate(el.getBoundingClientRect().width || window.innerWidth);
      window.addEventListener('resize', onResize);
      return () => window.removeEventListener('resize', onResize);
    }
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? el.getBoundingClientRect().width;
      evaluate(width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [attachedProjectIds.length]);

  const candidateSessions = useMemo(() => {
    const map = new Map<string, ReferencedSessionRef>();
    const add = (ref: ReferencedSessionRef) => {
      const key = `${ref.hostId}:${ref.harness}:${ref.externalSessionId}`;
      if (!map.has(key)) map.set(key, ref);
    };
    const attachedGroups = groups.filter((g) => attachedProjectIds.includes(g.id));
    for (const ref of discoveredNative) add(ref);
    for (const s of sessions) {
      if (!s.externalSessionId || !['codex', 'gemini', 'deepseek', 'antigravity'].includes(s.harness)) continue;
      const inAttached =
        !attachedGroups.length ||
        attachedGroups.some((g) =>
          g.members.some(
            (m) =>
              m.hostId === s.hostId &&
              (m.cwd.replace(/[\\/]+$/, '').toLowerCase() === (s.worktreePath || s.cwd).replace(/[\\/]+$/, '').toLowerCase()),
          ),
        );
      if (!inAttached) continue;
      add({
        hostId: s.hostId,
        harness: s.harness as AssistantKind,
        cwd: s.worktreePath || s.cwd,
        externalSessionId: s.externalSessionId,
        title: s.title,
      });
    }
    return Array.from(map.values()).slice(0, 10);
  }, [groups, attachedProjectIds, discoveredNative, sessions]);

  const refreshAttachedSessions = async () => {
    if (!api || loadingNative) return;
    setLoadingNative(true);
    try {
      const found: ReferencedSessionRef[] = [];
      const targetGroups = groups.filter((g) => attachedProjectIds.includes(g.id));
      for (const g of targetGroups) {
        for (const m of g.members) {
          const h = hosts.find((x) => x.hostId === m.hostId && x.online);
          if (!h) continue;
          const nativeAgents = h.harnesses.filter(
            (hr) => hr.available && hr.acp && ['codex', 'gemini', 'deepseek', 'antigravity'].includes(hr.kind),
          );
          for (const hr of nativeAgents) {
            try {
              const res = await api.native({
                action: 'list',
                hostId: h.hostId,
                harness: hr.kind as AssistantKind,
                cwd: m.cwd,
              });
              for (const entry of (res.entries ?? []).slice(0, 5)) {
                found.push({
                  hostId: h.hostId,
                  harness: hr.kind as AssistantKind,
                  cwd: entry.cwd || m.cwd,
                  externalSessionId: entry.externalSessionId,
                  title: entry.title,
                });
              }
            } catch {
              // Skip unavailable harness discovery gracefully.
            }
          }
        }
      }
      setDiscoveredNative(found);
    } finally {
      setLoadingNative(false);
    }
  };

  const toggleReferencedSession = (ref: ReferencedSessionRef) => {
    setReferencedSessions((prev) => {
      const exists = prev.some(
        (x) => x.hostId === ref.hostId && x.harness === ref.harness && x.externalSessionId === ref.externalSessionId,
      );
      if (exists) {
        return prev.filter(
          (x) => !(x.hostId === ref.hostId && x.harness === ref.harness && x.externalSessionId === ref.externalSessionId),
        );
      }
      return [...prev.slice(-5), ref];
    });
  };

  const toggleContinueSession = (ref: ReferencedSessionRef) => {
    setContinueSession((prev) =>
      prev &&
      prev.hostId === ref.hostId &&
      prev.harness === ref.harness &&
      prev.externalSessionId === ref.externalSessionId
        ? null
        : ref,
    );
  };

  useEffect(() => {
    if (!activeProjectMounted.current) {
      activeProjectMounted.current = true;
      return;
    }
    if (activeProjectId) {
      setAttachedProjectIds((prev) => (prev.includes(activeProjectId) ? prev : [activeProjectId]));
      setCwd('');
      setCustomPathOpen(false);
    } else if (activeProjectId === null) {
      setAttachedProjectIds([]);
    }
  }, [activeProjectId]);

  useEffect(() => {
    if (retractedComposer) {
      onConsumeRetracted?.();
      input.current?.focus();
    }
  }, [retractedComposer, onConsumeRetracted]);

  const toggleAttachedProject = (gid: string) => {
    setAttachedProjectIds((prev) => {
      const next = prev.includes(gid) ? prev.filter((id) => id !== gid) : [...prev, gid];
      if (next.length === 1) onSelectProject?.(next[0]);
      else if (next.length === 0) onSelectProject?.(null);
      return next;
    });
  };
  const [editingJobId, setEditingJobId] = useState<string | null>(null);
  const [editedGoal, setEditedGoal] = useState('');
  const [turnBusyId, setTurnBusyId] = useState<string | null>(null);
  const parentThreadId = jobs.find((j) => j.parentThreadId)?.parentThreadId;

  const draftStorageKey = useMemo(
    () => `assistant:${latest?.threadId ?? 'new'}`,
    [latest?.threadId],
  );
  const [draft, setDraft] = useState(
    () => retractedComposer?.draft ?? orcaDraft?.prompt ?? seed?.goal ?? loadDraft(draftStorageKey),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [inspecting, setInspecting] = useState('');
  const [showInspector, setShowInspector] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const modeMenuRef = useRef<HTMLDivElement>(null);
  const [activePanel, setActivePanel] = useState<'chat' | 'plans' | 'experiments'>('chat');

  // Multi-subtask Plan composer state
  const onlineHost = hosts.find((h) => h.online && h.mode !== 'hub-only') ?? hosts[0];
  const [planGoal, setPlanGoal] = useState('');
  const [subtasks, setSubtasks] = useState<Array<{ title: string; hostId: string; harness: AssistantKind; cwd: string; inputSlice: string }>>([
    { title: '分析材料 A', hostId: onlineHost?.hostId ?? '', harness: 'codex', cwd: onlineHost?.nativeCwd ?? '', inputSlice: '' },
    { title: '分析材料 B', hostId: onlineHost?.hostId ?? '', harness: 'codex', cwd: onlineHost?.nativeCwd ?? '', inputSlice: '' },
  ]);

  // Dual-LR Experiment composer state
  const trainingHost =
    hosts.find((h) => h.online && h.mode === 'spoke' && (h.jobs?.includes('dual-lr-mlp') || h.jobs?.includes('train-smoke'))) ??
    hosts.find((h) => h.online && h.jobs?.includes('train-smoke')) ??
    onlineHost;
  const [expHostId, setExpHostId] = useState(trainingHost?.hostId ?? '');
  const [expCwd, setExpCwd] = useState(trainingHost?.nativeCwd ?? '');
  const [expDataset, setExpDataset] = useState<'synth-xor-v1' | 'synth-quad-v1'>('synth-xor-v1');
  const [expLr1, setExpLr1] = useState('0.01');
  const [expLr2, setExpLr2] = useState('0.05');
  const [expEpochs, setExpEpochs] = useState('20');
  const [expSeed, setExpSeed] = useState('42');
  const [expDevice, setExpDevice] = useState<'cpu' | 'gpu'>('cpu');

  useEffect(() => {
    if (orcaDraft?.prompt) {
      setDraft(orcaDraft.prompt);
      setCwd(orcaDraft.cwd);
      setMode('native');
    } else if (seed?.goal) {
      setDraft(seed.goal);
      setCwd(seed.cwd);
      setMode('native');
    }
  }, [orcaDraft, seed]);

  const updateDraft = (value: string) => {
    setDraft(value);
    saveDraft(draftStorageKey, value);
  };

  const retry = useRef<SubmitJobInput | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const available = (Object.keys(assistantNames) as AssistantKind[]).filter((id) =>
    hub?.harnesses.some((h) => h.kind === id && h.available),
  );
  const profileDefaultHarness =
    currentProfile.defaultHarness && available.includes(currentProfile.defaultHarness)
      ? currentProfile.defaultHarness
      : undefined;
  const selected = choice.assistant ?? latest?.assistant ?? profileDefaultHarness ?? prefs.assistant ?? available[0];
  const harness = hub?.harnesses.find(h => h.kind === selected && h.available);
  const models = harness?.assistantModels ?? [];
  const lastTurn = jobs.slice().reverse().find(j => j.assistant === selected);
  const settings = choice[selected] ?? (lastTurn?.model ? lastTurn : prefs[selected]);
  const preferred = models.find(m => m.isDefault && m.available !== false)
    ?? models.find(m => m.available !== false) ?? models[0];
  let rawModel = settings?.model ?? preferred?.id ?? '';
  let rawThinking = settings?.thinking;
  if (selected === 'antigravity' && rawModel && !models.some(m => m.id === rawModel)) {
    const suffixMatch = rawModel.match(/^(.+)-(none|low|medium|high|xhigh|max)$/i);
    if (suffixMatch) {
      const grouped = models.find(m => m.id === suffixMatch[1]);
      const effort = suffixMatch[2].toLowerCase();
      if (grouped && grouped.thinking.includes(effort)) {
        rawModel = grouped.id;
        rawThinking = rawThinking || effort;
      }
    }
  }
  const model = rawModel;
  const current = models.find(m => m.id === model);
  const thinking = rawThinking ?? current?.defaultThinking ?? '';
  const offline = current?.available === false;
  const invalidModel = Boolean(model && !current);
  const invalidThinking = Boolean(thinking && !current?.thinking.includes(thinking));
  const supportsThinking = Boolean(current?.thinking.length);
  const modelName = current?.label || model || '客户端默认';
  const thinkingName = thinking ? thinkingLabel(thinking) : supportsThinking || !model ? '默认' : '固定强度';
  const orderedThinking = current ? sortThinkingLevels(current.thinking) : [];
  const thinkingStops = [
    ...(!current?.defaultThinking ? [{ value: '', label: '默认', title: '客户端默认' }] : []),
    ...orderedThinking.map((level) => ({
      value: level,
      label: thinkingLabel(level),
      title: thinkingOption(level),
    })),
  ];
  const matchedStopIndex = thinkingStops.findIndex(
    (s) => s.value === (thinking || current?.defaultThinking || ''),
  );
  const activeStopIndex =
    matchedStopIndex >= 0 ? matchedStopIndex : Math.max(0, thinkingStops.length - 1);
  const sliderPct =
    thinkingStops.length > 1 ? (activeStopIndex / (thinkingStops.length - 1)) * 100 : 100;
  const warning = !connected || !selected ? ''
    : !harness ? '此助理当前不可用，请重新选择助理。'
    : offline ? '当前模型已离线，请等待重新连接或选择其他模型。'
    : invalidModel ? '上次使用的模型已不可用，请重新选择模型。'
    : invalidThinking ? '此模型不再支持上次的 Thinking 档位，请重新选择。'
    : '';

  const choose = (id: AssistantKind, update?: Selection) => {
    setError('');
    const changes = update ? { assistant: id, [id]: update } : { assistant: id };
    setChoice({ ...choice, ...changes });
    const next = { ...prefs, ...changes };
    setPrefs(next);
    if (storageKey) {
      try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Memory only. */ }
    }
  };

  useEffect(() => {
    if (submitting) {
      setModelMenuOpen(false);
      setModeMenuOpen(false);
      setAttachMenuOpen(false);
      setProfileMenuOpen(false);
    }
  }, [submitting]);

  useEffect(() => {
    if (!modelMenuOpen && !modeMenuOpen && !attachMenuOpen && !profileMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (modelMenuOpen && modelMenuRef.current && !modelMenuRef.current.contains(target)) {
        setModelMenuOpen(false);
      }
      if (modeMenuOpen && modeMenuRef.current && !modeMenuRef.current.contains(target)) {
        setModeMenuOpen(false);
      }
      if (attachMenuOpen && attachMenuRef.current && !attachMenuRef.current.contains(target)) {
        setAttachMenuOpen(false);
      }
      if (profileMenuOpen && profileMenuRef.current && !profileMenuRef.current.contains(target)) {
        setProfileMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setModelMenuOpen(false);
        setModeMenuOpen(false);
        setAttachMenuOpen(false);
        setProfileMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [modelMenuOpen, modeMenuOpen, attachMenuOpen, profileMenuOpen]);

  // A discovery refresh must not silently change what the composer will send.
  useEffect(() => {
    if (!selected || choice[selected] || !model) return;
    setChoice(prev => ({ ...prev, assistant: selected, [selected]: { model, thinking } }));
  }, [selected, choice, model, thinking]);

  const busy = submitting || Boolean(latest && active(latest));
  const blocked = !connected || !harness || Boolean(warning) || busy || !draft.trim();
  const inspected = jobs.find((j) => j.id === inspecting) || latest;

  useEffect(() => {
    const scroll = log.current;
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
  }, [latest?.id, latest?.status]);

  const submit = async () => {
    if (blocked) return;
    const goal = draft.trim();
    const previous = retry.current;
    const project = mode === 'native' && customPathOpen ? cwd.trim() || undefined : undefined;
    const activeAttachedIds = attachedProjectIds.length ? attachedProjectIds : undefined;
    const activeGroupId =
      !project && activeAttachedIds?.length === 1 ? activeAttachedIds[0] : undefined;
    const effectiveStrictNoTrace = mode !== 'native' && strictNoTrace ? true : undefined;
    const request = previous && previous.goal === goal && previous.assistant === selected &&
      previous.profileId === currentProfile.id &&
      previous.model === (model || undefined) && previous.thinking === (thinking || undefined) &&
      previous.mode === mode && previous.strictNoTrace === effectiveStrictNoTrace &&
      previous.cwd === project && previous.projectGroupId === activeGroupId &&
      JSON.stringify(previous.attachedProjectIds ?? []) === JSON.stringify(activeAttachedIds ?? [])
      ? previous
      : {
          goal,
          assistant: selected,
          profileId: currentProfile.id,
          mode,
          ...(effectiveStrictNoTrace ? { strictNoTrace: true } : {}),
          cwd: project,
          ...(activeGroupId ? { projectGroupId: activeGroupId } : {}),
          ...(activeAttachedIds ? { attachedProjectIds: activeAttachedIds } : {}),
          ...(referencedSessions.length ? { referencedSessions } : {}),
          ...(continueSession ? { continueSession } : {}),
          model: model || undefined,
          thinking: thinking || undefined,
          requestId: newRequestId(),
          threadId: latest?.threadId,
        };
    retry.current = request;
    setSubmitting(true);
    setError('');
    try {
      await onSubmit(request);
      retry.current = null;
      setDraft('');
      clearDraft(draftStorageKey);
      setInspecting('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitMultiPlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!api || !selected || !planGoal.trim() || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      const inputPlan: SubmitPlanInput = {
        requestId: newRequestId(),
        goal: planGoal.trim(),
        assistant: selected,
        model: model || undefined,
        thinking: thinking || undefined,
        mode: 'background',
        strictNoTrace,
        maxParallelSubtasks: 2,
        subtasks: subtasks.map((st, idx) => ({
          stepId: `subtask_${idx + 1}`,
          title: st.title.trim() || `子任务 ${idx + 1}`,
          kind: 'background_readonly',
          hostId: st.hostId || onlineHost?.hostId || '',
          harness: st.harness,
          cwd: st.cwd.trim() || undefined,
          readOnly: true,
          inputSlice: st.inputSlice.trim() || undefined,
        })),
      };
      const created = await api.submitPlan(inputPlan);
      onPlanUpdated?.(created);
      setPlanGoal('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitExperiment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!api || submitting) return;
    const lr1 = Number(expLr1);
    const lr2 = Number(expLr2);
    if (!Number.isFinite(lr1) || !Number.isFinite(lr2) || lr1 <= 0 || lr2 <= 0) {
      setError('请输入有效的正学习率。');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      const payload: SubmitExperimentInput = {
        requestId: newRequestId(),
        hostId: expHostId,
        cwd: expCwd.trim(),
        datasetId: expDataset,
        seed: Number(expSeed) || 42,
        epochs: Number(expEpochs) || 20,
        learningRates: [lr1, lr2],
        preferDevice: expDevice,
      };
      const created = await api.submitExperiment(payload);
      onExperimentUpdated?.(created);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const suggest = (goal: string) => {
    updateDraft(goal);
    input.current?.focus();
  };

  const expHost = hosts.find((h) => h.hostId === expHostId);

  return (
    <div
      className={'assistant-layout' + (showInspector ? ' show-inspector' : '')}
      onKeyDown={(e) => { if (e.key === 'Escape') setShowInspector(false); }}
    >
      <section className="chat">
        <header className="pane-title">
          <div className="profile-switcher-wrap" ref={profileMenuRef}>
            <button
              type="button"
              className="profile-switcher-btn"
              aria-expanded={profileMenuOpen}
              aria-label={`切换助理：当前为${currentProfile.name}`}
              title={currentProfile.role || currentProfile.name}
              onClick={() => setProfileMenuOpen((v) => !v)}
            >
              <ProfileIcon icon={currentProfile.icon} size={15} />
              <span className="profile-switcher-name">{currentProfile.name}</span>
              <ChevronDown size={13} aria-hidden="true" />
            </button>
            {profileMenuOpen && (
              <div className="profile-popover" role="menu" aria-label="选择助理领队">
                <div className="profile-popover-list">
                  {(profiles.length ? profiles : [currentProfile]).map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      role="menuitem"
                      className={'profile-popover-item' + (p.id === currentProfile.id ? ' active' : '')}
                      onClick={() => {
                        setProfileMenuOpen(false);
                        onSelectProfile?.(p.id);
                      }}
                    >
                      <ProfileIcon icon={p.icon} size={15} />
                      <span className="profile-popover-meta">
                        <strong>{p.name}</strong>
                        <small>{p.role || `并发上限 ${p.maxParallelSubagents ?? 3}`}</small>
                      </span>
                      {p.id === currentProfile.id && <Check size={14} />}
                    </button>
                  ))}
                </div>
                {onOpenProfileModal && (
                  <div className="profile-popover-foot">
                    <button
                      type="button"
                      className="btn ws-small-btn"
                      style={{ flex: 1 }}
                      onClick={() => {
                        setProfileMenuOpen(false);
                        onOpenProfileModal({ create: true });
                      }}
                    >
                      <Plus size={13} />新建助理
                    </button>
                    <button
                      type="button"
                      className="btn ws-small-btn"
                      onClick={() => {
                        setProfileMenuOpen(false);
                        onOpenProfileModal({ editId: currentProfile.id });
                      }}
                    >
                      <Pencil size={13} />编辑
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
          <div className="session-tabs assistant-pane-tabs">
            <button type="button" aria-pressed={activePanel === 'chat'} onClick={() => setActivePanel('chat')}>
              对话
            </button>
            <button type="button" aria-pressed={activePanel === 'plans'} onClick={() => setActivePanel('plans')}>
              <Layers size={14} className="tab-icon" aria-hidden="true" />
              <span className="tab-full">并行计划</span>
              <span className="tab-short">计划</span>
              {plans.length > 0 ? ` (${plans.length})` : ''}
            </button>
            <button type="button" aria-pressed={activePanel === 'experiments'} onClick={() => setActivePanel('experiments')}>
              <BarChart2 size={14} className="tab-icon" aria-hidden="true" />
              <span className="tab-full">双学习率实验</span>
              <span className="tab-short">实验</span>
              {experiments.length > 0 ? ` (${experiments.length})` : ''}
            </button>
          </div>
          {onOpenMemory && (
            <button
              type="button"
              className="btn memory-btn"
              title="管理跨会话全局记忆（偏好、设备分工与约定）"
              aria-label="助理全局记忆"
              onClick={onOpenMemory}
            >
              <BookMarked size={15} aria-hidden="true" />
              <span className="memory-btn-label">记忆</span>
              {((assistantMemory && (assistantMemory.items.length > 0 || assistantMemory.notes.trim())) ||
                (scopedMemory && (scopedMemory.items.length > 0 || scopedMemory.notes.trim()))) && (
                <span className="ws-rail-count">
                  {(assistantMemory ? assistantMemory.items.length + (assistantMemory.notes.trim() ? 1 : 0) : 0) +
                    (scopedMemory && !currentProfile.isDefault
                      ? scopedMemory.items.length + (scopedMemory.notes.trim() ? 1 : 0)
                      : 0)}
                </span>
              )}
            </button>
          )}
          <button className="btn new-thread" aria-label="新对话" title="新对话" onClick={() => {
            onNew();
            setActivePanel('chat');
            setDraft('');
            setMode(currentProfile.defaultMode ?? 'auto');
            setCwd('');
            setAttachedProjectIds(
              activeProjectId
                ? [activeProjectId]
                : (currentProfile.defaultProjectIds ?? []).filter((id) => groups.some((g) => g.id === id)),
            );
            setReferencedSessions([]);
            setContinueSession(null);
            setCustomPathOpen(false);
            setError('');
            setEditingJobId(null);
            retry.current = null;
            input.current?.focus();
          }}>
            <span className="new-thread-label">新对话</span><Plus size={17} />
          </button>
          <button className="icon-button compact-only" aria-label="打开任务详情" onClick={() => setShowInspector(true)}>
            <PanelRight size={18} />
          </button>
        </header>

        {activePanel === 'plans' ? (
          <div className="page-scroll">
            <div style={{ maxWidth: 860, marginInline: 'auto' }}>
              {orcaDraft && (
                <div className="badge accent" style={{ marginBottom: 10 }}>
                  来自 Orca 草稿：{orcaDraft.title}（已预填，未自动发送）
                </div>
              )}
              {api && (
                <form className="card" style={{ marginBottom: 14 }} onSubmit={(e) => void handleSubmitMultiPlan(e)}>
                  <div className="card-header">
                    <span className="title-sm">新建多子任务只读计划（单次审批后并行执行）</span>
                    <button
                      type="button"
                      className={'btn ' + (strictNoTrace ? 'ok' : '')}
                      aria-pressed={strictNoTrace}
                      onClick={() => setStrictNoTrace((v) => !v)}
                    >
                      <EyeOff size={14} />严格无痕: {strictNoTrace ? '开启' : '关闭'}
                    </button>
                  </div>
                  <label className="field">总目标
                    <input className="input" required placeholder="例如：并行分析两组材料并汇总结论"
                      value={planGoal} onChange={(e) => setPlanGoal(e.target.value)} />
                  </label>
                  {subtasks.map((st, idx) => (
                    <div key={idx} className="card" style={{ padding: 10, marginBottom: 8, background: 'var(--bg-elev)' }}>
                      <div className="grid-2">
                        <input className="input" placeholder={`子任务 ${idx + 1} 标题`} value={st.title}
                          onChange={(e) => setSubtasks(prev => prev.map((x, i) => i === idx ? { ...x, title: e.target.value } : x))} />
                        <select className="select" value={st.hostId}
                          onChange={(e) => setSubtasks(prev => prev.map((x, i) => i === idx ? { ...x, hostId: e.target.value } : x))}>
                          {hosts.filter((h) => h.mode !== 'hub-only').map((h) => (
                            <option key={h.hostId} value={h.hostId}>{h.name}</option>
                          ))}
                        </select>
                        <select className="select" value={st.harness}
                          onChange={(e) => setSubtasks(prev => prev.map((x, i) => i === idx ? { ...x, harness: e.target.value as AssistantKind } : x))}>
                          {(Object.keys(assistantNames) as AssistantKind[]).map((k) => (
                            <option key={k} value={k}>{assistantNames[k]}</option>
                          ))}
                        </select>
                        <input className="input mono" placeholder="目录（可选）" value={st.cwd}
                          onChange={(e) => setSubtasks(prev => prev.map((x, i) => i === idx ? { ...x, cwd: e.target.value } : x))} />
                      </div>
                      {groups.length > 0 && (
                        <div className="ws-quick-fill">
                          <Folder size={13} aria-hidden="true" />
                          <select
                            className="select"
                            aria-label={`子任务 ${idx + 1} 从已登记目录填入`}
                            value=""
                            onChange={(e) => {
                              const picked = e.target.value;
                              if (!picked) return;
                              const sep = picked.indexOf('::');
                              const pickedHost = picked.slice(0, sep);
                              const pickedCwd = picked.slice(sep + 2);
                              setSubtasks((prev) =>
                                prev.map((x, i) =>
                                  i === idx ? { ...x, hostId: pickedHost, cwd: pickedCwd } : x,
                                ),
                              );
                            }}
                          >
                            <option value="">从已登记工作目录一键填入…</option>
                            {groups.flatMap((g) =>
                              g.members.map((m) => {
                                const hName = hosts.find((h) => h.hostId === m.hostId)?.name ?? m.hostId;
                                return (
                                  <option key={`${g.id}:${m.hostId}:${m.cwd}`} value={`${m.hostId}::${m.cwd}`}>
                                    {g.name} · {hName} · {m.cwd}
                                  </option>
                                );
                              }),
                            )}
                          </select>
                        </div>
                      )}
                      <textarea className="textarea" rows={2} style={{ marginTop: 6 }} placeholder="只读输入材料切片 (inputSlice)"
                        value={st.inputSlice}
                        onChange={(e) => setSubtasks(prev => prev.map((x, i) => i === idx ? { ...x, inputSlice: e.target.value } : x))} />
                    </div>
                  ))}
                  {error && <p className="error-banner">{error}</p>}
                  <div className="row-gap" style={{ justifyContent: 'space-between' }}>
                    <button type="button" className="btn" onClick={() => setSubtasks(prev => [...prev, {
                      title: `分析材料 ${prev.length + 1}`,
                      hostId: onlineHost?.hostId ?? '',
                      harness: 'codex',
                      cwd: onlineHost?.nativeCwd ?? '',
                      inputSlice: '',
                    }])}>
                      <Plus size={14} />增加子任务
                    </button>
                    <button type="submit" className="btn primary" disabled={submitting || !connected || !planGoal.trim()}>
                      提交计划预览与审批
                    </button>
                  </div>
                </form>
              )}

              {plans.length === 0 ? (
                <div className="card" style={{ textAlign: 'center', padding: 24 }}>
                  <p className="muted" style={{ margin: 0 }}>暂无多子任务执行计划。</p>
                </div>
              ) : (
                plans.map((p) => (
                  <PlanCard
                    key={p.planId}
                    plan={p}
                    hosts={hosts}
                    approvals={approvals}
                    sessions={sessions}
                    api={api}
                    connected={connected}
                    onResolve={onResolve}
                    onPlanUpdated={onPlanUpdated}
                  />
                ))
              )}
            </div>
          </div>
        ) : activePanel === 'experiments' ? (
          <div className="page-scroll">
            <div style={{ maxWidth: 860, marginInline: 'auto' }}>
              {api && (
                <form className="card" style={{ marginBottom: 14 }} onSubmit={(e) => void handleSubmitExperiment(e)}>
                  <div className="card-header">
                    <span className="title-sm">双学习率对比训练实验 (dual-lr-mlp)</span>
                    <span className="badge">
                      GPU 状态：{expHost?.hardware?.gpus?.length ? expHost.hardware.gpus.join('、') : 'CPU 仅可用'}
                    </span>
                  </div>
                  <div className="grid-2">
                    <label className="field">执行主机
                      <select className="select" value={expHostId} onChange={(e) => {
                        setExpHostId(e.target.value);
                        const h = hosts.find((x) => x.hostId === e.target.value);
                        if (h?.nativeCwd) setExpCwd(h.nativeCwd);
                      }}>
                        {hosts.filter((h) => h.mode !== 'hub-only').map((h) => (
                          <option key={h.hostId} value={h.hostId}>{h.name} ({h.online ? '在线' : '离线'})</option>
                        ))}
                      </select>
                    </label>
                    <label className="field">项目目录（用于核对代码提交）
                      <input className="input mono" required value={expCwd} onChange={(e) => setExpCwd(e.target.value)} />
                    </label>
                    {groups.length > 0 && (
                      <div className="ws-quick-fill" style={{ gridColumn: '1 / -1' }}>
                        <Folder size={13} aria-hidden="true" />
                        <select
                          className="select"
                          aria-label="实验从已登记目录填入"
                          value=""
                          onChange={(e) => {
                            const picked = e.target.value;
                            if (!picked) return;
                            const sep = picked.indexOf('::');
                            setExpHostId(picked.slice(0, sep));
                            setExpCwd(picked.slice(sep + 2));
                          }}
                        >
                          <option value="">从已登记多端工作目录一键填入…</option>
                          {groups.flatMap((g) =>
                            g.members.map((m) => {
                              const hName = hosts.find((h) => h.hostId === m.hostId)?.name ?? m.hostId;
                              return (
                                <option key={`${g.id}:${m.hostId}:${m.cwd}`} value={`${m.hostId}::${m.cwd}`}>
                                  {g.name} · {hName} · {m.cwd}
                                </option>
                              );
                            }),
                          )}
                        </select>
                      </div>
                    )}
                    <label className="field">合成数据集
                      <select className="select" value={expDataset} onChange={(e) => setExpDataset(e.target.value as 'synth-xor-v1' | 'synth-quad-v1')}>
                        <option value="synth-xor-v1">synth-xor-v1</option>
                        <option value="synth-quad-v1">synth-quad-v1</option>
                      </select>
                    </label>
                    <label className="field">优先设备
                      <select className="select" value={expDevice} onChange={(e) => setExpDevice(e.target.value as 'cpu' | 'gpu')}>
                        <option value="cpu">CPU（隔离可复现）</option>
                        <option value="gpu">GPU（若设备就绪）</option>
                      </select>
                    </label>
                    <label className="field">学习率 A (LR #1)
                      <input className="input mono" type="number" step="any" value={expLr1} onChange={(e) => setExpLr1(e.target.value)} />
                    </label>
                    <label className="field">学习率 B (LR #2)
                      <input className="input mono" type="number" step="any" value={expLr2} onChange={(e) => setExpLr2(e.target.value)} />
                    </label>
                    <label className="field">Epochs
                      <input className="input mono" type="number" min={1} max={500} value={expEpochs} onChange={(e) => setExpEpochs(e.target.value)} />
                    </label>
                    <label className="field">随机种子 (Seed)
                      <input className="input mono" type="number" value={expSeed} onChange={(e) => setExpSeed(e.target.value)} />
                    </label>
                  </div>
                  {error && <p className="error-banner">{error}</p>}
                  <button type="submit" className="btn primary" disabled={submitting || !connected || !expCwd.trim()}>
                    <FlaskConical size={15} />提交双学习率实验审批
                  </button>
                </form>
              )}

              {experiments.length === 0 ? (
                <div className="card" style={{ textAlign: 'center', padding: 24 }}>
                  <p className="muted" style={{ margin: 0 }}>暂无双学习率对比实验记录。</p>
                </div>
              ) : (
                experiments.map((exp) => (
                  <ExperimentCard
                    key={exp.experimentId}
                    exp={exp}
                    hosts={hosts}
                    approvals={approvals}
                    api={api}
                    connected={connected}
                    onResolve={onResolve}
                    onUpdated={onExperimentUpdated}
                  />
                ))
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="chat-scroll" ref={log}>
              {orcaDraft && (
                <div className="chat-content" style={{ paddingBottom: 0 }}>
                  <div className="badge accent">
                    来自 Orca 草稿：{orcaDraft.title}（已预填到下方输入框，需点击发送才会提交）
                  </div>
                </div>
              )}
              {!latest ? (
                <div className="new-chat">
                  <ProfileIcon icon={currentProfile.icon} size={42} className="assistant-avatar" />
                  <h2>{currentProfile.isDefault ? '想让助理做什么？' : currentProfile.name}</h2>
                  {currentProfile.role && <p className="muted" style={{ marginTop: -4 }}>{currentProfile.role}</p>}
                  {!connected ? <p>正在连接 Hub…</p>
                    : !selected ? <p>主控机暂无可用助理，请检查设备上的 Agent 配置。</p>
                    : <div className="suggestions">
                        <button onClick={() => suggest('查看当前在线的设备和可用的 Agent')}>查看在线设备与 Agent</button>
                        {hosts.filter((h) => h.online && h.mode !== 'hub-only').length >= 2 && (
                          <button onClick={() => suggest('请作为蜂群领队，并行派发子任务分别检查各在线设备的可用状态，然后汇总给我')}>
                            并行检查多台在线设备
                          </button>
                        )}
                        {trainingHost && (
                          <button onClick={() => suggest('让 ' + trainingHost.name + ' 跑一轮简单的神经网络训练')}>
                            让 {trainingHost.name} 跑一轮训练
                          </button>
                        )}
                      </div>
                  }
                </div>
              ) : (
                <div className="chat-content">
                  {parentThreadId && onSelectThread && (
                    <div className="branch-chip-row">
                      <button
                        type="button"
                        className="branch-chip"
                        onClick={() => onSelectThread(parentThreadId)}
                        title="返回原对话"
                      >
                        <GitBranch size={13} />
                        <span>分支自原对话</span>
                      </button>
                    </div>
                  )}
                  {jobs.map((job, idx) => {
                    const isEditing = editingJobId === job.id;
                    const isTurnBusy = turnBusyId === job.id;
                    const canMutateTurn = Boolean(api && !active(job) && !busy && !submitting && !isTurnBusy);
                    const isLast = idx === jobs.length - 1;
                    return (
                    <article className="turn" key={job.id}>
                      {isEditing ? (
                        <div className="turn-edit-box">
                          <textarea
                            className="textarea"
                            rows={3}
                            maxLength={16000}
                            value={editedGoal}
                            onChange={(e) => setEditedGoal(e.target.value)}
                            disabled={isTurnBusy}
                          />
                          <div className="row-gap" style={{ justifyContent: 'flex-end', marginTop: 6 }}>
                            <button
                              type="button"
                              className="btn"
                              style={{ minHeight: 30, padding: '3px 9px', fontSize: 12 }}
                              disabled={isTurnBusy}
                              onClick={() => setEditingJobId(null)}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              className="btn"
                              style={{ minHeight: 30, padding: '3px 9px', fontSize: 12 }}
                              disabled={isTurnBusy || !editedGoal.trim()}
                              onClick={async () => {
                                if (!api || !editedGoal.trim()) return;
                                setTurnBusyId(job.id);
                                setError('');
                                try {
                                  const res = await api.rewindAssistantThread({
                                    threadId: job.threadId,
                                    beforeJobId: job.id,
                                  });
                                  setEditingJobId(null);
                                  await onSubmit({
                                    requestId: newRequestId(),
                                    profileId: currentProfile.id,
                                    ...(res.jobs.length > 0 ? { threadId: job.threadId } : {}),
                                    goal: editedGoal.trim(),
                                    assistant: selected,
                                    model: model || undefined,
                                    thinking: thinking || undefined,
                                    mode,
                                    cwd: mode === 'native' ? cwd.trim() || undefined : undefined,
                                  });
                                } catch (err) {
                                  setError(err instanceof Error ? err.message : String(err));
                                } finally {
                                  setTurnBusyId(null);
                                }
                              }}
                            >
                              <RotateCcw size={13} />
                              <span>回退并重发</span>
                            </button>
                            <button
                              type="button"
                              className="btn primary"
                              style={{ minHeight: 30, padding: '3px 9px', fontSize: 12 }}
                              disabled={isTurnBusy || !editedGoal.trim()}
                              onClick={async () => {
                                if (!api || !editedGoal.trim()) return;
                                setTurnBusyId(job.id);
                                setError('');
                                try {
                                  const res = await api.forkAssistantThread({
                                    sourceThreadId: job.threadId,
                                    profileId: currentProfile.id,
                                    beforeJobId: job.id,
                                    goal: editedGoal.trim(),
                                    assistant: selected,
                                    model: model || undefined,
                                    thinking: thinking || undefined,
                                    mode,
                                    cwd: mode === 'native' ? cwd.trim() || undefined : undefined,
                                  });
                                  setEditingJobId(null);
                                  onSelectThread?.(res.threadId);
                                } catch (err) {
                                  setError(err instanceof Error ? err.message : String(err));
                                } finally {
                                  setTurnBusyId(null);
                                }
                              }}
                            >
                              <GitBranch size={13} />
                              <span>编辑并分支</span>
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="question">
                          <div className="job-text">{job.goal}</div>
                          <time dateTime={job.createdAt}>{shortTime.format(new Date(job.createdAt))}</time>
                        </div>
                      )}
                      {api && !isEditing && !active(job) && (
                        <div className="turn-actions">
                          <button
                            type="button"
                            className="turn-action-btn"
                            disabled={!canMutateTurn}
                            title={currentProfile.isDefault ? '将本轮要点存入全局记忆' : `将本轮要点存入「${currentProfile.name}」专属记忆`}
                            onClick={async () => {
                              if (!api) return;
                              const snippet = (job.summary || job.goal).replace(/\s+/g, ' ').trim().slice(0, 220);
                              if (!snippet) return;
                              const memScope = currentProfile.isDefault ? 'global' : currentProfile.id;
                              setTurnBusyId(job.id);
                              setError('');
                              try {
                                const res = await api.editAssistantMemory({
                                  action: 'add_item',
                                  category: 'fact',
                                  content: snippet,
                                  scope: memScope,
                                });
                                onMemoryUpdated?.(res.memory, memScope);
                                setRememberedJobId(job.id);
                                setTimeout(() => setRememberedJobId((cur) => (cur === job.id ? null : cur)), 2000);
                              } catch (err) {
                                setError(err instanceof Error ? err.message : String(err));
                              } finally {
                                setTurnBusyId(null);
                              }
                            }}
                          >
                            {rememberedJobId === job.id ? <Check size={12} /> : <BookMarked size={12} />}
                            <span>{rememberedJobId === job.id ? '已记住' : '记住'}</span>
                          </button>
                          <button
                            type="button"
                            className="turn-action-btn"
                            disabled={!canMutateTurn}
                            title="编辑此轮提问（可选择分支或回退重发）"
                            onClick={() => {
                              setEditingJobId(job.id);
                              setEditedGoal(job.goal);
                            }}
                          >
                            <Pencil size={12} />
                            <span>编辑</span>
                          </button>
                          <button
                            type="button"
                            className="turn-action-btn"
                            disabled={!canMutateTurn}
                            title="保留至本轮并创建新对话分支"
                            onClick={async () => {
                              if (!api) return;
                              setTurnBusyId(job.id);
                              setError('');
                              try {
                                const res = await api.forkAssistantThread({
                                  sourceThreadId: job.threadId,
                                  upToJobId: job.id,
                                });
                                onSelectThread?.(res.threadId);
                              } catch (err) {
                                setError(err instanceof Error ? err.message : String(err));
                              } finally {
                                setTurnBusyId(null);
                              }
                            }}
                          >
                            <GitBranch size={12} />
                            <span>从此处分支</span>
                          </button>
                          {isLast && (job.status === 'failed' || job.status === 'interrupted') && (
                            <button
                              type="button"
                              className="turn-action-btn"
                              disabled={!canMutateTurn || !connected || submitting || !harness || Boolean(warning)}
                              title="使用当前模型与配置一键重试本轮提问"
                              onClick={async () => {
                                if (!api || !selected) return;
                                setTurnBusyId(job.id);
                                setSubmitting(true);
                                setError('');
                                try {
                                  const res = await api.rewindAssistantThread({
                                    threadId: job.threadId,
                                    beforeJobId: job.id,
                                  });
                                  const retryAttached = attachedProjectIds.length
                                    ? attachedProjectIds
                                    : (job.attachedProjectIds ?? (job.projectGroupId ? [job.projectGroupId] : []));
                                  const retryProject = mode === 'native' && customPathOpen ? cwd.trim() || undefined : undefined;
                                  const effectiveStrictNoTrace = mode !== 'native' && strictNoTrace ? true : undefined;
                                  await onSubmit({
                                    goal: job.goal,
                                    assistant: selected,
                                    profileId: currentProfile.id,
                                    mode,
                                    ...(effectiveStrictNoTrace ? { strictNoTrace: true } : {}),
                                    cwd: retryProject,
                                    ...(!retryProject && retryAttached.length === 1 ? { projectGroupId: retryAttached[0] } : {}),
                                    ...(retryAttached.length ? { attachedProjectIds: retryAttached } : {}),
                                    model: model || undefined,
                                    thinking: thinking || undefined,
                                    requestId: newRequestId(),
                                    threadId: res.jobs.length ? job.threadId : undefined,
                                  });
                                } catch (err) {
                                  setError(err instanceof Error ? err.message : String(err));
                                } finally {
                                  setTurnBusyId(null);
                                  setSubmitting(false);
                                }
                              }}
                            >
                              <RefreshCw size={12} />
                              <span>重试</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="turn-action-btn"
                            disabled={!canMutateTurn}
                            title={isLast ? '撤回最后一轮并放回输入框重新编辑' : '回退到此轮结束并移除后续轮次'}
                            onClick={async () => {
                              if (!api) return;
                              setTurnBusyId(job.id);
                              setError('');
                              try {
                                const keepAttached = attachedProjectIds.length
                                  ? attachedProjectIds
                                  : (job.attachedProjectIds ?? (job.projectGroupId ? [job.projectGroupId] : []));
                                const res = await api.rewindAssistantThread(
                                  isLast
                                    ? { threadId: job.threadId, beforeJobId: job.id }
                                    : { threadId: job.threadId, upToJobId: job.id },
                                );
                                if (isLast) {
                                  if (!res.jobs.length) {
                                    clearDraft(draftStorageKey);
                                    saveDraft('assistant:new', job.goal);
                                    if (onRetractToNew) {
                                      onRetractToNew({ draft: job.goal, attachedProjectIds: keepAttached });
                                    } else {
                                      updateDraft(job.goal);
                                      onSelectThread?.(null);
                                    }
                                  } else {
                                    updateDraft(job.goal);
                                    if (keepAttached.length) setAttachedProjectIds(keepAttached);
                                    input.current?.focus();
                                  }
                                }
                              } catch (err) {
                                setError(err instanceof Error ? err.message : String(err));
                              } finally {
                                setTurnBusyId(null);
                              }
                            }}
                          >
                            <RotateCcw size={12} />
                            <span>{isLast ? '撤回重编' : '回退至此'}</span>
                          </button>
                        </div>
                      )}
                      {(() => {
                        const execHarness: AssistantKind = job.plan?.kind === 'agent' ? job.plan.harness : job.assistant;
                        const execHostId = job.plan && job.plan.kind !== 'reply' && job.plan.kind !== 'swarm' ? job.plan.hostId : hub?.hostId;
                        const execHostName = job.plan?.kind === 'swarm'
                          ? `蜂群 · ${job.plan.subtasks.length} 路`
                          : (execHostId ? hosts.find((h) => h.hostId === execHostId)?.name : undefined) ??
                            job.result?.hostName ??
                            hub?.name;
                        return (
                          <header className="reply-head">
                            <AgentIcon harness={execHarness} model={job.model} size={30} />
                            <strong>
                              {assistantNames[execHarness]}
                              {execHostName ? <span className="reply-host"> ({execHostName})</span> : null}
                            </strong>
                            <time dateTime={job.updatedAt}>{shortTime.format(new Date(job.updatedAt))}</time>
                            {active(job) && job.status !== 'awaiting_approval' && <LoaderCircle className="spin" size={17} />}
                            {jobs.length > 1 && (
                              <button className="log-toggle" onClick={() => { setInspecting(job.id); setShowInspector(true); }}>
                                {statusLabels[job.status]}<PanelRight size={14} />
                              </button>
                            )}
                          </header>
                        );
                      })()}
                      <div className="reply-body" aria-live="polite">
                        <JobReply job={job} />
                        {job.subtasks?.length ? (
                          <SwarmSubtasksPanel
                            subtasks={job.subtasks}
                            hosts={hosts}
                            sessions={sessions}
                            approvals={approvals}
                            eventsBySession={eventsBySession}
                            onNative={onNative}
                            onAbortSession={onAbortSession}
                            job={job}
                          />
                        ) : null}
                        <NativeJobLink job={job} sessions={sessions} approvals={approvals} onNative={onNative} />
                        {job.status === 'awaiting_approval' && (
                          <JobApproval
                            job={job}
                            approval={approvals.find((a) => a.id === job.approvalId)}
                            target={jobTarget(job, hosts)}
                            hosts={hosts}
                            groups={groups}
                            onResolve={onResolve}
                            connected={connected}
                          />
                        )}
                      </div>
                    </article>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="composer-area">
              {(warning || error) && <p className="error-banner" role="alert">{warning || error}</p>}
              <form ref={composerRef} className="chat-composer" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
                <textarea
                  ref={input}
                  aria-label="输入任务或继续提问"
                  rows={2}
                  maxLength={16000}
                  value={draft}
                  onChange={(e) => updateDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                      e.preventDefault();
                      void submit();
                    }
                  }}
                  disabled={submitting}
                  placeholder={busy ? '等待当前任务完成…' : '输入任务或继续提问…'}
                />
                {(() => {
                  const hasAttachBar = groups.length > 0 || mode === 'native' || attachedProjectIds.length > 0;
                  const attachedNames = attachedProjectIds
                    .map((gid) => groups.find((x) => x.id === gid)?.name)
                    .filter(Boolean);
                  const sessionBadgeCount =
                    referencedSessions.length + (continueSession ? 1 : 0);
                  const attachPopoverNode = attachMenuOpen ? (
                    <div className="attach-popover" role="dialog" aria-label="引入项目到当前会话">
                      <div className="mtp-head">
                        <span className="mtp-title">
                          <Folder size={14} aria-hidden="true" />
                          <strong>引入项目与会话</strong>
                        </span>
                        <span className="mtp-meta">已引入 {attachedProjectIds.length} 个项目</span>
                        <button
                          type="button"
                          className="icon-button mtp-close"
                          aria-label="关闭引入项目面板"
                          onClick={() => setAttachMenuOpen(false)}
                        >
                          <X size={14} />
                        </button>
                      </div>
                      <div className="attach-list" role="listbox" aria-multiselectable="true">
                        {groups.length === 0 ? (
                          <p className="mtp-thinking-note" style={{ padding: '8px 10px' }}>
                            还没有项目，点击下方按钮新建后即可引入。
                          </p>
                        ) : (
                          groups.map((g) => {
                            const checked = attachedProjectIds.includes(g.id);
                            const gAccess = g.accessMode ?? 'approval_required';
                            return (
                              <div key={g.id} className="attach-option-row">
                                <button
                                  type="button"
                                  role="option"
                                  aria-selected={checked}
                                  className={'attach-option' + (checked ? ' active' : '')}
                                  onClick={() => toggleAttachedProject(g.id)}
                                >
                                  <span className={'attach-check-box' + (checked ? ' checked' : '')} aria-hidden="true">
                                    {checked && <Check size={12} />}
                                  </span>
                                  <span className="attach-option-copy">
                                    <strong>{g.name}</strong>
                                    <small>
                                      {g.members.length} 端 · {accessModeShort[gAccess]}
                                      {g.note ? ` · ${g.note}` : ''}
                                    </small>
                                  </span>
                                </button>
                                {onOpenWorkspaces && (
                                  <button
                                    type="button"
                                    className="icon-button attach-option-edit"
                                    aria-label={`编辑项目 ${g.name}`}
                                    title="编辑目录与权限"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setAttachMenuOpen(false);
                                      onOpenWorkspaces({ editId: g.id });
                                    }}
                                  >
                                    <Pencil size={12} />
                                  </button>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>
                      {api && attachedProjectIds.length > 0 && (
                        <div className="attach-sessions-section">
                          <div className="attach-sessions-head">
                            <strong>引用 / 接续已有会话</strong>
                            <button
                              type="button"
                              className="turn-action-btn"
                              disabled={loadingNative}
                              onClick={() => void refreshAttachedSessions()}
                            >
                              <RefreshCw size={11} className={loadingNative ? 'spin' : ''} />
                              <span>{loadingNative ? '刷新中' : '刷新远端会话'}</span>
                            </button>
                          </div>
                          {candidateSessions.length === 0 ? (
                            <p className="muted" style={{ fontSize: 11, margin: '4px 6px' }}>
                              点击「刷新远端会话」获取所选项目在各设备的已有 Codex/Antigravity 会话。
                            </p>
                          ) : (
                            <div className="attach-session-list">
                              {candidateSessions.map((ref) => {
                                const isRef = referencedSessions.some(
                                  (x) =>
                                    x.hostId === ref.hostId &&
                                    x.harness === ref.harness &&
                                    x.externalSessionId === ref.externalSessionId,
                                );
                                const isCont =
                                  continueSession?.hostId === ref.hostId &&
                                  continueSession?.harness === ref.harness &&
                                  continueSession?.externalSessionId === ref.externalSessionId;
                                const hName = hosts.find((h) => h.hostId === ref.hostId)?.name ?? ref.hostId;
                                return (
                                  <div
                                    key={`${ref.hostId}:${ref.harness}:${ref.externalSessionId}`}
                                    className="attach-session-item"
                                  >
                                    <div className="attach-session-meta">
                                      <strong title={ref.title || ref.externalSessionId}>
                                        {ref.title || ref.externalSessionId.slice(0, 14)}
                                      </strong>
                                      <small>
                                        {assistantNames[ref.harness]} ({hName}) · {ref.externalSessionId.slice(0, 8)}
                                      </small>
                                    </div>
                                    <div className="attach-session-btns">
                                      <button
                                        type="button"
                                        className={'attach-mini-toggle' + (isRef ? ' active' : '')}
                                        onClick={() => toggleReferencedSession(ref)}
                                        title="只读引用该会话上下文"
                                      >
                                        引用
                                      </button>
                                      <button
                                        type="button"
                                        className={'attach-mini-toggle' + (isCont ? ' active-cont' : '')}
                                        onClick={() => toggleContinueSession(ref)}
                                        title="派工时直接接续该会话继续执行"
                                      >
                                        接续
                                      </button>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                      {onOpenWorkspaces && (
                        <div className="attach-popover-foot">
                          <button
                            type="button"
                            className="btn ws-small-btn"
                            style={{ width: '100%', justifyContent: 'center' }}
                            onClick={() => {
                              setAttachMenuOpen(false);
                              onOpenWorkspaces({ create: groups.length === 0 });
                            }}
                          >
                            {groups.length === 0 ? '新建第一个项目' : '新建 / 管理项目'}
                          </button>
                        </div>
                      )}
                    </div>
                  ) : null;

                  return (
                    <>
                      {hasAttachBar && !attachCompact && (
                        <div className="composer-attach-bar" ref={attachMenuRef}>
                          <div className="attach-chips-row">
                            {attachedProjectIds.map((gid) => {
                              const g = groups.find((x) => x.id === gid);
                              if (!g) return null;
                              const gAccess = g.accessMode ?? 'approval_required';
                              const tooltip =
                                `${g.name}（${accessModeShort[gAccess]}）\n` +
                                g.members
                                  .map((m) => {
                                    const hName = hosts.find((h) => h.hostId === m.hostId)?.name ?? m.hostId;
                                    return `${hName}: ${m.cwd}`;
                                  })
                                  .join('\n');
                              return (
                                <span key={gid} className="attach-chip" title={tooltip}>
                                  <button
                                    type="button"
                                    className="attach-chip-main"
                                    onClick={() => onOpenWorkspaces?.({ editId: gid })}
                                  >
                                    <Folder size={12} aria-hidden="true" />
                                    <span>{g.name}</span>
                                    <span className={'ws-perm-mini ' + gAccess}>
                                      {accessModeShort[gAccess]}
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    className="attach-chip-remove"
                                    aria-label={`移除项目 ${g.name}`}
                                    onClick={() => toggleAttachedProject(gid)}
                                  >
                                    <X size={12} />
                                  </button>
                                </span>
                              );
                            })}
                            {continueSession && (
                              <span className="attach-chip attach-chip-session" title={`接续会话 ${continueSession.externalSessionId}`}>
                                <span className="attach-chip-main">
                                  <GitBranch size={12} aria-hidden="true" />
                                  <span>接续 {continueSession.externalSessionId.slice(0, 8)}</span>
                                </span>
                                <button
                                  type="button"
                                  className="attach-chip-remove"
                                  aria-label="取消接续会话"
                                  onClick={() => setContinueSession(null)}
                                >
                                  <X size={12} />
                                </button>
                              </span>
                            )}
                            {referencedSessions.length > 0 && (
                              <span className="attach-chip attach-chip-session" title="已只读引用历史会话">
                                <span className="attach-chip-main">
                                  <BookMarked size={12} aria-hidden="true" />
                                  <span>引用 {referencedSessions.length} 个会话</span>
                                </span>
                                <button
                                  type="button"
                                  className="attach-chip-remove"
                                  aria-label="清空引用会话"
                                  onClick={() => setReferencedSessions([])}
                                >
                                  <X size={12} />
                                </button>
                              </span>
                            )}
                            <button
                              type="button"
                              className={'attach-trigger' + (attachMenuOpen ? ' is-open' : '')}
                              aria-haspopup="dialog"
                              aria-expanded={attachMenuOpen}
                              aria-label="引入项目"
                              disabled={submitting}
                              onClick={() => {
                                setModelMenuOpen(false);
                                setModeMenuOpen(false);
                                setAttachMenuOpen((v) => !v);
                              }}
                            >
                              <Plus size={13} aria-hidden="true" />
                              <span>引入项目</span>
                            </button>
                            {mode === 'native' && (
                              <button
                                type="button"
                                className={'attach-trigger' + (customPathOpen ? ' is-open' : '')}
                                onClick={() => setCustomPathOpen((v) => !v)}
                              >
                                <Folder size={12} aria-hidden="true" />
                                <span>{customPathOpen ? '收起路径' : '手动路径'}</span>
                              </button>
                            )}
                          </div>
                          {attachPopoverNode}
                          {mode === 'native' && customPathOpen && (
                            <input
                              className="ws-custom-input mono"
                              aria-label="原生会话项目目录"
                              value={cwd}
                              disabled={submitting}
                              placeholder="执行机上的项目绝对路径，留空使用已引入项目目录"
                              onChange={(e) => setCwd(e.target.value)}
                            />
                          )}
                        </div>
                      )}
                      <div className="composer-actions assistant-controls">
                        {hasAttachBar && attachCompact && (
                          <div className="attach-inline-wrap" ref={attachMenuRef}>
                            <button
                              type="button"
                              className={
                                'attach-trigger attach-trigger-compact' +
                                (attachMenuOpen ? ' is-open' : '') +
                                (attachedProjectIds.length > 0 || sessionBadgeCount > 0 ? ' has-attached' : '')
                              }
                              aria-haspopup="dialog"
                              aria-expanded={attachMenuOpen}
                              aria-label={
                                attachedProjectIds.length > 0
                                  ? `已引入 ${attachedProjectIds.length} 个项目，点击管理`
                                  : '引入项目'
                              }
                              title={
                                attachedProjectIds.length > 0
                                  ? `已引入 ${attachedProjectIds.length} 个项目：${attachedNames.join('、')}` +
                                    (sessionBadgeCount ? `（另含 ${sessionBadgeCount} 个会话引用/接续）` : '')
                                  : '引入项目到当前会话'
                              }
                              disabled={submitting}
                              onClick={() => {
                                setModelMenuOpen(false);
                                setModeMenuOpen(false);
                                setAttachMenuOpen((v) => !v);
                              }}
                            >
                              <Folder size={14} aria-hidden="true" />
                              {(attachedProjectIds.length > 0 || sessionBadgeCount > 0) && (
                                <span className="attach-compact-count">
                                  {attachedProjectIds.length}
                                </span>
                              )}
                            </button>
                            {attachPopoverNode}
                          </div>
                        )}
                  {(() => {
                    const hubSuffix = hub?.name ? ` (${hub.name})` : '';
                    return (
                      <label
                        className="model-select assistant-picker"
                        title={'选择主控机上的助理' + (selected ? ` · ${assistantNames[selected]}${hubSuffix}` : '')}
                      >
                        {selected && <AgentIcon harness={selected} size={18} />}
                        <span className="control-label" aria-hidden="true">
                          {selected ? `${assistantNames[selected]}${hubSuffix}` : '暂无助理'}
                        </span>
                        <select
                          aria-label="助理"
                          value={selected ?? ''}
                          disabled={!available.length || submitting}
                          onChange={(e) => {
                            setModelMenuOpen(false);
                            choose(e.target.value as AssistantKind);
                          }}
                        >
                          {!selected && <option value="">暂无助理</option>}
                          {selected && !harness && (
                            <option value={selected} disabled>
                              {assistantNames[selected]}{hubSuffix} · 不可用
                            </option>
                          )}
                          {available.map((id) => (
                            <option key={id} value={id} style={brandStyle(id)}>
                              {assistantNames[id]}{hubSuffix}
                            </option>
                          ))}
                          {hub?.harnesses.filter(h => h.binaryPath && !h.available && h.kind !== selected &&
                            Object.hasOwn(assistantNames, h.kind)).map(h => (
                            <option key={h.kind} value={h.kind} style={brandStyle(h.kind)} disabled title={h.note}>
                              {assistantNames[h.kind as AssistantKind]}{hubSuffix} · 未就绪
                            </option>
                          ))}
                        </select>
                        <ChevronDown size={14} />
                      </label>
                    );
                  })()}
                  <div className="model-thinking-wrap" ref={modelMenuRef}>
                    <button
                      type="button"
                      className={
                        'model-select model-thinking-trigger' +
                        (modelMenuOpen ? ' is-open' : '') +
                        (thinking ? ' has-thinking' : '') +
                        (offline || invalidModel || invalidThinking ? ' has-warning' : '')
                      }
                      aria-haspopup="dialog"
                      aria-expanded={modelMenuOpen}
                      aria-label="模型与思考强度"
                      disabled={submitting || !harness || (!models.length && !model && !supportsThinking && !invalidThinking)}
                      title={
                        (model ? `${modelName}` : '客户端默认模型') +
                        (supportsThinking ? ` · 思考强度：${thinkingName}` : '') +
                        (models.length ? `（已探测 ${models.length} 个模型）` : '')
                      }
                      onClick={() => {
                        setModeMenuOpen(false);
                        setModelMenuOpen((v) => !v);
                      }}
                    >
                      {selected === 'deepseek' && model ? (
                        <AgentIcon harness={selected} model={model} size={17} />
                      ) : (
                        <Brain size={15} className="thinking-icon" aria-hidden="true" />
                      )}
                      <span className="model-thinking-label">{modelName}</span>
                      {(supportsThinking && thinking) || invalidThinking ? (
                        <small className={'thinking-chip' + (invalidThinking ? ' job-error' : '')}>{thinkingName}</small>
                      ) : null}
                      {offline && <small className="job-error">离线</small>}
                      <ChevronDown size={14} className="picker-caret" aria-hidden="true" />
                    </button>

                    {modelMenuOpen && (
                      <div className="model-thinking-popover" role="dialog" aria-label="选择模型与思考强度">
                        <div className="mtp-head">
                          <span className="mtp-title">
                            <Brain size={14} aria-hidden="true" />
                            <strong>模型与思考强度</strong>
                          </span>
                          <span className="mtp-meta">{models.length ? `${models.length} 个模型` : '默认'}</span>
                          <button
                            type="button"
                            className="icon-button mtp-close"
                            aria-label="关闭模型面板"
                            onClick={() => setModelMenuOpen(false)}
                          >
                            <X size={14} />
                          </button>
                        </div>

                        <div className="mtp-models" role="listbox" aria-label="模型列表">
                          {(!models.length || !model) && (
                            <button
                              type="button"
                              role="option"
                              aria-selected={!model}
                              className={'mtp-model-item' + (!model ? ' active' : '')}
                              onClick={() => {
                                choose(selected, { model: '', thinking: '' });
                                setModelMenuOpen(false);
                              }}
                            >
                              <span className="mtp-model-name">客户端默认</span>
                              {!model && <Check size={14} className="mtp-check" />}
                            </button>
                          )}
                          {invalidModel && (
                            <button type="button" role="option" aria-selected className="mtp-model-item active" disabled>
                              <span className="mtp-model-name">{model} · 不可用</span>
                            </button>
                          )}
                          {models.map((m) => {
                            const isSelected = m.id === model;
                            return (
                              <button
                                key={m.id}
                                type="button"
                                role="option"
                                aria-selected={isSelected}
                                disabled={m.available === false}
                                title={m.id}
                                className={'mtp-model-item' + (isSelected ? ' active' : '')}
                                onClick={() => {
                                  choose(selected, { model: m.id, thinking: m.defaultThinking || '' });
                                  if (!m.thinking.length) setModelMenuOpen(false);
                                }}
                              >
                                {selected === 'deepseek' && <AgentIcon harness={selected} model={m.id} size={16} />}
                                <span className="mtp-model-name">
                                  {m.label || m.id}
                                  {m.available === false ? ' · 离线' : ''}
                                </span>
                                {m.thinking.length > 0 && (
                                  <small className="mtp-effort-badge">
                                    {m.defaultThinking ? thinkingLabel(m.defaultThinking) : `${m.thinking.length}档`}
                                  </small>
                                )}
                                {isSelected && <Check size={14} className="mtp-check" />}
                              </button>
                            );
                          })}
                        </div>

                        <div className="mtp-thinking">
                          <div className="mtp-thinking-head">
                            <span>思考强度</span>
                            <strong className={'mtp-thinking-current' + (supportsThinking ? '' : ' is-fixed')}>
                              {supportsThinking ? thinkingName : '固定强度'}
                            </strong>
                          </div>
                          {invalidThinking && (
                            <p className="mtp-thinking-warn">上次档位 {thinking} 不可用，请拖动滑块重选。</p>
                          )}
                          {supportsThinking ? (
                            <div className="mtp-slider-box">
                              <input
                                type="range"
                                className="mtp-slider"
                                aria-label="思考强度"
                                aria-valuetext={thinkingName}
                                min={0}
                                max={Math.max(0, thinkingStops.length - 1)}
                                step={1}
                                value={activeStopIndex}
                                disabled={offline || thinkingStops.length <= 1}
                                style={{ '--slider-pct': `${sliderPct}%` } as CSSProperties}
                                onChange={(e) => {
                                  const stop = thinkingStops[Number(e.target.value)];
                                  if (stop) choose(selected, { model, thinking: stop.value });
                                }}
                              />
                              <div className="mtp-slider-ticks" role="group" aria-label="思考强度档位">
                                {thinkingStops.map((stop, idx) => (
                                  <button
                                    key={stop.value || '__default'}
                                    type="button"
                                    title={stop.title}
                                    disabled={offline}
                                    className={'mtp-tick' + (idx === activeStopIndex ? ' active' : '')}
                                    onClick={() => choose(selected, { model, thinking: stop.value })}
                                  >
                                    {stop.label}
                                  </button>
                                ))}
                              </div>
                            </div>
                          ) : (
                            <p className="mtp-thinking-note">当前模型为固定强度，无需额外调节。</p>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="mode-picker-wrap" ref={modeMenuRef}>
                    <button
                      type="button"
                      className={
                        'model-select mode-trigger' +
                        (modeMenuOpen ? ' is-open' : '') +
                        (mode !== 'native' && strictNoTrace ? ' has-strict' : '')
                      }
                      aria-haspopup="dialog"
                      aria-expanded={modeMenuOpen}
                      aria-label="可见性与执行模式"
                      disabled={submitting}
                      title={
                        '可见性与执行模式 · ' +
                        modeNames[mode] +
                        (mode !== 'native' && strictNoTrace ? ' · 严格无痕已开启' : '')
                      }
                      onClick={() => {
                        setModelMenuOpen(false);
                        setModeMenuOpen((v) => !v);
                      }}
                    >
                      {mode === 'native' ? (
                        <Eye size={15} className="mode-icon" aria-hidden="true" />
                      ) : mode === 'background' ? (
                        <EyeOff size={15} className="mode-icon" aria-hidden="true" />
                      ) : (
                        <Route size={15} className="mode-icon" aria-hidden="true" />
                      )}
                      <span className="mode-label">{modeNames[mode]}</span>
                      {mode !== 'native' && strictNoTrace && (
                        <small className="strict-chip">无痕</small>
                      )}
                      <ChevronDown size={14} className="picker-caret" aria-hidden="true" />
                    </button>

                    {modeMenuOpen && (
                      <div className="mode-popover" role="dialog" aria-label="选择执行可见性">
                        <div className="mtp-head">
                          <span className="mtp-title">
                            {mode === 'native' ? (
                              <Eye size={14} aria-hidden="true" />
                            ) : mode === 'background' ? (
                              <EyeOff size={14} aria-hidden="true" />
                            ) : (
                              <Route size={14} aria-hidden="true" />
                            )}
                            <strong>执行可见性</strong>
                          </span>
                          <button
                            type="button"
                            className="icon-button mtp-close"
                            aria-label="关闭可见性面板"
                            onClick={() => setModeMenuOpen(false)}
                          >
                            <X size={14} />
                          </button>
                        </div>

                        <div className="mode-options" role="listbox" aria-label="可见性模式">
                          {modeOptions.map((opt) => {
                            const activeMode = mode === opt.key;
                            return (
                              <button
                                key={opt.key}
                                type="button"
                                role="option"
                                aria-selected={activeMode}
                                className={'mode-option' + (activeMode ? ' active' : '')}
                                onClick={() => {
                                  setMode(opt.key);
                                  setModeMenuOpen(false);
                                }}
                              >
                                <span className="mode-option-icon" aria-hidden="true">
                                  {opt.key === 'native' ? (
                                    <Eye size={15} />
                                  ) : opt.key === 'background' ? (
                                    <EyeOff size={15} />
                                  ) : (
                                    <Route size={15} />
                                  )}
                                </span>
                                <span className="mode-option-copy">
                                  <strong>{opt.label}</strong>
                                  <small>{opt.desc}</small>
                                </span>
                                {activeMode && <Check size={14} className="mtp-check" />}
                              </button>
                            );
                          })}
                        </div>

                        <div className="mode-strict-footer">
                          {mode === 'native' ? (
                            <p className="mtp-thinking-note">APP可见模式会保留原生会话，不适用严格无痕。</p>
                          ) : (
                            <button
                              type="button"
                              className={'mode-strict-row' + (strictNoTrace ? ' is-on' : '')}
                              aria-pressed={strictNoTrace}
                              onClick={() => setStrictNoTrace((v) => !v)}
                            >
                              <span className="mode-strict-copy">
                                <strong>严格无痕校验</strong>
                                <small>仅允许已验证不留外部历史的后台通道执行</small>
                              </span>
                              <span className={'mode-switch' + (strictNoTrace ? ' is-on' : '')} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                  <button className="send" type="submit" disabled={blocked} aria-label="发送任务">
                    {submitting ? <LoaderCircle className="spin" size={18} /> : <ArrowUp size={21} />}
                  </button>
                </div>
                    </>
                  );
                })()}
              </form>
            </div>
          </>
        )}
      </section>
      {showInspector && <button className="inspector-scrim" aria-label="收起详情" onClick={() => setShowInspector(false)} />}
      <Inspector jobs={jobs} job={inspected} hosts={hosts} groups={groups} onSelect={setInspecting} onClose={() => setShowInspector(false)} />
    </div>
  );
}
