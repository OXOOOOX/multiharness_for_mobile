import { useRef, useState } from 'react';
import type {
  AntigravityThreadState,
  ApprovalRequest,
  AssistantJob,
  AssistantKind,
  HostInfo,
  NativeRequest,
  ObservationState,
  ProjectDirectory,
  ResolveApprovalInput,
  SessionEvent,
  SessionSummary,
} from '@multiharness/protocol';
import { ArrowLeft, LoaderCircle, Plus } from 'lucide-react';
import { loadDraft, MultiHarnessApi, newRequestId, saveDraft, clearDraft } from '../lib/api';
import { assistantNames } from './AssistantView';
import { AgentIcon } from './AgentIcon';
import type { NativeTarget } from './NativeDetail';
import './native.css';

export interface NativeLink {
  job: AssistantJob;
  session?: SessionSummary;
}

export interface NativeProps {
  api: MultiHarnessApi;
  connected: boolean;
  hosts: HostInfo[];
  sessions: SessionSummary[];
  events: Record<string, SessionEvent[]>;
  approvals: ApprovalRequest[];
  observations?: Record<string, ObservationState>;
  antigravityThreads?: AntigravityThreadState[];
  onResolve: (input: ResolveApprovalInput) => Promise<void>;
  onSession: (session: SessionSummary) => void;
  onAntigravityUpdated?: (threads: AntigravityThreadState[]) => void;
}

type Project = Pick<NativeRequest, 'hostId' | 'harness' | 'cwd'>;
const names = Object.keys(assistantNames) as AssistantKind[];

function preferredAgent(host?: HostInfo) {
  return names.find((kind) => host?.harnesses.some((h) => h.kind === kind && h.available && h.acp)) ??
    names.find((kind) => host?.harnesses.some((h) => h.kind === kind && h.acp)) ?? 'codex';
}

export function boundTarget(s: SessionSummary): NativeTarget {
  return {
    hostId: s.hostId,
    harness: s.harness as AssistantKind,
    cwd: s.cwd,
    externalSessionId: s.externalSessionId,
    title: s.title,
    sessionId: s.sessionId,
    accountScope: s.accountScope,
    sourceKind: s.sourceKind,
  };
}

function handoffDraft(job: AssistantJob) {
  const result = job.summary || job.result?.output;
  return [`任务目标\n${job.goal}`, result && `已有结果\n${result}`].filter(Boolean).join('\n\n');
}

