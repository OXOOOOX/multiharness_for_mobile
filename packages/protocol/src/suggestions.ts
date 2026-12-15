import type { AssistantKind } from './jobs.js';

export interface SuggestionRequest {
  assistant: AssistantKind;
  model?: string;
  thinking?: string;
  project: string;
  tasks: { title: string; agent: string; state: string }[];
  branches: { name: string; dirty: boolean }[];
}

export interface SuggestionResponse {
  suggestions: string[];
}
