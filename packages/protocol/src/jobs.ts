import type { ProjectAccessMode } from './projectGroups.js';

export type AssistantKind = 'codex' | 'gemini' | 'deepseek' | 'antigravity';
export type AgentMode = 'auto' | 'native' | 'background';

export interface ReferencedSessionRef {
  hostId: string;
  harness: AssistantKind;
  cwd: string;
  externalSessionId: string;
  title?: string;
}

export type AssistantMemoryCategory = 'preference' | 'device' | 'workflow' | 'fact';

export interface AssistantMemoryItem {
  id: string;
  content: string;
  category?: AssistantMemoryCategory;
  updatedAt: string;
}

export interface AssistantMemoryState {
  notes: string;
  items: AssistantMemoryItem[];
  updatedAt: string;
}

export type EditAssistantMemoryInput =
  | { action: 'save_notes'; notes: string }
  | { action: 'add_item'; content: string; category?: AssistantMemoryCategory }
  | { action: 'remove_item'; id: string };

export type AssistantPlan =
  | { kind: 'reply'; message: string }
  | { kind: 'train-smoke'; hostId: string; message: string }
  | { kind: 'agent'; hostId: string; harness: AssistantKind; prompt: string; message: string;
      mode?: 'native' | 'background'; cwd?: string; projectGroupId?: string;
      externalSessionId?: string; accessMode?: ProjectAccessMode };

export interface SubmitJobInput {
  requestId: string;
  threadId?: string;
  goal: string;
  assistant: AssistantKind;
  /** Overrides for the hub planner only. Absent values keep the CLI defaults. */
  model?: string;
  thinking?: string;
  mode?: AgentMode;
  strictNoTrace?: boolean;
  cwd?: string;
  projectGroupId?: string;
  attachedProjectIds?: string[];
  referencedSessions?: ReferencedSessionRef[];
  continueSession?: ReferencedSessionRef;
}

export interface ForkAssistantThreadInput {
  sourceThreadId: string;
  upToJobId?: string;
  beforeJobId?: string;
  branchLabel?: string;
  goal?: string;
  assistant?: AssistantKind;
  model?: string;
  thinking?: string;
  mode?: AgentMode;
  strictNoTrace?: boolean;
  cwd?: string;
  projectGroupId?: string;
  attachedProjectIds?: string[];
  referencedSessions?: ReferencedSessionRef[];
  continueSession?: ReferencedSessionRef;
  requestId?: string;
}

export interface RewindAssistantThreadInput {
  threadId: string;
  upToJobId?: string;
  beforeJobId?: string;
}

export interface JobResult {
  hostId: string;
  hostName: string;
  platform: string;
  elapsedMs: number;
  exitCode: number;
  epochs?: number;
  lossBefore?: number;
  lossAfter?: number;
  output?: string;
  sessionId?: string;
}

export type JobStatus = 'planning' | 'awaiting_approval' | 'dispatching' | 'running'
  | 'reconnecting' | 'completed' | 'denied' | 'failed' | 'interrupted';

export interface AssistantJob extends SubmitJobInput {
  id: string;
  threadId: string;
  status: JobStatus;
  plan?: AssistantPlan;
  approvalId?: string;
  result?: JobResult;
  summary?: string;
  error?: string;
  parentThreadId?: string;
  forkedFromJobId?: string;
  branchLabel?: string;
  logs: { at: string; message: string }[];
  createdAt: string;
  updatedAt: string;
}

// The worker only receives its approved step, never the rest of the conversation.
export interface JobDispatch {
  id: string;
  plan: Exclude<AssistantPlan, { kind: 'reply' }>;
}

export interface JobExecution extends JobDispatch {
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  result?: JobResult;
  error?: string;
}
