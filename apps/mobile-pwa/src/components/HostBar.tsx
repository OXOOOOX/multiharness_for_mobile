import { useState } from 'react';
import type {
  ExternalVisibility,
  HostInfo,
  SessionSummary,
  SourceAvailability,
  SourceCapabilityProfile,
} from '@multiharness/protocol';
import { AgentIcon } from './AgentIcon';
import {
  ChartNoAxesColumn,
  Laptop,
  MessageCircle,
  Monitor,
  MonitorSmartphone,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';

export const navigation = {
  assistant: { label: '助理', icon: Sparkles },
  sessions: { label: '直接会话', icon: MessageCircle },
  approvals: { label: '审批中心', icon: ShieldCheck },
  collab: { label: '多机协同', icon: MonitorSmartphone },
  usage: { label: '用量统计', icon: ChartNoAxesColumn },
};

export type TabKey = keyof typeof navigation;

const connections = {
  connecting: '连接中',
  connected: '已连接',
  disconnected: '已断开，正在重连',
  unauthorized: '需要配对',
};

const availabilityLabel: Record<SourceAvailability, string> = {
  ready: '可用',
  not_installed: '未安装',
  not_logged_in: '未登录',
  unauthorized: '未授权',
  offline: '离线',
  unsupported_protocol: '协议不支持',
  unverified: '待验证',
};

const visibilityLabel: Record<ExternalVisibility, string> = {
  verified_visible: '原端可见',
  unverified: '未验证',
  isolated_verified: '已验证隔离',
  may_leave_trace: '可能留痕',
  not_applicable: '不适用',
};

const featureLabels: Record<string, string> = {
  orcaReadOnly: 'Orca 只读',
  nativeObserve: '原生监看',
  orcaPlugin: 'Orca 插件',
  orcaDrafts: 'Orca 草稿',
  orcaDirectSend: 'Orca 直发',
  desktopUserSession: 'Web 会话鉴权',
};

function detectedModels(h: HostInfo['harnesses'][number]) {
  const models = h.assistantModels;
  if (!h.available) return h.note;
  if (!models?.length) return h.defaultModel || h.note;
  const offline = models.filter(model => model.available === false).length;
  return '自动探测到 ' + models.length + ' 个模型' + (offline ? ' · ' + offline + ' 个离线' : '');
}

export function platformLabel(platform: string) {
  if (platform === 'win32') return 'Windows';
  if (platform === 'darwin') return 'macOS';
  if (platform === 'linux') return 'Linux';
  return platform;
}

interface HostBarProps {
  wsStatus: keyof typeof connections;
  hosts: HostInfo[];
  tab: TabKey;
  onTab: (tab: TabKey) => void;
  pending: number;
  onSelectHost: (hostId: string) => void;
  onOpenConnect: () => void;
  children: React.ReactNode;
}

export function HostBar({
  wsStatus,
  hosts,
  tab,
  onTab,
  pending,
  onSelectHost,
  onOpenConnect,
  children,
}: HostBarProps) {
  return (
    <aside className="sidebar" aria-label="控制台导航">
      <div className="brand"><img src="/icon.svg" width="34" height="34" alt="" />MultiHarness</div>
      <div className="sidebar-scroll">
        <nav className="nav-list">
          {(Object.keys(navigation) as TabKey[]).map((key) => {
            const { icon: Icon, label } = navigation[key];
            return (
              <button key={key} aria-current={tab === key ? 'page' : undefined} onClick={() => onTab(key)}>
                <Icon size={19} />{label}
                {key === 'approvals' && pending > 0 && <span className="nav-badge">{pending}</span>}
              </button>
            );
          })}
        </nav>
        <section className="rail-group">
          <h2>设备</h2>
          {!hosts.length && <p className="rail-note">等待设备连接</p>}
          {hosts.map((host) => {
            const Icon = host.platform === 'darwin' ? Laptop : Monitor;
            return (
              <button className="device" key={host.hostId} onClick={() => onSelectHost(host.hostId)}>
                <Icon size={23} />
                <span className="device-label">
                  <strong title={host.name}>{host.name}</strong>
                  <small>
                    {host.mode === 'hub-only' ? '中继 · ' : host.mode === 'hub' ? '主控 · ' : ''}
                    {platformLabel(host.platform)}
                    {host.mode === 'spoke' && (host.connection === 'tunnel'
                      ? ' · 端口映射'
                      : ' · 局域网直连' + (host.addresses[0] ? ` (${host.addresses[0]})` : ''))}
                  </small>
                </span>
                <span className={'dot ' + (host.online && wsStatus === 'connected' ? 'ok' : '')}
                  role="img" aria-label={host.online && wsStatus === 'connected' ? '在线' : '离线'} />
              </button>
            );
          })}
        </section>
        {children}
      </div>
      <button className="hub-settings" onClick={onOpenConnect} title="Hub 连接设置">
        <span className={'dot ' + wsStatus} />Hub {connections[wsStatus]}<Settings size={18} />
      </button>
    </aside>
  );
}

interface HostDetailProps {
  host: HostInfo;
  sessions: SessionSummary[];
  capabilities?: SourceCapabilityProfile[];
  features?: Record<string, boolean>;
  onProbeCapabilities?: (hostId: string) => Promise<void>;
  onCheckNetwork?: (hostId: string) => Promise<{
    ok: boolean;
    proxySummary: string;
    checkedAt: string;
    targets: Array<{ name: string; ok: boolean; status?: number; latencyMs: number; error?: string }>;
  }>;
  onSessions: () => void;
  onClose: () => void;
}

export function HostDetail({
  host,
  sessions,
  capabilities,
  features,
  onProbeCapabilities,
  onCheckNetwork,
  onSessions,
  onClose,
}: HostDetailProps) {
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState('');
  const [checkingNet, setCheckingNet] = useState(false);
  const [netResult, setNetResult] = useState<{
    ok: boolean;
    proxySummary: string;
    checkedAt: string;
    targets: Array<{ name: string; ok: boolean; status?: number; latencyMs: number; error?: string }>;
  } | null>(null);
  const [netError, setNetError] = useState('');
  const hardware = host.hardware;
  const running = sessions.filter((s) => s.hostId === host.hostId && s.status === 'running');
  const profiles = capabilities?.length
    ? capabilities.filter((c) => c.hostId === host.hostId)
    : (host.capabilities ?? []);

  const handleProbe = async () => {
    if (!onProbeCapabilities || probing) return;
    setProbing(true);
    setProbeError('');
    try {
      await onProbeCapabilities(host.hostId);
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : String(err));
    } finally {
      setProbing(false);
    }
  };

  const handleCheckNetwork = async () => {
    if (!onCheckNetwork || checkingNet) return;
    setCheckingNet(true);
    setNetError('');
    try {
      setNetResult(await onCheckNetwork(host.hostId));
    } catch (err) {
      setNetError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingNet(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <section className="modal-sheet modal-wide" role="dialog" aria-modal="true" aria-label="设备详情"
        onClick={(e) => e.stopPropagation()}>
        <header className="card-header">
          <h2>{host.name}</h2>
          <button className="icon-button" aria-label="关闭" onClick={onClose} autoFocus><X size={18} /></button>
        </header>
        <dl className="properties">
          <dt>设备状态</dt><dd>{host.online ? '在线' : '离线'}</dd>
          <dt>操作系统</dt><dd>{platformLabel(host.platform)} · {host.arch}</dd>
          <dt>主机 ID</dt><dd className="mono">{host.hostId}</dd>
          {host.mode === 'spoke' && (
            <>
              <dt>连接方式</dt>
              <dd>
                {host.connection === 'tunnel'
                  ? '端口映射（隧道）'
                  : '局域网直连' + (host.addresses[0] ? `（${host.addresses[0]}）` : '')}
              </dd>
            </>
          )}
          {host.addresses.length > 0 && <><dt>网络地址</dt><dd>{host.addresses.join('、')}</dd></>}
          {host.lastConnectionChangeReason && (
            <>
              <dt>最近连接变化</dt>
              <dd>
                {host.lastConnectionChangeReason}
                {host.lastConnectionChangeAt
                  ? ` · ${new Date(host.lastConnectionChangeAt).toLocaleTimeString('zh-CN')}`
                  : ''}
              </dd>
            </>
          )}
          <dt>出网代理</dt>
          <dd>
            <div className="row-gap" style={{ flexWrap: 'wrap' }}>
              <span>{netResult?.proxySummary || host.proxySummary || '直连'}</span>
              {onCheckNetwork && (
                <button
                  type="button"
                  className="btn ws-small-btn"
                  disabled={!host.online || checkingNet}
                  onClick={() => void handleCheckNetwork()}
                >
                  <RefreshCw size={12} className={checkingNet ? 'spin' : ''} />
                  <span>{checkingNet ? '检测中…' : '检测外网连通性'}</span>
                </button>
              )}
            </div>
            {netError && <div className="muted" style={{ color: 'var(--danger)', marginTop: 4 }}>{netError}</div>}
            {netResult && (
              <div className="row-gap" style={{ marginTop: 6, flexWrap: 'wrap' }}>
                {netResult.targets.map((t) => (
                  <span
                    key={t.name}
                    className={'badge ' + (t.ok ? 'ok' : 'warn')}
                    title={t.error || (t.status ? `HTTP ${t.status}` : undefined)}
                  >
                    {t.name}: {t.ok ? `通 ${t.latencyMs}ms` : (t.error || '失败')}
                  </span>
                ))}
              </div>
            )}
          </dd>
          {hardware && <>
            <dt>处理器</dt><dd>{hardware.cpu} · {hardware.cores} 核</dd>
            <dt>内存</dt><dd>{(hardware.memoryBytes / 1024 ** 3).toFixed(1)} GiB</dd>
            <dt>图形处理器 / GPU</dt><dd>{hardware.gpus.join('、') || 'CPU 仅可用 / 未检测到 GPU'}</dd>
          </>}
          <dt>计算任务</dt><dd>{host.jobs?.join('、') || '未登记'}</dd>
          <dt>运行中会话</dt><dd>{running.length}</dd>
        </dl>

        <h3>Agent</h3>
        {host.harnesses.map((h) => (
          <div key={h.kind} className="harness-line">
            <AgentIcon harness={h.kind} model={h.defaultModel} size={22} />
            <div>
              <strong>{h.displayName}</strong>{h.acp && <span className="badge accent acp-label">ACP</span>}
              <div className="muted">{detectedModels(h)}</div>
            </div>
            <span className={'badge ' + (h.available ? 'ok' : 'neutral')}>{h.available ? '可用' : '未就绪'}</span>
          </div>
        ))}

        <div className="card-header" style={{ marginTop: 14, marginBottom: 8 }}>
          <h3 style={{ margin: 0 }}>来源能力矩阵 ({profiles.length})</h3>
          {onProbeCapabilities && (
            <button className="btn" type="button" disabled={!host.online || probing} onClick={() => void handleProbe()}>
              <RefreshCw size={14} className={probing ? 'spin' : ''} />
              <span>{probing ? '探测中…' : '重新探测能力'}</span>
            </button>
          )}
        </div>
        {probeError && <p className="error-banner" role="alert">{probeError}</p>}
        {profiles.length > 0 ? (
          <div className="capability-table-wrap">
            <table className="capability-table">
              <thead>
                <tr>
                  <th>来源 / 账号</th>
                  <th>发现</th>
                  <th>回放</th>
                  <th>跟随</th>
                  <th>继续</th>
                  <th>交还</th>
                  <th>定位</th>
                  <th>原端可见</th>
                  <th>隔离</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {profiles.map((p) => (
                  <tr key={p.scopeKey}>
                    <td>
                      <div className="row-gap">
                        <AgentIcon harness={p.sourceKind} size={15} />
                        <span className="mono">{p.sourceKind}</span>
                      </div>
                      <small className="muted">{p.accountScope || 'default'}{p.version ? ` · v${p.version}` : ''}</small>
                    </td>
                    <td>{p.canDiscover ? '✓' : '—'}</td>
                    <td>{p.canReadReplay ? '✓' : '—'}</td>
                    <td>{p.canFollowReadonly ? '✓' : '—'}</td>
                    <td>{p.canContinueSameThread ? '✓' : '—'}</td>
                    <td>{p.canReleaseHandoff ? '✓' : '—'}</td>
                    <td>{p.canLocateExact ? '✓' : '—'}</td>
                    <td><span className="badge">{visibilityLabel[p.nativeVisibility]}</span></td>
                    <td><span className="badge">{visibilityLabel[p.backgroundHistoryIsolation]}</span></td>
                    <td>
                      <span className={'badge ' + (p.availability === 'ready' ? 'ok' : 'warn')} title={p.failureReason}>
                        {availabilityLabel[p.availability]}
                      </span>
                      {p.failureReason && <div className="muted" style={{ fontSize: 11 }}>{p.failureReason}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">尚未采集该设备的细分来源能力画像。</p>
        )}

        {features && Object.keys(features).length > 0 && (
          <div style={{ marginTop: 14 }}>
            <h3 style={{ marginBottom: 8 }}>功能开关摘要</h3>
            <div className="row-gap">
              {Object.entries(features).map(([key, enabled]) => (
                <span key={key} className={'badge ' + (enabled ? 'ok' : 'neutral')}>
                  {featureLabels[key] ?? key}: {enabled ? '开启' : '关闭'}
                </span>
              ))}
            </div>
          </div>
        )}

        <button className="btn primary view-sessions" onClick={onSessions}>查看此设备的直接会话</button>
      </section>
    </div>
  );
}
