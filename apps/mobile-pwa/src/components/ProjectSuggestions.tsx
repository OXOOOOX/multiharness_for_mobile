import { useState } from 'react';
import { Bookmark, BookmarkCheck, ChevronRight, LoaderCircle, Sparkles } from 'lucide-react';
import { directoryKey, type BotTip, type HostInfo, type SavedSuggestion } from '@multiharness/protocol';
import type { MultiHarnessApi } from '../lib/api';
import { here, type Checkout, type Project, type ProjectRow } from '../lib/projects';
import { errorMessage } from '../lib/useProjectIndex';
import { assistantNames, preferenceKey, readPreferences } from './AssistantView';

type Item = Omit<SavedSuggestion, 'id' | 'createdAt'>;

function signals(rows: ProjectRow[], trees: Checkout[]): Item[] {
  const tips: Item[] = [];
  for (const row of rows) {
    const status = row.session?.status;
    if (status === 'awaiting_approval' || status === 'failed' || status === 'awaiting_input') {
      const action = status === 'failed' ? '查看失败原因' : status === 'awaiting_approval' ? '核对待审批操作' : '补充所需信息';
      tips.push({ ...here(row), rowKey: row.key, text: action + ' · ' + row.title.slice(0, 60), source: '会话状态' });
    }
  }
  for (const w of trees) {
    if (w.tree?.dirty) tips.push({ ...here(w), text: '检查 ' + (w.branch || '当前工作区') + ' 的未提交改动。', source: 'Git' });
    if (rows.filter(r => r.checkout.key === w.key && r.session?.status === 'running').length > 1) {
      tips.push({ ...here(w), text: '多个 Agent 正在同一目录执行。为下一项任务新建独立工作区。', source: '会话状态' });
    }
  }
  return tips.slice(0, 4);
}

export function ProjectSuggestions({ botTips, api, project, trees, target, rows, hub, hubBaseUrl, hosts, saved, open, assist, diff }: {
  botTips: BotTip[]; api: MultiHarnessApi; project: Project; trees: Checkout[]; target: Checkout; rows: ProjectRow[]; hub?: HostInfo;
  hubBaseUrl: string; hosts: HostInfo[]; saved: SavedSuggestion[]; open: (row: ProjectRow) => void;
  assist: (goal: string, cwd: string) => void; diff: (tree: Checkout) => void;
}) {
  const prefs = readPreferences(preferenceKey(hubBaseUrl, hub?.hostId));
  const available = (Object.keys(assistantNames) as (keyof typeof assistantNames)[]).filter(id =>
    hub?.harnesses.some(h => h.available && h.kind === id));
  const assistant = prefs.assistant || available[0];
  const settings = prefs[assistant];
  const [pending, setPending] = useState(false);
  const [items, setItems] = useState<Item[]>([]);
  const [error, setError] = useState('');
  const [configure, setConfigure] = useState(false);
  const [saving, setSaving] = useState(false);
  const [keep, setKeep] = useState(true);
  const savedHere = saved.filter(s => trees.some(w => w.dirs.some(d => directoryKey(d) === directoryKey(s))));
  const tips = [...items, ...signals(rows, trees)].filter(t => ![...savedHere, ...botTips].some(s =>
    directoryKey(s) === directoryKey(t) && s.rowKey === t.rowKey && s.text === t.text));
  const generate = async () => {
    setError('');
    setPending(true);
    try {
      const result = await api.suggest({ project: project.name, assistant, model: settings?.model || undefined,
        thinking: settings?.thinking || undefined,
        tasks: rows.slice(0, 12).map(r => ({ title: r.title || '未命名会话', agent: r.remoteAgentId || r.harness,
          state: r.session?.status || '已发现' })),
        branches: trees.filter(t => t.tree).slice(0, 12).map(t => ({ name: t.branch || 'HEAD', dirty: !!t.tree?.dirty })) });
      const generated = result.suggestions.map(text => ({ ...here(target), text, source: assistantNames[assistant] }));
      setItems(generated);
      setConfigure(false);
      if (keep) {
        for (const item of generated) await api.editSuggestion({ action: 'save', item });
      }
    } catch (e) { setError(errorMessage(e)); }
    finally { setPending(false); }
  };
  const toggle = async (item: Item, id?: string) => {
    setSaving(true);
    setError('');
    try { await api.editSuggestion(id ? { action: 'remove', id } : { action: 'save', item }); }
    catch (e) { setError(errorMessage(e)); }
    finally { setSaving(false); }
  };
  const render = (item: Item, index: number, id?: string) => {
    const row = rows.find(r => r.key === item.rowKey);
    const checkout = trees.find(t => t.key === directoryKey(item));
    const host = hosts.find(h => h.hostId === item.hostId)?.name || item.hostId;
    return <div key={id ?? index} className="suggestion">
      <div><small>{item.source} · {host}</small>
        <button className="icon-button" title={id ? '取消保存' : '保存建议'} aria-label={id ? '取消保存' : '保存建议'}
          disabled={saving} onClick={() => void toggle(item, id)}>
          {id ? <BookmarkCheck size={16} /> : <Bookmark size={16} />}
        </button>
      </div>
      <p>{item.text}</p>
      <div>
        {row && <button onClick={() => open(row)}>打开会话</button>}
        {item.source === 'Git' && checkout?.tree && <button onClick={() => diff(checkout)}>查看差异</button>}
        <button onClick={() => assist('请在 ' + host + ' 的「' + project.name + '」项目中处理这项建议，先说明计划。\n' + item.text, item.cwd)}>
          交给助理<ChevronRight size={13} />
        </button>
      </div>
    </div>;
  };
  return <section className="project-tips">
    <div className="card-header">
      <h3><Sparkles size={16} />助理建议</h3>
      <button className="tip-action" disabled={pending} onClick={() => setConfigure(!configure)}>
        {pending ? <LoaderCircle size={14} className="spin" /> : configure ? '收起' : '生成建议'}
      </button>
    </div>
    {configure && <div className="tip-config">
      {assistant && available.includes(assistant) ? <>
        <p>{assistantNames[assistant]} · {settings?.model || '默认模型'}{settings?.thinking && ' · ' + settings.thinking}</p>
        <p>将项目名、最多 12 个会话标题与状态、分支名和改动状态发给助理。仅读取摘要，使用模型额度。</p>
        {trees.length > 1 && <p>建议将关联到 {hosts.find(h => h.hostId === target.hostId)?.name} 的 {target.branch || target.cwd}。点击工作区可限定范围。</p>}
        <label className="tip-keep"><input type="checkbox" checked={keep} disabled={pending}
          onChange={e => setKeep(e.target.checked)} />生成后保存到右栏</label>
        <button disabled={pending || !trees.length} className="btn" onClick={() => void generate()}>
          {pending ? '生成中…' : '确认生成'}
        </button>
      </> : '请到「助理」选择可用的模型。'}
    </div>}
    {error && <p className="error-banner" role="alert">{error}</p>}
    {!tips.length && !configure && !savedHere.length && !botTips.length && <p className="muted">目前没有待处理的提醒。可让助理根据项目进展建议下一步。</p>}
    {tips.map((item,i) => render(item,i))}
    {!!savedHere.length && <><h4>已保存 · {savedHere.length}</h4>{savedHere.map((item,i) => render(item,i,item.id))}</>}
  </section>;
}
