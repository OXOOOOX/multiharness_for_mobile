import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type DaemonMode = 'hub' | 'hub-only' | 'spoke';

export interface DaemonConfig {
  port: number;
  host: string;
  dataDir: string;
  pwaDir: string;
  token: string;
  noAuth: boolean;
  hostId: string;
  hostName: string;
  hubUrl?: string;
  mode: DaemonMode;
  lanAddresses: string[];
  harnessRemoteUrl?: string;
  harnessRemoteUser?: string;
  harnessRemotePass?: string;
}

export interface PersistedIdentity {
  hostId: string;
  token: string;
}

export function getLanAddresses(): string[] {
  const nets = os.networkInterfaces();
  const result: string[] = [];
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal) {
        result.push(info.address);
      }
    }
  }
  return result;
}

function sanitizeHostId(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return cleaned || 'host';
}

function loadOrCreateIdentity(dataDir: string, hostName: string): PersistedIdentity {
  fs.mkdirSync(dataDir, { recursive: true });
  const cfgFile = path.join(dataDir, 'identity.json');
  if (fs.existsSync(cfgFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) as Partial<PersistedIdentity>;
      if (parsed.hostId && parsed.token) {
        return { hostId: parsed.hostId, token: parsed.token };
      }
    } catch {
      // Regenerate below if corrupted
    }
  }
  const suffix = crypto.randomBytes(2).toString('hex');
  const identity: PersistedIdentity = {
    hostId: `${sanitizeHostId(hostName)}-${suffix}`,
    token: crypto.randomBytes(16).toString('hex'),
  };
  fs.writeFileSync(cfgFile, JSON.stringify(identity, null, 2), 'utf8');
  return identity;
}

export interface ParseConfigOverrides {
  port?: number;
  host?: string;
  dataDir?: string;
  pwaDir?: string;
  token?: string;
  noAuth?: boolean;
  hostId?: string;
  hostName?: string;
  hubUrl?: string;
  mode?: DaemonMode;
  harnessRemoteUrl?: string;
  harnessRemoteUser?: string;
  harnessRemotePass?: string;
}

export function parseDaemonConfig(
  argv: string[] = process.argv.slice(2),
  overrides: ParseConfigOverrides = {},
): DaemonConfig {
  const args = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (!item.startsWith('--')) continue;
    const eq = item.indexOf('=');
    if (eq !== -1) {
      args.set(item.slice(2, eq), item.slice(eq + 1));
    } else {
      const key = item.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args.set(key, next);
        i++;
      } else {
        args.set(key, true);
      }
    }
  }

  const defaultDataDir = path.resolve(
    (args.get('data-dir') as string) ||
      overrides.dataDir ||
      process.env.MULTIHARNESS_DATA_DIR ||
      path.join(process.cwd(), '.multiharness'),
  );
  const hostName =
    (args.get('name') as string) ||
    overrides.hostName ||
    process.env.MULTIHARNESS_HOST_NAME ||
    os.hostname();
  const identity = loadOrCreateIdentity(defaultDataDir, hostName);

  const hubUrl =
    (args.get('hub') as string) ||
    overrides.hubUrl ||
    process.env.MULTIHARNESS_HUB_URL ||
    undefined;

  const rawMode =
    (args.get('mode') as string) ||
    overrides.mode ||
    process.env.MULTIHARNESS_MODE ||
    (hubUrl ? 'spoke' : 'hub');

  const mode: DaemonMode =
    rawMode === 'hub-only' || rawMode === 'spoke' || rawMode === 'hub'
      ? rawMode
      : hubUrl
        ? 'spoke'
        : 'hub';

  const portRaw =
    (args.get('port') as string) ||
    (overrides.port !== undefined ? String(overrides.port) : undefined) ||
    process.env.PORT ||
    '4310';
  const port = Number.parseInt(portRaw, 10);

  const defaultPwaDir = path.resolve(
    (args.get('pwa-dir') as string) ||
      overrides.pwaDir ||
      process.env.MULTIHARNESS_PWA_DIR ||
      path.resolve(import.meta.dirname, '../../../apps/mobile-pwa/dist'),
  );

  const token =
    (args.get('token') as string) ||
    overrides.token ||
    process.env.MULTIHARNESS_TOKEN ||
    identity.token;

  const noAuth = Boolean(
    args.get('no-auth') || overrides.noAuth || process.env.MULTIHARNESS_NO_AUTH === '1',
  );

  const harnessRemoteUrl =
    (args.get('harness-remote') as string) ||
    overrides.harnessRemoteUrl ||
    process.env.HARNESS_REMOTE_URL ||
    undefined;

  const harnessRemoteUser =
    (args.get('hr-user') as string) ||
    overrides.harnessRemoteUser ||
    process.env.HARNESS_REMOTE_USER ||
    'harness';

  const harnessRemotePass =
    (args.get('hr-pass') as string) ||
    overrides.harnessRemotePass ||
    process.env.HARNESS_REMOTE_PASS ||
    undefined;

  return {
    port: Number.isFinite(port) ? port : 4310,
    host: (args.get('host') as string) || overrides.host || process.env.HOST || '0.0.0.0',
    dataDir: defaultDataDir,
    pwaDir: defaultPwaDir,
    token,
    noAuth,
    hostId: overrides.hostId || (args.get('host-id') as string) || identity.hostId,
    hostName,
    hubUrl,
    mode,
    lanAddresses: getLanAddresses(),
    harnessRemoteUrl,
    harnessRemoteUser,
    harnessRemotePass,
  };
}
