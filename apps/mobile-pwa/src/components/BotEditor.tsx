import { useEffect, useRef, useState } from 'react';
import {
  BOT_INTERVALS, directoryKey, retainedBotTips, type AssistantKind, type BotConfig, type HostInfo,
  type ProjectBot, type ProjectDirectory,
} from '@multiharness/protocol';
import { Bot, Clock3, ListChecks, Sparkles, Trash2, X } from 'lucide-react';
import { here, leaf, uniqueDirs, type Checkout, type Project } from '../lib/projects';
import { errorMessage } from '../lib/useProjectIndex';
import { AgentIcon, brandStyle } from './AgentIcon';
import { assistantNames, preferenceKey, readPreferences, thinkingOption } from './AssistantView';
import './botEditor.css';

interface BotEditorProps {
  bot?: ProjectBot;
  project: Project;
  target: Checkout;
  hosts: HostInfo[];
  hub?: HostInfo;
  hubBaseUrl: string;
  onSave: (config: BotConfig) => Promise<void>;
  onDelete?: () => Promise<void>;
  onClose: () => void;
}

const assistants = Object.keys(assistantNames) as AssistantKind[];

function frequency(minutes: number) {
  if (minutes === 1440) return '每 24 小时';
  return minutes < 60 ? '每 ' + minutes + ' 分钟' : '每 ' + minutes / 60 + ' 小时';
}

