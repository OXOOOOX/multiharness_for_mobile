import { useEffect, useRef, useState } from 'react';
import {
  Bookmark, BookmarkCheck, Bot, Check, ChevronRight, Circle, Clock3, History, LoaderCircle, Pause,
  Play, Plus, RefreshCw, Settings2, X,
} from 'lucide-react';
import {
  directoryKey, type BotRequest, type BotTip, type HostInfo, type ProjectBot, type SavedSuggestion,
} from '@multiharness/protocol';
import type { MultiHarnessApi } from '../lib/api';
import type { Checkout, Project, ProjectRow } from '../lib/projects';
import { errorMessage } from '../lib/useProjectIndex';
import { BotEditor } from './BotEditor';
import { AgentIcon } from './AgentIcon';
import { assistantNames } from './AssistantView';
import './bots.css';

type Props = {
  bots: ProjectBot[];
  connected: boolean;
  initialId?: string;
  project: Project;
  api: MultiHarnessApi;
  target: Checkout;
  hosts: HostInfo[];
  hub?: HostInfo;
  hubBaseUrl: string;
  rows: ProjectRow[];
  saved: SavedSuggestion[];
  open: (row: ProjectRow) => void;
  assist: (goal: string, cwd: string) => void;
  diff: (tree: Checkout) => void;
};

const date = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const when = (s: string) => date.format(new Date(s));
const intervals = (n: number) => n < 60 ? '每 ' + n + ' 分钟' : '每 ' + n / 60 + ' 小时';
const unread = (bot: ProjectBot) => bot.tips.filter(t => t.status === 'new').length;
const historyLabel = { new: '新建议', seen: '已读', done: '已完成', dismissed: '已忽略' };

export function BotLinks({ bots, onChoose }: { bots: ProjectBot[]; onChoose: (bot: ProjectBot) => void }) {
  if (!bots.length) return null;
  return <section className="rail-group bot-links">
    <h2>项目 Bot</h2>
    {bots.map(bot => <button key={bot.id} title={bot.name + ' · ' + bot.project} onClick={() => onChoose(bot)}>
      {bot.running ? <LoaderCircle size={18} className="spin" /> : <Bot size={18} />}
      <span className="device-label"><strong>{bot.name}</strong>
        <small>{bot.project} · {bot.running ? '巡视中' : bot.enabled ? intervals(bot.intervalMinutes) : '手动'}</small>
      </span>
      {!!unread(bot) && <span className="nav-badge" aria-label={unread(bot) + ' 条新建议'}>{unread(bot)}</span>}
    </button>)}
  </section>;
}

