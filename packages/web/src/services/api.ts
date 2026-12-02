import type { Project, Task, GlobalConfig, Agent, Runner } from '../types';
import { getApiToken, clearApiToken } from './auth';

const APP_BASE = import.meta.env.BASE_URL.replace(/\/$/, '');
const API_BASE = `${APP_BASE || ''}/api`;

const MAX_RETRIES = 3;
const INITIAL_RETRY_DELAY = 1000; // 1s

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isRetryable(status: number): boolean {
  return status >= 500 && status < 600;
}

async function request<T>(url: string, options?: RequestInit, maxRetries = MAX_RETRIES): Promise<T> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      const delay = INITIAL_RETRY_DELAY * Math.pow(2, attempt - 1);
      await sleep(delay);
    }

    let response: Response;
    try {
      const token = getApiToken();
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      response = await fetch(`${API_BASE}${url}`, {
        headers: {
          ...headers,
          ...options?.headers,
        },
        ...options,
      });
    } catch (fetchErr) {
      lastError = fetchErr instanceof Error ? fetchErr : new Error(String(fetchErr));
      // Network errors are retryable
      if (attempt < maxRetries) continue;
      throw lastError;
    }

    if (response.ok) {
      if (response.status === 204) {
        return undefined as T;
      }
      return response.json();
    }

    const error = await response.json().catch(() => ({ message: response.statusText }));
    lastError = new Error(error.message || error.error || 'Request failed');

    // Auth failure — clear token and reload to show login page
    if (response.status === 401 || response.status === 403) {
      clearApiToken();
      window.location.reload();
      throw lastError;
    }

    if (isRetryable(response.status) && attempt < maxRetries) {
      continue;
    }

    throw lastError;
  }

  throw lastError || new Error('Request failed after retries');
}

// Projects
export async function getProjects(): Promise<Project[]> {
  return request('/projects');
}

export async function getProject(id: string): Promise<Project> {
  return request(`/projects/${id}`);
}