export function BotEditor({ bot, project, target, hosts, hub, hubBaseUrl, onSave, onDelete, onClose }: BotEditorProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(bot?.name ?? '项目巡视员');
  const [members, setMembers] = useState(() => bot?.members ?? [here(target)]);
  const [enabled, setEnabled] = useState(bot?.enabled ?? false);
  const [intervalMinutes, setIntervalMinutes] = useState(bot?.intervalMinutes ?? 240);
  const [mode, setMode] = useState<BotConfig['mode']>(bot?.mode ?? 'rules');
  const [memory, setMemory] = useState(bot?.memory ?? '');
  const [instructions, setInstructions] = useState(bot?.instructions ?? '');
  const [pending, setPending] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector('input')?.focus();
    return () => el.close();
  }, []);

  // Keep disconnected directories visible even if discovery changes mid-edit.
  const options = uniqueDirs([...project.checkouts, ...(bot?.members ?? []), ...members]);
  const keys = new Set(members.map(directoryKey));
  const removedTips = bot ? bot.tips.length - retainedBotTips(bot, members).length : 0;
  const toggleMember = (dir: ProjectDirectory) => {
    const key = directoryKey(dir);
    setMembers(keys.has(key) ? members.filter(m => directoryKey(m) !== key) : [...members, dir]);
  };

  const [prefs] = useState(() => readPreferences(preferenceKey(hubBaseUrl, hub?.hostId)));
  const available = assistants.filter(id => hub?.online && hub.mode === 'hub' &&
    hub.harnesses.some(h => h.kind === id && h.available));
  const selection = (id: AssistantKind) => {
    const models = hub?.harnesses.find(h => h.kind === id)?.assistantModels ?? [];
    const preferred = models.find(m => m.isDefault && m.available !== false)
      ?? models.find(m => m.available !== false) ?? models[0];
    const previous = bot?.assistant === id ? bot : prefs[id];
    // An explicitly saved client default must survive model catalogue changes.
    const model = previous ? previous.model ?? '' : preferred?.id ?? '';
    const thinking = previous ? previous.thinking ?? '' : preferred?.defaultThinking ?? '';
    return { assistant: id, model, thinking };
  };
  const [choice, setChoice] = useState(() => selection(bot?.assistant ?? prefs.assistant ?? available[0] ?? 'codex'));
  const { assistant, model, thinking } = choice;
  const models = hub?.harnesses.find(h => h.kind === assistant)?.assistantModels ?? [];
  const current = models.find(m => m.id === model);
  const levels = current?.thinking ?? [];
  const warning = mode === 'rules' ? '' : !available.length ? '主控机上没有可用的助理，请先配置或选择本地规则。'
    : !available.includes(assistant) ? '所选助理暂时不可用，请重新选择。'
    : model && (!current || current.available === false) ? '所选模型暂时不可用，请检查连接或更换模型。'
    : thinking && !levels.includes(thinking) ? '请选择当前模型支持的思考强度。' : '';
  const disabled = pending || !members.length || members.length > 8 || !name.trim() ||
    (!!warning && (enabled || bot?.assistant !== assistant));
  const submit = async () => {
    if (pending || (!deleting && disabled)) return;
    setError('');
    setPending(true);
    try {
      if (deleting) await onDelete?.();
      else await onSave({
        name: name.trim(), project: project.name.slice(0, 120), members, enabled, intervalMinutes, mode,
        memory: memory.trim(), instructions: instructions.trim(),
        ...(mode === 'model' && { assistant, model: model || undefined, thinking: thinking || undefined }),
      });
    } catch (e) { setError(errorMessage(e)); }
    finally { setPending(false); }
  };
  const cancel = () => {
    if (pending) return;
    if (!deleting) return onClose();
    setError('');
    setDeleting(false);
  };
  const title = deleting ? '删除项目 Bot' : bot ? '编辑项目 Bot' : '新建项目 Bot';
  return (
    <dialog ref={dialog} className="modal-sheet bot-editor" aria-label={title}
      onCancel={e => { e.preventDefault(); cancel(); }}>
      <header>
        <Bot size={22} aria-hidden />
        <h2>{title}</h2>
        <span className="badge">{project.name}</span>
        <button className="icon-button" aria-label="关闭" disabled={pending} onClick={cancel}><X size={18} /></button>
      </header>
      <form onSubmit={e => { e.preventDefault(); void submit(); }}>
        {deleting ? <p className="bot-delete-warning">确定删除「{bot?.name}」？这会停止巡视，删除此 Bot 的长期记忆、建议和巡视记录。项目文件和会话会保留。</p> :
          <div className="bot-editor-body">
            <fieldset disabled={pending}>
              <label className="field">Bot 名称
                <input className="input" required maxLength={50} value={name} onChange={e => setName(e.target.value)} />
              </label>
              <fieldset className="bot-scope">
                <legend>巡视工作区 <small>已选 {members.length} / 8</small></legend>
                <div>
                  {options.map(d => {
                    const key = directoryKey(d);
                    const checked = keys.has(key);
                    const tree = project.checkouts.find(w => w.key === key);
                    const host = hosts.find(h => h.hostId === d.hostId);
                    return <label key={key}>
                      <input type="checkbox" checked={checked} disabled={!checked && keys.size >= 8}
                        onChange={() => toggleMember(d)} />
                      <span><strong>{host?.name || d.hostId} · {tree?.branch || leaf(d.cwd)}</strong>
                        <small className="mono">{d.cwd}</small></span>
                      {!host?.online && <span className="badge">离线</span>}
                    </label>;
                  })}
                </div>
                {!members.length && <small role="alert">请至少选择一个工作区。</small>}
                {removedTips > 0 && <small role="alert">保存后会移除未勾选工作区的规则建议和原有模型建议，共 {removedTips} 条。请一并检查长期记忆。</small>}
              </fieldset>
              <div className="bot-schedule">
                <label><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
                  <Clock3 size={16} />定时巡视</label>
                <select className="select" aria-label="巡视间隔" disabled={!enabled} value={intervalMinutes}
                  onChange={e => setIntervalMinutes(Number(e.target.value))}>
                  {BOT_INTERVALS.map(n => <option value={n} key={n}>{frequency(n)}</option>)}
                </select>
              </div>
              <p className="muted">只读巡视，执行任务前由你确认。Hub 运行时，关闭网页后仍可定时巡视。</p>
              <fieldset className="bot-method">
                <legend>巡视方式</legend>
                <div>
                  <label><input type="radio" name="mode" checked={mode === 'rules'} onChange={() => setMode('rules')} />
                    <ListChecks size={16} />本地规则</label>
                  <label><input type="radio" name="mode" checked={mode === 'model'} onChange={() => setMode('model')} />
                    <Sparkles size={16} />模型分析</label>
                </div>
              </fieldset>
              {mode === 'model' ? <>
                <p className="muted">主控机上的助理会收到 Bot 和项目名称、巡视指令、长期记忆、会话标题与状态、分支信息及过往建议的处理情况。</p>
                <div className="bot-models">
                  <label className="field">助理
                    <span className="agent-select">
                      <AgentIcon harness={assistant} />
                      <select className="select" value={assistant} aria-label="助理"
                        onChange={e => setChoice(selection(e.target.value as AssistantKind))}>
                        {assistants.map(id => <option value={id} key={id} style={brandStyle(id)} disabled={!available.includes(id)}>
                          {assistantNames[id]}{!available.includes(id) && ' · 未就绪'}
                        </option>)}
                      </select>
                    </span>
                  </label>
                  <label className="field">模型
                    <span className={assistant === 'deepseek' ? 'agent-select' : ''}>
                      {assistant === 'deepseek' && <AgentIcon harness={assistant} model={model} />}
                      <select className="select" value={model} aria-label="模型"
                        disabled={!available.includes(assistant) || (!model && !models.length)}
                        onChange={e => {
                          const next = models.find(m => m.id === e.target.value);
                          setChoice({ assistant, model: next?.id ?? '', thinking: next?.defaultThinking ?? '' });
                        }}>
                        <option value="">客户端默认</option>
                        {model && !current && <option disabled value={model}>{model} · 不可用</option>}
                        {models.map(m => <option key={m.id} value={m.id} disabled={m.available === false}
                          title={m.id} style={brandStyle(assistant, m.id)}>
                          {m.label || m.id}{m.available === false && ' · 离线'}
                        </option>)}
                      </select>
                    </span>
                  </label>
                  <label className="field">Thinking
                    <select className="select" aria-label="Thinking" value={thinking}
                      disabled={!available.includes(assistant) || (!levels.length && !thinking)}
                      onChange={e => setChoice({ ...choice, thinking: e.target.value })}>
                      <option value="">客户端默认</option>
                      {thinking && !levels.includes(thinking) && <option value={thinking} disabled>{thinking} · 不可用</option>}
                      {levels.map(level => <option key={level} value={level}>{thinkingOption(level)}</option>)}
                    </select>
                  </label>
                </div>
                {warning && <p className="error-banner" role="alert">{warning}</p>}
                <label className="field">巡视指令
                  <textarea rows={2} className="textarea" maxLength={1000} value={instructions}
                    placeholder="例如，优先提示阻塞训练的任务和待审查的改动。" onChange={e => setInstructions(e.target.value)} />
                </label>
              </> : <p className="muted">在主控机上检查会话状态和 Git 改动，按规则生成建议，不调用大模型。</p>}
              <label className="field">长期记忆
                <textarea rows={2} className="textarea" maxLength={4000} value={memory}
                  placeholder="记录项目约定和长期目标，例如在 bbk 上训练，在 Mac 上审查。请勿填写密钥。"
                  onChange={e => setMemory(e.target.value)} />
              </label>
              {mode === 'rules' && <p className="muted">记忆保存在 Hub，启用模型分析后会提供给模型。</p>}
            </fieldset>
          </div>}
        {error && <p className="error-banner" role="alert">{error}</p>}
        <footer>
          {!deleting && <small>{enabled ? '保存后立即巡视，随后' + frequency(intervalMinutes) + '巡视一次。' : '保存后仅手动巡视。'}
            {mode === 'model' && '每次调用消耗模型额度。'}</small>}
          {bot && onDelete && !deleting && <button className="btn bot-remove" type="button" disabled={pending}
            onClick={() => { setError(''); setDeleting(true); }}><Trash2 size={15} />删除 Bot</button>}
          <button className="btn" type="button" disabled={pending} onClick={cancel}>取消</button>
          <button className={'btn ' + (deleting ? 'danger' : 'primary')} type="submit" disabled={deleting ? pending : disabled}>
            {pending ? '处理中…' : deleting ? '确认删除' : enabled ? '保存并启用' : '保存 Bot'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