export function NativeDraft(props: NativeProps & {
  initial?: NativeLink;
  directory?: ProjectDirectory;
  members: ProjectDirectory[];
  onBack: () => void;
  onOpen: (s: SessionSummary) => void;
}) {
  const { initial, hosts, connected, api, directory } = props;
  const devices = hosts.filter(h => h.mode !== 'hub-only');
  const plan = initial?.job.plan;
  const preferred = devices.find(h => h.online) ?? devices[0];
  const [choice, setChoice] = useState<Partial<Project>>(() => ({
    hostId: initial?.session?.hostId ?? (plan?.kind === 'agent' ? plan.hostId :
      directory?.hostId ?? preferred?.hostId),
    harness: (initial?.session?.harness as AssistantKind | undefined) ?? (plan?.kind === 'agent' ? plan.harness : undefined),
    cwd: initial?.session?.cwd ?? (plan?.kind === 'agent' ? plan.cwd : directory?.cwd),
  }));
  const host = choice.hostId ? devices.find(h => h.hostId === choice.hostId) : preferred;
  const harness = choice.harness ?? preferredAgent(host);
  const agent = host?.harnesses.find(h => h.kind === harness);
  const cwd = choice.cwd ?? host?.nativeCwd ?? '';
  const project = { hostId: host?.hostId || '', harness, cwd };
  const draftKey = `native_draft:${JSON.stringify([project.hostId, harness, cwd, initial?.job.id ?? 'new'])}`;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<{ prompt: string; sourceJobId?: string }>(() =>
    initial
      ? { prompt: loadDraft(draftKey) || handoffDraft(initial.job), sourceJobId: initial.job.id }
      : { prompt: loadDraft(draftKey) });
  const retry = useRef<{ key: string; id: string } | undefined>(undefined);
  const canSearch = Boolean(host?.online && connected && agent?.acp && cwd.trim());
  const canCreate = canSearch && agent?.available;
  const hint = !host ? '等待可用设备接入。' : !connected || !host.online ? '设备离线，重新连接后可操作。'
    : !agent?.acp ? '此设备尚未配置 ' + assistantNames[harness] + ' 的 ACP 接口。'
    : !agent.available ? agent.note || '请先在执行设备上登录或配置 Agent。' : '';

  const updatePrompt = (value: string) => {
    setDraft((prev) => ({ ...prev, prompt: value }));
    saveDraft(draftKey, value);
  };

  const create = async () => {
    if (!host || !canCreate || !draft?.prompt.trim() || pending || draft.prompt.length > 16000) return;
    const request = {
      hostId: host.hostId, harness, cwd: cwd.trim(), prompt: draft.prompt.trim(), sourceJobId: draft.sourceJobId,
    };
    const key = JSON.stringify(request);
    if (retry.current?.key !== key) retry.current = { key, id: newRequestId() };
    setPending(true);
    setError('');
    try {
      const response = await api.native({ ...request, action: 'create', requestId: retry.current.id });
      const session = response.session;
      if (!session?.native || session.hostId !== host.hostId || session.harness !== harness) {
        throw new Error(response.note || '未能核对新建的会话，请刷新列表。');
      }
      retry.current = undefined;
      clearDraft(draftKey);
      props.onSession(session);
      props.onOpen(session);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  const change = (next: Partial<Project>) => {
    setChoice(next);
    setError('');
  };
  const projectControls = (
    <div className="project-fields">
      <label className="field">
        <span>执行设备</span>
        <select className="select" value={project.hostId} disabled={pending} onChange={(e) => {
          const next = devices.find(h => h.hostId === e.target.value);
          change({
            hostId: e.target.value,
            harness: preferredAgent(next),
            cwd: props.members.find(m => m.hostId === e.target.value)?.cwd,
          });
        }}>
          {!host && <option value="">选择设备</option>}
          {devices.map(h => <option key={h.hostId} value={h.hostId}>{h.name}{!h.online && ' · 离线'}</option>)}
        </select>
      </label>
      <label className="field">
        <span>Agent</span>
        <span className="agent-select">
          <AgentIcon harness={harness} model={agent?.defaultModel} />
          <select className="select" value={harness} disabled={pending}
            onChange={(e) => change({ ...project, harness: e.target.value as AssistantKind })}>
            {names.map(id => <option key={id} value={id}>{assistantNames[id]}</option>)}
          </select>
        </span>
      </label>
      <label className="field project-path">
        <span>项目目录</span>
        <input className="input" value={cwd} disabled={pending} placeholder="执行设备上的绝对路径"
          onChange={(e) => change({ ...project, cwd: e.target.value })} />
      </label>
    </div>
  );

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void create();
  };
  const feedback = <>
    {hint && <p className="muted">{hint}</p>}
    {error && <p className="error-banner" role="alert">{error}</p>}
  </>;

  return (
    <div className="page-scroll">
      <form className="native-draft" onSubmit={submit}>
        <button type="button" className="native-back" disabled={pending}
          onClick={props.onBack}>
          <ArrowLeft size={16} /> 返回列表
        </button>
        <h2>{draft.sourceJobId ? '转为原生会话' : '新建原生会话'}</h2>
        <p className="muted">{draft.sourceJobId
          ? '请核对首条消息。审批后只向目标 Agent 发送下方内容，原任务仍可在「助理」中查看。'
          : '审批后，首条消息将在所选设备的项目中开启一段 ACP 对话。'}</p>
        {projectControls}
        <label className="field">
          <span>首条消息</span>
          <textarea className="textarea" autoFocus rows={9} value={draft.prompt} disabled={pending}
            placeholder="输入任务或问题…" onChange={e => updatePrompt(e.target.value)} />
        </label>
        {draft.prompt.length > 16000 && <p className="error-banner">请将消息缩短至 16,000 字符以内。</p>}
        {feedback}
        <button type="submit" className="btn primary" disabled={pending || !canCreate || !draft.prompt.trim() || draft.prompt.length > 16000}>
          {pending ? <LoaderCircle size={15} className="spin" /> : <Plus size={16} />}创建并提交审批
        </button>
      </form>
    </div>
  );
}