export async function createProject(data: Omit<Project, 'id' | 'createdAt' | 'taskCount' | 'runningCount'>): Promise<Project> {
  return request<Project>('/projects', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function updateProject(id: string, data: Partial<Project>): Promise<Project> {
  return request(`/projects/${id}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function deleteProject(id: string): Promise<void> {
  return request(`/projects/${id}`, {
    method: 'DELETE',
  });
}

// Agents
export async function getAgents(): Promise<Agent[]> {
  return request('/agents');
}

export async function getOnlineAgents(): Promise<Agent[]> {
  return request('/agents/online');
}

export interface RunnerModelsResponse {
  runner: Runner;
  models: string[];
  modelOptions: Array<{
    id: string;
    efforts?: string[];
    defaultEffort?: string;
  }>;
  available: boolean;
  source?: 'agent';
  message?: string;
}

export async function getRunnerModels(agentId: string, runner: Runner): Promise<RunnerModelsResponse> {
  const params = new URLSearchParams({ runner });
  return request(`/agents/${agentId}/models?${params.toString()}`);
}

// Tasks
export async function getTasks(projectId: string): Promise<Task[]> {
  return request(`/projects/${projectId}/tasks`);
}

export async function getTask(taskId: number): Promise<Task> {
  return request(`/tasks/${taskId}`);
}

export async function createTask(projectId: string, data: {
  prompt: string;
  isPlanMode: boolean;
  runner?: Runner;
  model?: string;
  reasoningEffort?: string;
  dependsOn?: number;
  images?: string[];
}): Promise<Task> {
  return request(`/projects/${projectId}/tasks`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function updateTask(taskId: number, data: Partial<Task>): Promise<Task> {
  return request(`/tasks/${taskId}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function cancelTask(taskId: number): Promise<Task> {
  return request(`/tasks/${taskId}/cancel`, {
    method: 'POST',
  });
}

export async function retryTask(taskId: number): Promise<Task> {
  return request(`/tasks/${taskId}/retry`, {
    method: 'POST',
  });
}

export async function continueTask(
  taskId: number,
  prompt: string,
  images?: string[],
  runner?: Runner,
  model?: string,
  reasoningEffort?: string,
): Promise<Task> {
  return request(`/tasks/${taskId}/continue`, {
    method: 'POST',
    body: JSON.stringify({ prompt, images, runner, model, reasoningEffort }),
  });
}

export interface QueuedFollowUp {
  id: number;
  prompt: string;
  imageCount: number;
  runner?: Runner;
  model?: string;
  reasoningEffort?: string;
}

export async function getTaskFollowUps(
  taskId: number
): Promise<{ queueSize: number; items: QueuedFollowUp[] }> {
  return request(`/tasks/${taskId}/followups`);
}

export async function flushTaskFollowUps(taskId: number): Promise<{ dispatched?: number }> {
  return request(`/tasks/${taskId}/followups/flush`, { method: 'POST' });
}

export async function discardTaskFollowUps(taskId: number): Promise<{ discarded: number }> {
  return request(`/tasks/${taskId}/followups`, { method: 'DELETE' });
}

export interface AttachmentMeta {
  id: number;
  position: number;
  mimeType: string;
  byteSize: number;
  /** Set for non-image files. */
  fileName?: string;
}

export interface TaskAttachments {
  initial: AttachmentMeta[];
  byLogId: Record<string, AttachmentMeta[]>;
}

export async function getTaskAttachments(taskId: number): Promise<TaskAttachments> {
  return request(`/tasks/${taskId}/attachments`);
}

/**
 * Attachment bytes cannot go through request() (it always parses JSON) and an
 * <img src> cannot carry the Bearer header, so fetch the blob here and let the
 * caller turn it into an object URL.
 */
export async function fetchAttachmentBlob(taskId: number, attachmentId: number): Promise<Blob> {
  const token = getApiToken();
  const response = await fetch(`${API_BASE}/tasks/${taskId}/attachments/${attachmentId}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (response.status === 401 || response.status === 403) {
    clearApiToken();
    window.location.reload();
    throw new Error('Authorization required');
  }
  if (!response.ok) throw new Error('Failed to load attachment');
  return response.blob();
}

export async function mergeTask(taskId: number, deleteBranch = false): Promise<{ message: string }> {
  return request(`/tasks/${taskId}/merge`, {
    method: 'POST',
    body: JSON.stringify({ deleteBranch }),
  });
}

export async function cleanupWorktree(taskId: number): Promise<{ message: string }> {
  return request(`/tasks/${taskId}/cleanup-worktree`, {
    method: 'POST',
  });
}

export interface TaskLog {
  id: number;
  timestamp: string;
  type: 'output' | 'tool_use' | 'tool_result' | 'plan_question' | 'permission_request' | 'user_message' | 'stream_phase';
  content: unknown;
}

export async function getTaskLogs(taskId: number): Promise<TaskLog[]> {
  return request(`/tasks/${taskId}/logs`);
}

// Plan mode
export async function answerPlanQuestion(taskId: number, answer: string): Promise<void> {
  return request(`/tasks/${taskId}/plan/answer`, {
    method: 'POST',
    body: JSON.stringify({ answer }),
  });
}

export async function confirmPlan(taskId: number): Promise<void> {
  return request(`/tasks/${taskId}/plan/confirm`, {
    method: 'POST',
  });
}

export async function modifyPlan(taskId: number, feedback: string): Promise<void> {
  return request(`/tasks/${taskId}/plan/modify`, {
    method: 'POST',
    body: JSON.stringify({ feedback }),
  });
}

// Settings
export async function getSettings(): Promise<GlobalConfig> {
  return request('/settings');
}

export async function updateSettings(data: Partial<GlobalConfig>): Promise<GlobalConfig> {
  return request('/settings', {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function getCustomModels(): Promise<string[]> {
  const settings = await getSettings() as GlobalConfig & { customModels?: string };
  if (settings.customModels) {
    try { return JSON.parse(settings.customModels); } catch { return []; }
  }
  return [];
}

export async function saveCustomModels(models: string[]): Promise<void> {
  await updateSettings({ customModels: JSON.stringify(models) } as Partial<GlobalConfig>);
}

export async function validateAuth(type: 'oauth' | 'apikey', token: string): Promise<{ valid: boolean; error?: string }> {
  return request('/settings/validate-auth', {
    method: 'POST',
    body: JSON.stringify({ type, token }),
  });
}

// Device management
export interface DeviceInfo {
  id: number;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export async function getCurrentDevice(): Promise<DeviceInfo> {
  return request('/auth/me');
}

export async function getDeviceTokens(): Promise<DeviceInfo[]> {
  return request('/auth/devices');
}

export async function createDeviceToken(name: string): Promise<{ id: number; name: string; token: string }> {
  return request('/auth/devices', {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
}

export async function revokeDeviceToken(id: number): Promise<void> {
  return request(`/auth/devices/${id}`, { method: 'DELETE' });
}

// Agent token management
export interface AgentTokenInfo {
  agentId: string;
  hasToken: boolean;
  createdAt?: string;
  lastUsedAt?: string | null;
}

export async function registerAgent(agentId: string, agentName?: string): Promise<{ agentId: string; agentName: string; token: string }> {
  return request('/agents/register', {
    method: 'POST',
    body: JSON.stringify({ agentId, agentName }),
  });
}

export async function generateAgentToken(agentId: string): Promise<{ agentId: string; token: string }> {
  return request(`/agents/${agentId}/token`, {
    method: 'POST',
  });
}

export async function getAgentTokenInfo(agentId: string): Promise<AgentTokenInfo> {
  return request(`/agents/${agentId}/token`);
}

export async function revokeAgentToken(agentId: string): Promise<void> {
  return request(`/agents/${agentId}/token`, {
    method: 'DELETE',
  });
}

// Sessions (CLI conversation history)
export interface SessionListItem {
  sessionId: string;
  runner: Runner;
  model?: string;
  firstPrompt: string;
  lastModified: string;
  fileSize: number;
  gitBranch?: string;
  linkedTaskId?: number;
  isActive?: boolean;
  relatedSessionIds?: string[];
}

export interface SessionTimelineEntry {
  id: string;
  type: 'output' | 'tool_use' | 'tool_result' | 'user_message';
  timestamp: number;
  content: string;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: unknown;
}

export interface SessionDetail {
  sessionId: string;
  runner: Runner;
  model?: string;
  entries: SessionTimelineEntry[];
  linkedTaskId?: number;
}

export interface SessionSearchMatch {
  message: string;
  entryId: string;
  context: Array<{ type: string; content: string }>;
}

export interface SessionSearchResult {
  sessionId: string;
  runner: Runner;
  model?: string;
  firstPrompt: string;
  lastModified: string;
  fileSize: number;
  gitBranch?: string;
  linkedTaskId?: number;
  relatedSessionIds?: string[];
  matches: SessionSearchMatch[];
  /** @deprecated Use matches[0].message */
  matchedMessage: string;
  /** @deprecated Use matches[0].entryId */
  matchedEntryId: string;
}

export type SessionHistoryRange = number | 'all';

export async function getSessions(
  projectId: string,
  sinceHours: SessionHistoryRange = 24,
): Promise<SessionListItem[]> {
  const params = new URLSearchParams({ sinceHours: String(sinceHours) });
  return request(`/projects/${projectId}/sessions?${params.toString()}`, undefined, 0);
}

export async function searchSessions(
  projectId: string,
  query: string,
  sinceHours: SessionHistoryRange = 24,
): Promise<SessionSearchResult[]> {
  const params = new URLSearchParams({ q: query, sinceHours: String(sinceHours) });
  return request(`/projects/${projectId}/sessions/search?${params.toString()}`, undefined, 0);
}

export async function getActiveSessions(projectId: string): Promise<SessionListItem[]> {
  return request(`/projects/${projectId}/sessions/active`);
}

export async function getSessionDetail(
  projectId: string,
  runner: Runner,
  sessionId: string,
  relatedSessionIds?: string[],
): Promise<SessionDetail> {
  const params = new URLSearchParams({ runner });
  if (relatedSessionIds && relatedSessionIds.length > 1) {
    params.set('related', relatedSessionIds.join(','));
  }
  return request(`/projects/${projectId}/sessions/${sessionId}?${params.toString()}`);
}

export async function continueSession(
  projectId: string,
  runner: Runner,
  sessionId: string,
  prompt: string,
  images?: string[],
  model?: string,
): Promise<Task> {
  return request(`/projects/${projectId}/sessions/${sessionId}/continue`, {
    method: 'POST',
    body: JSON.stringify({ prompt, images, runner, model }),
  });
}

/**
 * Adopt a CLI session as a conversation: creates a task linked to the session
 * with its history imported, without running it. Opens in the sidebar + center.
 */
export async function adoptSession(
  projectId: string,
  runner: Runner,
  sessionId: string,
  relatedSessionIds?: string[],
  model?: string,
): Promise<Task> {
  return request(`/projects/${projectId}/sessions/${sessionId}/adopt`, {
    method: 'POST',
    body: JSON.stringify({ relatedSessionIds, runner, model }),
  });
}

// Project files (read-only explorer). Listings and contents carry an etag;
// sending it back lets the agent answer with a tiny "not modified" reply.
export interface FileEntry {
  name: string;
  type: 'file' | 'dir';
  symlink?: boolean;
}

export interface DirListing {
  path: string;
  etag: string;
  entries: FileEntry[];
  truncated?: boolean;
}

export type FileContent = {
  path: string;
  etag: string;
  size: number;
  mtime: string;
} & (
  | { kind: 'text'; content: string; truncated?: boolean }
  | { kind: 'image'; content: string; mime: string }
  | { kind: 'binary' }
  | { kind: 'too_large' }
);

export interface FileSyncResult {
  changed: DirListing[];
  missing: string[];
  file?: { path: string; changed: boolean; missing?: boolean };
}

export async function getDirListing(projectId: string, path: string): Promise<DirListing> {
  return request(`/projects/${projectId}/files/list?${new URLSearchParams({ path }).toString()}`, undefined, 0);
}

export async function getFileContent(
  projectId: string,
  path: string,
  etag?: string,
): Promise<FileContent | { path: string; etag: string; notModified: true }> {
  const params = new URLSearchParams({ path });
  if (etag) params.set('etag', etag);
  return request(`/projects/${projectId}/files/content?${params.toString()}`, undefined, 0);
}

export async function syncFiles(projectId: string, body: {
  dirs: Array<{ path: string; etag?: string }>;
  file?: { path: string; etag?: string };
}): Promise<FileSyncResult> {
  return request(`/projects/${projectId}/files/sync`, {
    method: 'POST',
    body: JSON.stringify(body),
  }, 0);
}

// Voice transcription
export async function transcribeAudio(audioBlob: Blob, filename = 'recording.webm'): Promise<{ text: string }> {
  const formData = new FormData();
  formData.append('audio', audioBlob, filename);

  const headers: Record<string, string> = {};
  const token = getApiToken();
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const response = await fetch(`${API_BASE}/transcribe`, {
    method: 'POST',
    headers,
    body: formData,
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: response.statusText }));
    throw new Error(error.message || 'Transcription failed');
  }

  return response.json();
}
