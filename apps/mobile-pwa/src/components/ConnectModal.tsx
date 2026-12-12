import { useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import type { ConnectionConfig } from '../lib/api';

interface ConnectModalProps {
  config: ConnectionConfig;
  onSave: (cfg: ConnectionConfig) => void;
  onClose: () => void;
}

export function ConnectModal({ config, onSave, onClose }: ConnectModalProps) {
  const [hubBaseUrl, setHubBaseUrl] = useState(config.hubBaseUrl);
  const [token, setToken] = useState(config.token);
  const [copied, setCopied] = useState(false);

  const shareUrl = (() => {
    const base = hubBaseUrl.trim() || window.location.origin;
    return token.trim() ? `${base.replace(/\/+$/, '')}/?token=${encodeURIComponent(token.trim())}` : base;
  })();

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may require HTTPS
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="card-header">
          <span className="title-sm">Hub 连接与手机配对</span>
          <button className="btn" type="button" onClick={onClose} style={{ minHeight: 34, padding: '4px 10px' }}>
            <X size={15} />
          </button>
        </div>

        <p className="muted" style={{ marginTop: 0 }}>
          如果手机直接打开 Hub 托管的页面，Hub 地址留空即可；若从独立域名或本地 Vite 访问公网 VPS 中继，请填写 Hub 地址（如 <span className="mono">https://hub.example.com</span>）。
        </p>

        <div className="field">
          <label>Hub 地址（可选，留空表示当前来源）</label>
          <input
            className="input mono"
            placeholder="https://your-vps-hub.example.com"
            value={hubBaseUrl}
            onChange={(e) => setHubBaseUrl(e.target.value)}
          />
        </div>

        <div className="field">
          <label>配对 Token</label>
          <input
            className="input mono"
            placeholder="粘贴 Daemon 启动时输出的 Token"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
        </div>

        <div className="field">
          <label>一键配对链接</label>
          <div className="row-gap">
            <input className="input mono" readOnly value={shareUrl} style={{ flex: 1 }} />
            <button className="btn" type="button" onClick={() => void handleCopy()}>
              {copied ? <Check size={14} color="#34d399" /> : <Copy size={14} />}
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
          </div>
        </div>

        <div className="row-gap" style={{ justifyContent: 'flex-end', marginTop: 14 }}>
          <button className="btn" type="button" onClick={onClose}>
            取消
          </button>
          <button
            className="btn primary"
            type="button"
            onClick={() => {
              onSave({ hubBaseUrl, token });
              onClose();
            }}
          >
            保存并重连
          </button>
        </div>
      </div>
    </div>
  );
}
