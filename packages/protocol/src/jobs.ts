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

export const DEFAULT_ASSISTANT_PROFILE_ID = 'default';
export type AssistantProfileIcon = 'sparkles' | 'code' | 'compass' | 'layers' | 'bot' | 'flask';

export interface AssistantProfile {
  id: string;
  name: string;
  role?: string;
  icon?: AssistantProfileIcon;
  systemPrompt?: string;
  defaultHarness?: AssistantKind;
  defaultModel?: string;
  defaultThinking?: string;
  defaultMode?: AgentMode;
  defaultProjectIds?: string[];
  maxParallelSubagents?: number;
  /** Extension hook for Phase B multimodal/tool plugins (e.g. 'local_asr'). */
  enabledTools?: string[];
  isDefault?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type EditAssistantProfileInput =
  | {
      action: 'save';
      id?: string;
      name: string;
      role?: string;
      icon?: AssistantProfileIcon;
      systemPrompt?: string;
      defaultHarness?: AssistantKind;
      defaultModel?: string;
      defaultThinking?: string;
      defaultMode?: AgentMode;
      defaultProjectIds?: string[];
      maxParallelSubagents?: number;
      enabledTools?: string[];
    }
  | { action: 'delete'; id: string };

export type EditAssistantMemoryInput =
  | { action: 'save_notes'; notes: string; scope?: string }
  | { action: 'add_item'; content: string; category?: AssistantMemoryCategory; scope?: string }
  | { action: 'remove_item'; id: string; scope?: string };

export interface SwarmSubtaskPlan {
  subtaskId: string;
  label: string;
  hostId: string;
  harness: AssistantKind;
  prompt: string;
  mode?: 'native' | 'background';
  cwd?: string;
  projectGroupId?: string;
  externalSessionId?: string;
  accessMode?: ProjectAccessMode;
}

export type SwarmSubtaskStatus =
  | 'pending'
  | 'dispatching'
  | 'running'
  | 'reconnecting'
  | 'completed'
  | 'failed'
  | 'interrupted';

export interface SwarmSubtaskState {
  subtaskId: string;
  executionId: string;
  label: string;
  plan: Extract<AssistantPlan, { kind: 'agent' }>;
  status: SwarmSubtaskStatus;
  result?: JobResult;
  error?: string;
  updatedAt: string;
}

export type AssistantPlan =
  | { kind: 'reply'; message: string }
  | { kind: 'train-smoke'; hostId: string; message: string }
  | { kind: 'agent'; hostId: string; harness: AssistantKind; prompt: string; message: string;
      mode?: 'native' | 'background'; cwd?: string; projectGroupId?: string;
      externalSessionId?: string; accessMode?: ProjectAccessMode }
  | { kind: 'swarm'; message: string; subtasks: SwarmSubtaskPlan[]; synthesize?: boolean };

export interface SubmitJobInput {
  requestId: string;
  threadId?: string;
  profileId?: string;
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
  profileId?: string;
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
  subtasks?: SwarmSubtaskState[];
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

export type SingleDispatchPlan = Exclude<AssistantPlan, { kind: 'reply' | 'swarm' }>;

// The worker only receives its approved step, never the rest of the conversation.
export interface JobDispatch {
  id: string;
  plan: SingleDispatchPlan;
}

export interface JobExecution extends JobDispatch {
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  result?: JobResult;
  error?: string;
}
