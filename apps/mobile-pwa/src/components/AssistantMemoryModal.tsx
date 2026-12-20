import { useEffect, useState } from 'react';
import type {
  AssistantMemoryCategory,
  AssistantMemoryState,
} from '@multiharness/protocol';
import { BookMarked, Check, Plus, Trash2, X } from 'lucide-react';
import type { MultiHarnessApi } from '../lib/api';

const categoryLabels: Record<AssistantMemoryCategory, string> = {
  preference: '偏好',
  device: '设备',
  workflow: '工作流',
  fact: '事实',
};

interface AssistantMemoryModalProps {
  api: MultiHarnessApi;
  memory: AssistantMemoryState;
  onMemoryUpdated: (memory: AssistantMemoryState) => void;
  onClose: () => void;
}

export function AssistantMemoryModal({
  api,
  memory,
  onMemoryUpdated,
  onClose,
}: AssistantMemoryModalProps) {
  const [notes, setNotes] = useState(memory.notes);
  const [savedNotice, setSavedNotice] = useState(false);
  const [newContent, setNewContent] = useState('');
  const [newCategory, setNewCategory] = useState<AssistantMemoryCategory>('preference');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setNotes(memory.notes);
  }, [memory.notes]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const saveNotes = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    setSavedNotice(false);
    try {
      const res = await api.editAssistantMemory({ action: 'save_notes', notes });
      onMemoryUpdated(res.memory);
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const addItem = async () => {
    const content = newContent.trim();
    if (busy || !content) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.editAssistantMemory({
        action: 'add_item',
        category: newCategory,
        content,
      });
      onMemoryUpdated(res.memory);
      setNewContent('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const removeItem = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.editAssistantMemory({ action: 'remove_item', id });
      onMemoryUpdated(res.memory);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="modal-sheet modal-wide memory-modal" role="dialog" aria-label="助理全局记忆">
        <div className="ws-modal-head">
          <div>
            <h2 className="ws-modal-title">
              <BookMarked size={19} aria-hidden="true" />
              助理全局记忆
            </h2>
            <p className="muted ws-modal-sub">
              跨所有会话生效，记录你的偏好、设备分工与工作约定；随时可改可删，不存任何密钥。
            </p>
          </div>
          <button type="button" className="icon-button" aria-label="关闭全局记忆" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        {error && <p className="error-banner" role="alert">{error}</p>}

        <section className="memory-section">
          <div className="memory-section-head">
            <strong>长期说明</strong>
            <span className="muted">{notes.length} / 4000</span>
          </div>
          <textarea
            className="textarea"
            rows={4}
            maxLength={4000}
            aria-label="全局记忆长期说明"
            placeholder="例如：主控机 (Mac) 用于日常开发与评审，工作站 (Windows) 用于 GPU 训练；回答尽量简洁先给结论。"
            value={notes}
            disabled={busy}
            onChange={(e) => setNotes(e.target.value)}
          />
          <div className="row-gap" style={{ justifyContent: 'flex-end', marginTop: 8 }}>
            {savedNotice && (
              <span className="memory-saved">
                <Check size={14} />已保存
              </span>
            )}
            <button
              type="button"
              className="btn primary ws-small-btn"
              disabled={busy}
              onClick={() => void saveNotes()}
            >
              保存说明
            </button>
          </div>
        </section>

        <section className="memory-section">
          <div className="memory-section-head">
            <strong>记忆条目（{memory.items.length} / 60）</strong>
          </div>
          <form
            className="memory-add-row"
            onSubmit={(e) => {
              e.preventDefault();
              void addItem();
            }}
          >
            <select
              className="select"
              aria-label="记忆分类"
              value={newCategory}
              disabled={busy}
              onChange={(e) => setNewCategory(e.target.value as AssistantMemoryCategory)}
            >
              {(Object.keys(categoryLabels) as AssistantMemoryCategory[]).map((k) => (
                <option key={k} value={k}>{categoryLabels[k]}</option>
              ))}
            </select>
            <input
              className="input"
              aria-label="新增记忆内容"
              maxLength={500}
              placeholder="输入一条需要跨会话记住的事实、偏好或约定…"
              value={newContent}
              disabled={busy}
              onChange={(e) => setNewContent(e.target.value)}
            />
            <button
              type="submit"
              className="btn primary ws-small-btn"
              disabled={busy || !newContent.trim()}
            >
              <Plus size={14} />添加
            </button>
          </form>

          {memory.items.length === 0 ? (
            <p className="muted" style={{ fontSize: 13, margin: '10px 0 0' }}>
              暂无记忆条目。可以在上方添加，或在对话回复上点击「记住」一键沉淀。
            </p>
          ) : (
            <ul className="memory-item-list">
              {memory.items.map((item) => {
                const cat = item.category ?? 'fact';
                return (
                  <li key={item.id} className="memory-item-row">
                    <span className={'memory-cat-badge ' + cat}>{categoryLabels[cat]}</span>
                    <span className="memory-item-text">{item.content}</span>
                    <button
                      type="button"
                      className="icon-button memory-del-btn"
                      aria-label={`删除记忆 ${item.content.slice(0, 12)}`}
                      disabled={busy}
                      onClick={() => void removeItem(item.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
