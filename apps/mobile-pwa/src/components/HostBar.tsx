import type { HostInfo } from '@multiharness/protocol';
import { Cpu, Link2, Server, Wifi, WifiOff } from 'lucide-react';

interface HostBarProps {
  wsStatus: 'connecting' | 'connected' | 'disconnected' | 'unauthorized';
  hosts: HostInfo[];
  selectedHostId: string;
  onSelectHost: (hostId: string) => void;
  onOpenConnect: () => void;
}

export function HostBar({
  wsStatus,
  hosts,
  selectedHostId,
  onSelectHost,
  onOpenConnect,
}: HostBarProps) {
  const onlineCount = hosts.filter((h) => h.online).length;
  const dotClass =
    wsStatus === 'connected'
      ? 'dot ok'
      : wsStatus === 'connecting'
        ? 'dot warn pulse'
        : 'dot danger';

  const statusText =
    wsStatus === 'connected'
      ? `已互联 · ${onlineCount}/${hosts.length} 主机`
      : wsStatus === 'connecting'
        ? '连接中...'
        : wsStatus === 'unauthorized'
          ? '需要配对 Token'
          : '已断开（重连中）';

  return (
    <header className="hud-header">
      <div className="hud-top-row">
        <div className="brand">
          <Cpu size={18} color="#38bdf8" />
          <span>MultiHarness HUD</span>
        </div>
        <button className="conn-pill" onClick={onOpenConnect} type="button">
          <span className={dotClass} />
          {wsStatus === 'connected' ? <Wifi size={13} /> : <WifiOff size={13} />}
          <span>{statusText}</span>
          <Link2 size={13} color="#94a3b8" />
        </button>
      </div>

      <div className="host-strip">
        <button
          type="button"
          className={`host-chip ${selectedHostId === 'all' ? 'active' : ''}`}
          onClick={() => onSelectHost('all')}
        >
          <Server size={12} />
          <span>全部主机 ({hosts.length})</span>
        </button>

        {hosts.map((host) => {
          const readyCount = host.harnesses.filter((h) => h.available).length;
          const isRelay = host.mode === 'hub-only';
          return (
            <button
              key={host.hostId}
              type="button"
              className={`host-chip ${selectedHostId === host.hostId ? 'active' : ''}`}
              onClick={() => onSelectHost(host.hostId)}
            >
              <span className={`dot ${host.online ? 'ok' : 'danger'}`} />
              <span>{host.name}</span>
              <span className="muted">
                {isRelay ? '中继Hub' : `${readyCount}工具`}
              </span>
            </button>
          );
        })}
      </div>
    </header>
  );
}
