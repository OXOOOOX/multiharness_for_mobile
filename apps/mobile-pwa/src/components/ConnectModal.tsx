import { useState } from 'react';
import type { HostInfo, PairingCodeResponse } from '@multiharness/protocol';
import { Check, Copy, KeyRound, ShieldOff, X } from 'lucide-react';
import { saveConnectionConfig, type ConnectionConfig, type MultiHarnessApi } from '../lib/api';

interface ConnectModalProps {
  config: ConnectionConfig;
  api?: MultiHarnessApi;
  hosts?: HostInfo[];
  onSave: (cfg: ConnectionConfig) => void;
  onClose: () => void;
}

export function ConnectModal({ config, api, hosts = [], onSave, onClose }: ConnectModalProps) {
  const [hubBaseUrl, setHubBaseUrl] = useState(config.hubBaseUrl);
  const [token, setToken] = useState(config.token);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [statusNote, setStatusNote] = useState('');

  // Web pairing code exchange
  const [pairingCode, setPairingCode] = useState('');
  const [exchanging, setExchanging] = useState(false);

  // Orca worker pairing helper
  const defaultHost = hosts.find((h) => h.mode !== 'hub-only') ?? hosts[0];
  const [workerBindingId, setWorkerBindingId] = useState('');
  const [workerHostId, setWorkerHostId] = useState(defaultHost?.hostId ?? '');
  const [workerCwd, setWorkerCwd] = useState(defaultHost?.nativeCwd ?? '');
  const [workerAllowDrafts, setWorkerAllowDrafts] = useState(true);
  const [workerCode, setWorkerCode] = useState<PairingCodeResponse | null>(null);
  const [issuingWorker, setIssuingWorker] = useState(false);

  const shareUrl = (() => {
    const base = hubBaseUrl.trim() || window.location.origin;
    return token.trim() ? `${base.replace(/\/+$/, '')}/?token=${encodeURIComponent(token.trim())}` : base;
  })();

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError('浏览器无法写入剪贴板，请在安全连接中复制。');
    }
  };

  const handleExchangeCode = async () => {
    if (!api || !pairingCode.trim() || exchanging) return;
    setExchanging(true);
    setError('');
    setStatusNote('');
    try {
      const res = await api.exchangePairingCode(pairingCode.trim());
      const nextCfg: ConnectionConfig = {
        hubBaseUrl: hubBaseUrl.trim().replace(/\/+$/, ''),
        token: res.token ?? token.trim(),
      };
      saveConnectionConfig(nextCfg);
      setToken(nextCfg.token);
      setPairingCode('');
      setStatusNote(`Web 会话已签发，有效期至 ${new Date(res.info.expiresAt).toLocaleString('zh-CN')}`);
      onSave(nextCfg);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExchanging(false);
    }
  };

  const handleIssueWorkerCode = async () => {
    if (!api || issuingWorker) return;
    if (!workerBindingId.trim() || !workerHostId.trim() || !workerCwd.trim()) {
      setError('生成 Worker 配对码需要填写绑定 ID、主机 ID 与项目目录。');
      return;
    }
    setIssuingWorker(true);
    setError('');
    setStatusNote('');
    try {
      const issued = await api.issuePairingCode('orca_worker', {
        bindingId: workerBindingId.trim(),
        hostId: workerHostId.trim(),
        cwd: workerCwd.trim(),
        allowDrafts: workerAllowDrafts,
      });
      setWorkerCode(issued);
      setStatusNote('已生成短期单工作区 Worker 配对码。');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIssuingWorker(false);
    }
  };

  const handleRevokeWorker = async () => {
    if (!api) return;
    setError('');
    setStatusNote('');
    try {
      await api.revokeAuth(workerBindingId.trim() ? { bindingId: workerBindingId.trim() } : { kind: 'orca_worker' });
      setWorkerCode(null);
      setStatusNote('已吊销对应 Worker 凭据。');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const save = () => {
    const url = hubBaseUrl.trim();
    if (url) {
      try {
        const base = new URL(url);
        if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
            base.pathname !== '/' || base.search || base.hash) {
          throw new Error();
        }
      } catch {
        setError('请输入完整的 Hub 地址，例如 http://localhost:4310。');
        return;
      }
    }
    onSave({ hubBaseUrl: url.replace(/\/+$/, ''), token: token.trim() });
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" role="dialog" aria-label="Hub 连接设置" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <div className="card-header">
          <span className="title-sm">Hub 连接设置</span>
          <button className="btn" aria-label="关闭" type="button" onClick={onClose} style={{ minHeight: 34, padding: '4px 10px' }}>
            <X size={15} />
          </button>
        </div>

        <p className="muted" style={{ marginTop: 0 }}>
          使用本机控制台时可留空。连接其他 Hub 时，请填写服务地址和配对令牌，或使用一次性配对码兑换 Web 会话。
        </p>
        {error && <div className="error-banner" role="alert">{error}</div>}
        {statusNote && <p className="badge ok" style={{ marginBottom: 10 }}>{statusNote}</p>}

        <div className="field">
          <label htmlFor="hub-url">Hub 地址</label>
          <input
            id="hub-url"
            autoFocus
            className="input mono"
            placeholder={window.location.origin}
            value={hubBaseUrl}
            onChange={(e) => setHubBaseUrl(e.target.value)}
          />
        </div>

        <div className="field">
          <label htmlFor="hub-token">配对令牌</label>
          <input
            id="hub-token"
            type="password"
            className="input mono"
            placeholder="输入 Hub 的配对令牌"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
        </div>

        {api && (
          <div className="field">
            <label htmlFor="pairing-code-input">使用一次性配对码兑换会话</label>
            <div className="row-gap">
              <input
                id="pairing-code-input"
                className="input mono"
                placeholder="输入 Hub 签发的一次性配对码"
                value={pairingCode}
                onChange={(e) => setPairingCode(e.target.value)}
                style={{ flex: 1 }}
              />
              <button
                className="btn"
                type="button"
                disabled={exchanging || !pairingCode.trim()}
                onClick={() => void handleExchangeCode()}
              >
                <KeyRound size={14} />
                <span>{exchanging ? '兑换中…' : '兑换'}</span>
              </button>
            </div>
          </div>
        )}

        {token.trim() && (
          <div className="field">
            <label>一键配对链接</label>
            <div className="row-gap">
              <input className="input mono" readOnly type="password" value={shareUrl} style={{ flex: 1 }} />
              <button className="btn" type="button" onClick={() => void handleCopy(shareUrl)}>
                {copied ? <Check size={14} color="#34d399" /> : <Copy size={14} />}
                <span>{copied ? '已复制' : '复制'}</span>
              </button>
            </div>
          </div>
        )}

        {api && (
          <details style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
            <summary className="title-sm" style={{ cursor: 'pointer' }}>Orca Worker 配对助手</summary>
            <p className="muted" style={{ marginTop: 6, marginBottom: 10 }}>
              为指定项目绑定签发短期、仅限单工作区的 Worker 配对码（不可访问审批、完整历史或全局快照）。
            </p>
            <div className="field">
              <label>绑定 ID (bindingId)</label>
              <input className="input mono" placeholder="orca_bind_..." value={workerBindingId}
                onChange={(e) => setWorkerBindingId(e.target.value)} />
            </div>
            <div className="grid-2">
              <div className="field">
                <label>目标主机</label>
                <input className="input mono" placeholder="hostId" value={workerHostId}
                  onChange={(e) => setWorkerHostId(e.target.value)} />
              </div>
              <div className="field">
                <label>工作区目录</label>
                <input className="input mono" placeholder="/path/to/repo" value={workerCwd}
                  onChange={(e) => setWorkerCwd(e.target.value)} />
              </div>
            </div>
            <label className="row-gap" style={{ fontSize: 13, marginBottom: 10 }}>
              <input type="checkbox" checked={workerAllowDrafts}
                onChange={(e) => setWorkerAllowDrafts(e.target.checked)} />
              <span>允许该 Worker 创建只读草稿链接（需在 Web 审核）</span>
            </label>
            <div className="row-gap">
              <button className="btn" type="button" disabled={issuingWorker} onClick={() => void handleIssueWorkerCode()}>
                <KeyRound size={14} />
                <span>{issuingWorker ? '生成中…' : '签发 Worker 配对码'}</span>
              </button>
              <button className="btn danger" type="button" onClick={() => void handleRevokeWorker()}>
                <ShieldOff size={14} />
                <span>吊销 Worker 凭据</span>
              </button>
            </div>
            {workerCode && (
              <div className="card" style={{ marginTop: 10, padding: 10 }}>
                <div className="row-gap" style={{ justifyContent: 'space-between' }}>
                  <span className="mono">{workerCode.code}</span>
                  <button className="btn" type="button" onClick={() => void handleCopy(workerCode.code)}>
                    <Copy size={14} />复制
                  </button>
                </div>
                <div className="muted" style={{ marginTop: 4 }}>
                  过期时间：{new Date(workerCode.expiresAt).toLocaleString('zh-CN')}
                </div>
              </div>
            )}
          </details>
        )}

        <div className="row-gap" style={{ justifyContent: 'flex-end', marginTop: 14 }}>
          <button className="btn" type="button" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" type="button" onClick={save}>
            保存并重连
          </button>
        </div>
      </div>
    </div>
  );
}
