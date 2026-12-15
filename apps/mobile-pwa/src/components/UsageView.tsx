import { HARNESS_LABELS, type HostInfo, type UsageAggregate } from '@multiharness/protocol';
import { BarChart3, HardDrive } from 'lucide-react';

interface UsageViewProps {
  usage: UsageAggregate;
  hosts: HostInfo[];
}

export function UsageView({ usage, hosts }: UsageViewProps) {
  const hostName = (hostId: string) => hosts.find((h) => h.hostId === hostId)?.name || hostId;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="card">
        <div className="card-header">
          <span className="title-sm">
            <BarChart3 size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            全网 Token 账本总览
          </span>
        </div>
        <div className="grid-2">
          <div style={{ padding: 10, borderRadius: 10, background: 'var(--bg-elev)' }}>
            <div className="muted">总 Token 消耗</div>
            <div style={{ fontSize: 22, fontWeight: 700, color: 'var(--accent)' }}>
              {usage.totals.totalTokens.toLocaleString()}
            </div>
          </div>
          <div style={{ padding: 10, borderRadius: 10, background: 'var(--bg-elev)' }}>
            <div className="muted">累计计费会话</div>
            <div style={{ fontSize: 22, fontWeight: 700, color: 'var(--ok)' }}>
              {usage.totals.sessionCount}
            </div>
          </div>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="title-sm" style={{ marginBottom: 8 }}>按 Harness 统计</div>
          {usage.byHarness.length === 0 ? (
            <div className="muted">暂无 Token 统计记录。</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {usage.byHarness.map((row) => (
                <div key={row.harness} className="row-gap" style={{ justifyContent: 'space-between', padding: 8, borderRadius: 8, background: 'var(--bg-elev)' }}>
                  <div>
                    <div style={{ fontWeight: 600 }}>{HARNESS_LABELS[row.harness] ?? row.harness}</div>
                    <div className="muted">
                      输入 {row.promptTokens.toLocaleString()} / 输出 {row.completionTokens.toLocaleString()} · {row.sessionCount} 会话
                    </div>
                  </div>
                  <span className="badge accent">{row.totalTokens.toLocaleString()} tok</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="card">
          <div className="title-sm" style={{ marginBottom: 8 }}>按设备统计</div>
          {usage.byHost.length === 0 ? (
            <div className="muted">暂无设备维度 Token 记录。</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {usage.byHost.map((row) => (
                <div key={row.hostId} className="row-gap" style={{ justifyContent: 'space-between', padding: 8, borderRadius: 8, background: 'var(--bg-elev)' }}>
                  <div>
                    <div style={{ fontWeight: 600 }}>{hostName(row.hostId)}</div>
                    <div className="muted">
                      输入 {row.promptTokens.toLocaleString()} / 输出 {row.completionTokens.toLocaleString()} · {row.sessionCount} 会话
                    </div>
                  </div>
                  <span className="badge accent">{row.totalTokens.toLocaleString()} tok</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="card">
        <div className="title-sm" style={{ marginBottom: 8 }}>
          <HardDrive size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />
          主机与适配状态 ({hosts.length})
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {hosts.map((host) => (
            <div key={host.hostId} style={{ padding: 10, borderRadius: 10, background: 'var(--bg-elev)', border: '1px solid var(--border)' }}>
              <div className="card-header" style={{ marginBottom: 4 }}>
                <span style={{ fontWeight: 600 }}>{host.name}</span>
                <span className={`badge ${host.online ? 'ok' : 'danger'}`}>
                  {host.mode} · {host.online ? '在线' : '离线'}
                </span>
              </div>
              <div className="muted mono" style={{ marginBottom: 6 }}>
                {host.hostId} · {host.platform}/{host.arch}
              </div>
              <div className="row-gap">
                {host.harnesses.map((h) => (
                  <span key={h.kind} className={`badge ${h.available ? 'ok' : 'neutral'}`}>
                    {h.kind}: {h.available ? h.version || 'ready' : 'missing'}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
