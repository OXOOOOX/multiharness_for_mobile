import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import type {
  ApprovalDecision,
  ApprovalRisk,
  DetectedHarness,
  HarnessKind,
  SessionEventPayload,
} from '@multiharness/protocol';

const execFileAsync = promisify(execFile);

export interface AdapterTurnContext {
  sessionId: string;
  hostId: string;
  cwd: string;
  prompt: string;
  model?: string;
  remoteAgentId?: string;
  externalSessionId?: string;
  useWorktree?: boolean;
  requireApprovalBeforeApply?: boolean;
  signal: AbortSignal;
  emit: (event: SessionEventPayload) => void;
  setExternalSessionId: (externalId: string) => void;
  requestApproval: (req: {
    title: string;
    description: string;
    commandOrAction: string;
    risk: ApprovalRisk;
    diffPreview?: string;
  }) => Promise<{ decision: ApprovalDecision; note?: string }>;
}

export interface AdapterTurnResult {
  finalText: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface HarnessAdapter {
  readonly kind: HarnessKind;
  readonly displayName: string;
  detect(): Promise<DetectedHarness>;
  runTurn(ctx: AdapterTurnContext): Promise<AdapterTurnResult>;
  parseOutputLine(line: string): SessionEventPayload[];
}

export async function resolveExecutable(
  candidates: string[],
  envVarName?: string,
): Promise<string | null> {
  if (envVarName && process.env[envVarName]) {
    const custom = process.env[envVarName]!.trim();
    if (custom && fs.existsSync(custom)) {
      return custom;
    }
  }

  const isWin = process.platform === 'win32';
  for (const candidate of candidates) {
    try {
      const locator = isWin ? 'where.exe' : 'which';
      const { stdout } = await execFileAsync(locator, [candidate], {
        timeout: 4000,
        windowsHide: true,
      });
      const lines = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (lines.length === 0) continue;

      if (isWin) {
        const preferred =
          lines.find((p) => /\.(exe|cmd|bat)$/i.test(p)) ||
          lines.find((p) => !/\.ps1$/i.test(p));
        if (preferred) return preferred;
      } else {
        return lines[0];
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export async function readCliVersion(binPath: string, args: string[] = ['--version']): Promise<string | undefined> {
  try {
    const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath);
    const { stdout } = isWinCmd
      ? await execFileAsync('cmd.exe', ['/d', '/s', '/c', binPath, ...args], {
          timeout: 5000,
          windowsHide: true,
        })
      : await execFileAsync(binPath, args, { timeout: 5000, windowsHide: true });
    const firstLine = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return firstLine;
  } catch {
    return undefined;
  }
}

export function spawnCliProcess(
  binPath: string,
  args: string[],
  cwd: string,
): ChildProcess {
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath);
  if (isWinCmd) {
    return spawn('cmd.exe', ['/d', '/s', '/c', binPath, ...args], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: process.env,
    });
  }
  return spawn(binPath, args, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: process.env,
  });
}

export async function runStreamingJsonCli(options: {
  binPath: string;
  args: string[];
  stdinText: string;
  cwd: string;
  signal: AbortSignal;
  onLine: (line: string) => void;
  onStderr?: (text: string) => void;
}): Promise<{ exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawnCliProcess(options.binPath, options.args, options.cwd);
    let stdoutBuffer = '';
    let settled = false;

    const cleanupAbort = () => {
      options.signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (!child.killed) {
        child.kill('SIGTERM');
      }
    };

    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
      let nlIndex = stdoutBuffer.indexOf('\n');
      while (nlIndex !== -1) {
        const line = stdoutBuffer.slice(0, nlIndex).replace(/\r$/, '');
        stdoutBuffer = stdoutBuffer.slice(nlIndex + 1);
        if (line.trim()) {
          options.onLine(line);
        }
        nlIndex = stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (text.trim() && options.onStderr) {
        options.onStderr(text);
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      reject(err);
    });

    child.on('close', (code) => {
      if (stdoutBuffer.trim()) {
        options.onLine(stdoutBuffer.trim());
      }
      if (settled) return;
      settled = true;
      cleanupAbort();
      resolve({ exitCode: code });
    });

    if (child.stdin) {
      child.stdin.write(options.stdinText);
      child.stdin.end();
    }
  });
}