export function BotPanel({ bots, initialId, connected, project, target, api, hosts, hub, hubBaseUrl,
  rows, saved, open, assist, diff }: Props) {
  const [editing, setEditing] = useState<{ original?: ProjectBot }>();
  const [chosen, setChosen] = useState(initialId);
  const [destinations, setDestinations] = useState<Record<string, string>>({});
  const [history, setHistory] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const section = useRef<HTMLElement>(null);
  const focused = useRef(false);
  const current = bots.find(b => b.id === chosen) ?? bots[0];
  const original = editing?.original;
  const hostName = (id: string) => hosts.find(h => h.hostId === id)?.name ?? id;

  useEffect(() => {
    if (!focused.current && current?.id && initialId === current.id) {
      focused.current = true;
      section.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [initialId, current?.id]);

  const call = async (operation: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try { await operation(); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const run = (action: 'run' | 'pause' | 'resume') => {
    const request: BotRequest = { action, id: current.id, revision: current.revision };
    void call(() => api.bots(request));
  };
  const feedback = (tip: BotTip, status: BotTip['status'], after?: () => void) => void call(async () => {
    if (tip.status !== status) await api.bots({ action: 'feedback', id: current.id, tipId: tip.id, status });
    after?.();
  });
  const blocked = !connected || busy;
  const renderTip = (tip: BotTip) => {
    // A model's project-wide suggestion has no reliable execution target.
    const multiple = tip.source === 'model' && current.members.length > 1;
    const destination = multiple ? current.members.find(m => directoryKey(m) === destinations[tip.id]) : tip;
    const key = destination ? directoryKey(destination) : '';
    const row = tip.rowKey && rows.find(r => r.key === tip.rowKey && directoryKey(r) === key);
    const tree = project.checkouts.find(t => t.key === key && t.tree);
    const bookmark = saved.find(item => directoryKey(item) === key && item.text === tip.text && item.rowKey === tip.rowKey);
    const toggleSave = () => destination && void call(() => api.editSuggestion(bookmark ? { action: 'remove', id: bookmark.id } :
      { action: 'save', item: { text: tip.text, hostId: destination.hostId, cwd: destination.cwd, source: current.name, rowKey: tip.rowKey } }));
    return <article key={tip.id} className={'suggestion bot-tip ' + tip.status}>
      <div>
        <small title={destination?.cwd}>{tip.status === 'new' && <span className="dot busy" />} {multiple ? '项目' : hostName(tip.hostId)}
          {' · '}{history ? historyLabel[tip.status] : tip.source === 'rules' ? '本地规则' : '模型分析'}</small>
        <button className="icon-button" aria-label={bookmark ? '取消收藏' : '收藏建议'} disabled={blocked || !destination} onClick={toggleSave}>
          {bookmark ? <BookmarkCheck size={16} /> : <Bookmark size={16} />}
        </button>
      </div>
      <p>{tip.text}</p>
      {multiple && <select className="select bot-picker" aria-label="建议目标工作区" value={key} disabled={blocked}
        onChange={e => setDestinations({ ...destinations, [tip.id]: e.target.value })}>
        <option value="">选择工作区后收藏或交给助理</option>
        {current.members.map(member => <option key={directoryKey(member)} value={directoryKey(member)}>
          {hostName(member.hostId)} · {member.cwd}
        </option>)}
      </select>}
      {!history && <div className="bot-jump">
        {row ? <button disabled={blocked} onClick={() => feedback(tip, 'seen', () => open(row))}>打开会话</button> :
          tree && tip.source === 'rules' && !tip.rowKey && <button disabled={blocked}
            onClick={() => feedback(tip, 'seen', () => diff(tree))}>查看差异</button>}
        <button disabled={blocked || !destination} onClick={() => destination && feedback(tip, 'seen', () =>
          assist('请先说明如何在 ' + hostName(destination.hostId) + ' 的「' + current.project + '」项目中处理这条建议。\n' + tip.text, destination.cwd))}>
          交给助理<ChevronRight size={13} /></button>
      </div>}
      <div className="bot-feedback">
        {history ? <>
          <time>{when(tip.createdAt)}</time>
          <button disabled={blocked} onClick={() => feedback(tip, 'new')}>恢复建议</button>
        </> : <>
          {tip.status === 'new' ? <button disabled={blocked} onClick={() => feedback(tip, 'seen')}>标为已读</button> :
            <button disabled={blocked} onClick={() => feedback(tip, 'new')}><Circle size={11} />标为未读</button>}
          <button disabled={blocked} onClick={() => feedback(tip, 'done')}><Check size={13} />完成</button>
          <button disabled={blocked} onClick={() => feedback(tip, 'dismissed')}><X size={13} />忽略</button>
        </>}
      </div>
    </article>;
  };
  const latest = current?.runs[0];
  const active = current?.tips.filter(t => t.status === 'new' || t.status === 'seen') ?? [];
  const past = current?.tips.filter(t => t.status === 'done' || t.status === 'dismissed') ?? [];
  return <section className="bot-panel" ref={section} aria-label="项目 Bot">
    <div className="card-header">
      <h3><Bot size={17} />项目 Bot</h3>
      <button className="tip-action" disabled={blocked} onClick={() => setEditing({})}><Plus size={14} />新建 Bot</button>
    </div>
    {!current ? <p className="muted">定时检查工作区和会话，建议会保存在这里。关闭网页后仍可巡视。</p> : <>
      {bots.length > 1 && <select className="select bot-picker" aria-label="切换 Bot" value={current.id}
        onChange={e => { setChosen(e.target.value); setHistory(false); setError(''); }}>
        {bots.map(b => <option value={b.id} key={b.id}>{b.name}{unread(b) ? ' · ' + unread(b) + ' 条新建议' : ''}</option>)}
      </select>}
      <div className="bot-summary">
        <header>
          {current.assistant && current.mode === 'model'
            ? <AgentIcon harness={current.assistant} model={current.model} size={19} /> : <Clock3 size={17} />}
          <strong title={current.name}>{current.name}</strong>
          <button className="icon-button" disabled={blocked || current.running} aria-label="编辑 Bot" title="编辑 Bot 和长期记忆"
            onClick={() => setEditing({ original: current })}><Settings2 size={16} /></button>
        </header>
        <p>{current.mode === 'model' && current.assistant ? assistantNames[current.assistant] : '本地规则'}
          {' · '}{current.members.length} 个工作区 · {current.enabled ? intervals(current.intervalMinutes) : '手动巡视'}</p>
        {current.running ? <p className="bot-active" role="status"><LoaderCircle size={13} className="spin" />正在巡视…</p> :
          current.nextRunAt ? <p>下次巡视 {when(current.nextRunAt)}</p> : null}
        {latest && !current.running && <p role="status" className={latest.status === 'failed' || latest.status === 'offline' ? 'bot-attention' : ''}>
          {latest.summary}
        </p>}
        <div className="bot-actions">
          <button className="btn" disabled={blocked || current.running} onClick={() => run('run')}><RefreshCw size={13} />立即巡视</button>
          {current.enabled || current.running ?
            <button className="btn" disabled={blocked} onClick={() => run('pause')}><Pause size={13} />{current.enabled ? '暂停' : '停止'}</button> :
            <button className="btn" disabled={blocked} onClick={() => current.mode === 'model' ? setEditing({ original: { ...current, enabled: true } }) : run('resume')}>
              <Play size={13} />启用定时</button>}
        </div>
        {!!current.runs.length && <details className="bot-runs">
          <summary><History size={13} />巡视记录{latest?.warnings.length ? ' · 有提示' : ''}</summary>
          {current.runs.map((r,i) => <section key={i}>
            <time>{when(r.at)} · {r.trigger === 'manual' ? '手动' : '定时'}</time>
            <p>{r.summary}</p>
            {r.warnings.map((warning, j) => <p key={j} className="bot-attention">{warning}</p>)}
          </section>)}
        </details>}
      </div>
      {(!!active.length || !!past.length) && <div className="bot-tip-tabs">
        <button aria-pressed={!history} onClick={() => setHistory(false)}>待处理 {active.length}</button>
        <button aria-pressed={history} onClick={() => setHistory(true)}>已处理 {past.length}</button>
      </div>}
      {(history ? past : active).map(renderTip)}
    </>}
    {error && <p role="alert" className="error-banner">{error}</p>}
    {editing && <BotEditor key={original?.id ?? 'new'} bot={original} project={project} target={target}
      hosts={hosts} hub={hub} hubBaseUrl={hubBaseUrl} onClose={() => setEditing(undefined)}
      onSave={async config => {
        const result = await api.bots({ action: 'save', id: original?.id, revision: original?.revision, config });
        setChosen(original?.id || result.bots.at(-1)?.id);
        setError(''); setHistory(false); setEditing(undefined);
      }} onDelete={original ? async () => {
        await api.bots({ action: 'delete', id: original.id, revision: original.revision });
        setChosen(undefined); setHistory(false); setEditing(undefined);
      } : undefined} />}
  </section>;
}
