/**
 * Agent-side coding CLI session reader.
 *
 * Supported stores:
 * - Claude / Claude Grok: ~/.claude/projects
 * - tClaude: ~/.tclaude/projects
 * - Codex: ~/.codex/sessions
 * - tCodex: ~/.tcodex/sessions
 * - Qwen Code: ~/.qwen/projects/<sanitized-cwd>/chats
 * - Docker Claude: <sessionsDir>/<projectId>/.claude/projects/-workspace
 */
import { createReadStream, existsSync } from 'fs';
import { readdir, readFile, stat } from 'fs/promises';
import { createInterface } from 'readline';
import { homedir } from 'os';
import { basename, join } from 'path';
import type { Runner } from './runnerModels.js';
import {
  equivalentProjectPaths,
  pathBelongsToProject,
  projectPathToStoreName,
} from './projectPaths.js';

export interface SessionListItem {
  sessionId: string;
  runner: Runner;
  model?: string;
  title?: string;
  firstPrompt: string;
  lastModified: string;
  fileSize: number;
  gitBranch?: string;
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

export interface SessionSearchMatch {
  message: string;
  entryId: string;
  context: Array<{ type: string; content: string }>;
}

export interface SessionSearchResult extends SessionListItem {
  matches: SessionSearchMatch[];
  matchedMessage: string;
  matchedEntryIndex: number;
  matchedEntryId: string;
}

export interface SessionQueryOptions {
  projectId?: string;
  dockerSessionsDir?: string;
  homeDir?: string;
  /** Only include sessions modified within the last `maxAgeMs` milliseconds. */
  maxAgeMs?: number;
}

export interface SessionDetailWithMeta {
  entries: SessionTimelineEntry[];
  model?: string;
}

type SessionFormat = 'claude' | 'codex' | 'qwen';

interface SessionFile {
  filePath: string;
  format: SessionFormat;
  runner?: Runner;
  acceptedCwds: string[];
  /** True for CCManager's isolated Docker Claude session store. */
  isDockerStore?: boolean;
}

interface SessionMetadata {
  sessionId: string;
  runner: Runner;
  model?: string;
  title?: string;
  firstPrompt: string;
  gitBranch?: string;
  cwd?: string;
  /** True for batch/SDK/headless `exec` or `claude -p` runs rather than interactive chats. */
  isNonInteractive?: boolean;
}

interface CodexHeaderMeta {
  sessionId: string;
  cwd?: string;
  gitBranch?: string;
  isSubagent: boolean;
  isNonInteractive: boolean;
}

interface CachedFileMetadata {
  mtimeMs: number;
  size: number;
  metadata: SessionMetadata | null;
}

const ACTIVE_THRESHOLD_MS = 120_000;
const SESSION_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const TITLE_MAX_LENGTH = 72;
const METADATA_CACHE_MAX_ENTRIES = 10_000;
const CODEX_HEADER_CACHE_MAX_ENTRIES = 20_000;
const MAX_METADATA_LINE_CHARS = 512 * 1024;
const MAX_FIRST_LINE_CHARS = 1024 * 1024;
const CODEX_SQLITE_TIME_MARGIN_MS = 60_000;
const CODEX_INTERNAL_USER_PREFIXES = [
  '# AGENTS.md instructions for ',
  '<permissions instructions>',
  '<collaboration_mode>',
  '<skills_instructions>',
  '<environment_context>',
];

const fileMetadataCache = new Map<string, CachedFileMetadata>();
const codexHeaderCache = new Map<string, CodexHeaderMeta | null>();

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

/** Clear in-memory session metadata caches (used by tests). */
export function clearSessionMetadataCache(): void {
  fileMetadataCache.clear();
  codexHeaderCache.clear();
}

function isSafeSessionId(sessionId: string): boolean {
  return SESSION_ID_REGEX.test(sessionId);
}

function cleanTitleText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/^[#>*\-\d.)\s]+/, '')
    .trim();
}

function buildSessionTitle(firstPrompt: string): string {
  const source = cleanTitleText(firstPrompt);
  if (!source) return 'Untitled session';
  const firstSentence = source.split(/(?<=[.!?。！？])\s+/)[0] || source;
  const withoutLeadIn = firstSentence
    .replace(/^(please|can you|could you|帮我|请|麻烦|我想要?|当前项目)\s*[:,，：-]?\s*/i, '')
    .trim();
  const title = withoutLeadIn || firstSentence;
  return title.length > TITLE_MAX_LENGTH
    ? `${title.slice(0, TITLE_MAX_LENGTH - 1).trimEnd()}…`
    : title;
}

function isCommandMessage(content: string): boolean {
  return /<command-name>/.test(content.trim());
}

function isContinuationMessage(content: string): boolean {
  return content.trimStart().startsWith('This session is being continued from a previous conversation');
}

function cleanClaudeUserMessage(content: string): string | null {
  const trimmed = content.trim();
  if (/^<local-command-caveat>[\s\S]*<\/local-command-caveat>$/.test(trimmed)) return null;
  if (/^<local-command-stdout>[\s\S]*<\/local-command-stdout>$/.test(trimmed)) return null;

  const cmdNameMatch = trimmed.match(/<command-name>([^<]+)<\/command-name>/);
  if (cmdNameMatch) {
    const cmdMsgMatch = trimmed.match(/<command-message>([^<]+)<\/command-message>/);
    const rawCmd = cmdMsgMatch ? cmdMsgMatch[1].trim() : cmdNameMatch[1].trim();
    const cmd = rawCmd.replace(/^\/+/, '');
    const argsMatch = trimmed.match(/<command-args>([\s\S]*?)<\/command-args>/);
    const args = argsMatch?.[1]?.trim();
    return args ? `/${cmd} ${args}` : `/${cmd}`;
  }

  const taskNotifMatch = trimmed.match(/<task-notification>[\s\S]*?<summary>([^<]+)<\/summary>[\s\S]*?<\/task-notification>/);
  if (taskNotifMatch) return `[Task] ${taskNotifMatch[1].trim()}`;
  if (isContinuationMessage(trimmed)) return '[Continued from previous session]';

  let cleaned = content;
  cleaned = cleaned.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
  cleaned = cleaned.replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, '');
  cleaned = cleaned.replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, '');
  cleaned = cleaned.replace(/<task-notification>[\s\S]*?<\/task-notification>/g, '');
  cleaned = cleaned.replace(/<user-prompt-submit-hook>[\s\S]*?<\/user-prompt-submit-hook>/g, '');
  cleaned = cleaned.replace(/<command-message>[\s\S]*?<\/command-message>/g, '');
  cleaned = cleaned.replace(/<command-name>[\s\S]*?<\/command-name>/g, '');
  cleaned = cleaned.replace(/<command-args>[\s\S]*?<\/command-args>/g, '');
  cleaned = cleaned.replace(/<([a-z][\w-]*)>[\s\S]*?<\/\1>/g, '');
  cleaned = cleaned.replace(/<\/?[a-z][\w-]*(?:\s[^>]*)?>/g, '');
  cleaned = cleaned.trim();
  return cleaned || null;
}

function textFromParts(parts: unknown, role: 'user' | 'assistant'): string {
  if (typeof parts === 'string') return parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((part): part is Record<string, unknown> => !!part && typeof part === 'object')
    .filter((part) => role === 'user' || part.thought !== true)
    .map((part) => typeof part.text === 'string' ? part.text : '')
    .filter(Boolean)
    .join('\n');
}

function normalizeGrokModel(model: string): string {
  return model.match(/(grok(?:-[A-Za-z0-9.]+)+)$/i)?.[1] || model;
}

function inferClaudeRunner(model: string | undefined, fixedRunner?: Runner): Runner {
  if (fixedRunner) return fixedRunner;
  return model && /(?:^|[/_-])(grok|xai)(?:[/_.-]|$)/i.test(model)
    ? 'claude-grok'
    : 'claude';
}

async function readHeadLines(
  filePath: string,
  maxLines = 160,
  shouldStop?: (line: string, lineIndex: number) => boolean,
): Promise<string[]> {
  return new Promise((resolveLines) => {
    const lines: string[] = [];
    const stream = createReadStream(filePath);
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    let settled = false;
    let lineIndex = 0;
    const finish = () => {
      if (settled) return;
      settled = true;
      rl.close();
      stream.destroy();
      resolveLines(lines);
    };
    rl.on('line', (line) => {
      const idx = lineIndex++;
      const limit = idx === 0 ? MAX_FIRST_LINE_CHARS : MAX_METADATA_LINE_CHARS;
      if (line.length <= limit) {
        lines.push(line);
        if (shouldStop?.(line, idx)) {
          finish();
          return;
        }
      }
      if (lineIndex >= maxLines) finish();
    });
    rl.on('close', finish);
    rl.on('error', finish);
  });
}

async function readFirstLine(filePath: string): Promise<string | null> {
  const lines = await readHeadLines(filePath, 1);
  return lines[0] ?? null;
}

function isCodexSubagentMeta(threadSource: unknown, source: unknown): boolean {
  if (threadSource === 'subagent' || threadSource === 'guardian_review') return true;
  if (source && typeof source === 'object' && 'subagent' in source && (source as Record<string, unknown>).subagent) {
    return true;
  }
  if (typeof source === 'string' && source.startsWith('{')) {
    try {
      const parsed = JSON.parse(source) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && 'subagent' in parsed && parsed.subagent) {
        return true;
      }
    } catch {
      // Ignore malformed source JSON.
    }
  }
  return false;
}

/**
 * Exclude automated/batch Codex & tCodex sessions (Python/TS SDK runners and
 * headless `codex exec` jobs) so only interactive conversations appear in history.
 */
function isCodexNonInteractiveMeta(source: unknown, originator: unknown): boolean {
  if (typeof source === 'string' && source.trim().toLowerCase() === 'exec') return true;
  if (typeof originator === 'string') {
    const normalized = originator.trim().toLowerCase();
    if (normalized === 'codex_exec' || /(?:^|[_-])sdk(?:$|[_-])/i.test(normalized)) {
      return true;
    }
  }
  return false;
}

function isClaudeNonInteractiveEntrypoint(entrypoint: unknown): boolean {
  return typeof entrypoint === 'string' && entrypoint.trim().toLowerCase().startsWith('sdk');
}

function parseCodexHeaderLine(line: string): CodexHeaderMeta | null {
  try {
    const obj = JSON.parse(line);
    if (!obj || typeof obj !== 'object' || obj.type !== 'session_meta') return null;
    const payload = obj.payload || {};
    const isSubagent = isCodexSubagentMeta(payload.thread_source, payload.source);
    const isNonInteractive = isCodexNonInteractiveMeta(payload.source, payload.originator);
    const sessionId = typeof payload.id === 'string' && payload.id
      ? payload.id
      : (typeof payload.session_id === 'string' ? payload.session_id : '');
    return {
      sessionId,
      cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
      gitBranch: typeof payload.git?.branch === 'string' ? payload.git.branch : undefined,
      isSubagent,
      isNonInteractive,
    };
  } catch {
    return null;
  }
}

async function getCodexHeader(filePath: string): Promise<CodexHeaderMeta | null> {
  if (codexHeaderCache.has(filePath)) return codexHeaderCache.get(filePath) ?? null;
  const line = await readFirstLine(filePath);
  const header = line ? parseCodexHeaderLine(line) : null;
  if (header) setBoundedCache(codexHeaderCache, filePath, header, CODEX_HEADER_CACHE_MAX_ENTRIES);
  return header;
}

function parseJsonLines(lines: string[]): Array<Record<string, any>> {
  const records: Array<Record<string, any>> = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') records.push(parsed);
    } catch {
      // Ignore partially written or legacy malformed lines.
    }
  }
  return records;
}

function parseClaudeMetadata(records: Array<Record<string, any>>, fixedRunner?: Runner): SessionMetadata | null {
  let sessionId = '';
  let firstPrompt = '';
  let fallbackPrompt = '';
  let gitBranch: string | undefined;
  let cwd: string | undefined;
  let model: string | undefined;
  let title: string | undefined;
  let isNonInteractive = false;

  for (const obj of records) {
    if (obj.isSidechain === true) return null;
    if (isClaudeNonInteractiveEntrypoint(obj.entrypoint)) isNonInteractive = true;
    sessionId ||= typeof obj.sessionId === 'string' ? obj.sessionId : '';
    cwd ||= typeof obj.cwd === 'string' ? obj.cwd : undefined;
    gitBranch ||= typeof obj.gitBranch === 'string' ? obj.gitBranch : undefined;
    if (obj.type === 'ai-title' && typeof obj.aiTitle === 'string') title = obj.aiTitle;
    if (obj.type === 'assistant') {
      const candidate = obj.message?.model ?? obj.model;
      if (typeof candidate === 'string' && candidate !== '<synthetic>') model ||= candidate;
    }
    if (obj.type === 'user' && typeof obj.message?.content === 'string') {
      const raw = obj.message.content as string;
      const cleaned = cleanClaudeUserMessage(raw);
      if (!cleaned) continue;
      if (isCommandMessage(raw) || isContinuationMessage(raw)) {
        fallbackPrompt ||= cleaned;
      } else {
        firstPrompt ||= cleaned;
      }
    }
  }

  firstPrompt ||= fallbackPrompt;
  if (!sessionId || !firstPrompt) return null;
  const runner = inferClaudeRunner(model, fixedRunner);
  return {
    sessionId,
    runner,
    model: runner === 'claude-grok' && model ? normalizeGrokModel(model) : model,
    title: title || buildSessionTitle(firstPrompt),
    firstPrompt: firstPrompt.slice(0, 200),
    gitBranch,
    cwd,
    isNonInteractive,
  };
}

function parseQwenMetadata(records: Array<Record<string, any>>): SessionMetadata | null {
  let sessionId = '';
  let firstPrompt = '';
  let gitBranch: string | undefined;
  let cwd: string | undefined;
  let model: string | undefined;
  let title: string | undefined;

  for (const obj of records) {
    sessionId ||= typeof obj.sessionId === 'string' ? obj.sessionId : '';
    cwd ||= typeof obj.cwd === 'string' ? obj.cwd : undefined;
    gitBranch ||= typeof obj.gitBranch === 'string' ? obj.gitBranch : undefined;
    if (obj.type === 'system' && obj.subtype === 'custom_title' && typeof obj.systemPayload?.customTitle === 'string') {
      title = obj.systemPayload.customTitle;
    }
    if (obj.type === 'system' && obj.subtype === 'session_model' && typeof obj.systemPayload?.modelId === 'string') {
      model = obj.systemPayload.modelId;
    }
    if (obj.type === 'assistant' && typeof obj.model === 'string') model ||= obj.model;
    if (obj.type === 'user') {
      const prompt = obj.subtype === 'user_prompt' && typeof obj.systemPayload?.displayText === 'string'
        ? obj.systemPayload.displayText
        : textFromParts(obj.message?.parts, 'user');
      if (prompt.trim()) firstPrompt ||= prompt.trim();
    }
  }

  if (!sessionId || !firstPrompt) return null;
  return {
    sessionId,
    runner: 'qwen',
    model,
    title: title || buildSessionTitle(firstPrompt),
    firstPrompt: firstPrompt.slice(0, 200),
    gitBranch,
    cwd,
  };
}

function isCodexInternalUserMessage(text: string): boolean {
  const trimmed = text.trimStart();
  return CODEX_INTERNAL_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function codexMessageText(payload: Record<string, any>): string {
  if (typeof payload.message === 'string') return payload.message;
  if (!Array.isArray(payload.content)) return '';
  return payload.content
    .filter((item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object')
    .map((item) => typeof item.text === 'string' ? item.text : '')
    .filter(Boolean)
    .join('\n');
}

function parseCodexMetadata(records: Array<Record<string, any>>, runner: 'codex' | 'tcodex'): SessionMetadata | null {
  let sessionId = '';
  let firstPrompt = '';
  let fallbackPrompt = '';
  let gitBranch: string | undefined;
  let cwd: string | undefined;
  let model: string | undefined;
  let isNonInteractive = false;

  for (const obj of records) {
    const payload = obj.payload || {};
    if (obj.type === 'session_meta') {
      // Subagent threads carry their parent's `session_id`; they are part of
      // the parent conversation, not standalone sessions.
      if (isCodexSubagentMeta(payload.thread_source, payload.source)) return null;
      if (isCodexNonInteractiveMeta(payload.source, payload.originator)) isNonInteractive = true;
      sessionId ||= payload.id || payload.session_id || '';
      cwd ||= typeof payload.cwd === 'string' ? payload.cwd : undefined;
      gitBranch ||= typeof payload.git?.branch === 'string' ? payload.git.branch : undefined;
    } else if (obj.type === 'turn_context') {
      model ||= typeof payload.model === 'string' ? payload.model : undefined;
    } else if (obj.type === 'event_msg' && payload.type === 'user_message' && typeof payload.message === 'string') {
      firstPrompt ||= payload.message.trim();
    } else if (obj.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
      const text = codexMessageText(payload).trim();
      if (text && !isCodexInternalUserMessage(text)) fallbackPrompt ||= text;
    }
  }

  firstPrompt ||= fallbackPrompt;
  if (!sessionId || !firstPrompt) return null;
  return {
    sessionId,
    runner,
    model,
    title: buildSessionTitle(firstPrompt),
    firstPrompt: firstPrompt.slice(0, 200),
    gitBranch,
    cwd,
    isNonInteractive,
  };
}

function parseMetadata(format: SessionFormat, records: Array<Record<string, any>>, runner?: Runner): SessionMetadata | null {
  if (format === 'claude') return parseClaudeMetadata(records, runner);
  if (format === 'qwen') return parseQwenMetadata(records);
  return parseCodexMetadata(records, runner === 'tcodex' ? 'tcodex' : 'codex');
}

async function listDirectories(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name));
  } catch {
    return [];
  }
}

async function collectProjectStoreFiles(
  baseDir: string,
  projectPath: string,
  format: 'claude' | 'qwen',
  runner?: Runner,
  acceptedCwds = [projectPath],
): Promise<SessionFile[]> {
  if (!existsSync(baseDir)) return [];
  const hashes = acceptedCwds.map((candidate) => projectPathToStoreName(candidate));
  const suffixes = hashes.map((hash) => hash.split('-').slice(-2).join('-'));
  const candidateDirs = (await listDirectories(baseDir)).filter((dir) => {
    const name = basename(dir);
    return hashes.some((hash, index) =>
      name === hash || name.startsWith(`${hash}-`) || name.endsWith(suffixes[index])
    );
  });
  const results: SessionFile[] = [];
  for (const candidate of candidateDirs) {
    const sessionDir = format === 'qwen' ? join(candidate, 'chats') : candidate;
    try {
      const entries = await readdir(sessionDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.jsonl') && !entry.name.endsWith('.ledger.jsonl')) {
          results.push({ filePath: join(sessionDir, entry.name), format, runner, acceptedCwds });
        }
      }
    } catch {
      // Optional store is absent or unreadable.
    }
  }
  return results;
}

async function collectCodexFiles(root: string, runner: 'codex' | 'tcodex', acceptedCwds: string[]): Promise<SessionFile[]> {
  const sessionsRoot = join(root, 'sessions');
  if (!existsSync(sessionsRoot)) return [];
  const results: SessionFile[] = [];
  const stack = [sessionsRoot];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const child = join(current, entry.name);
      if (entry.isDirectory()) stack.push(child);
      else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
        results.push({ filePath: child, format: 'codex', runner, acceptedCwds });
      }
    }
  }
  return results;
}

interface SqliteStatement {
  all: (...params: unknown[]) => Array<Record<string, unknown>>;
}

interface SqliteDatabase {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatement;
  close: () => void;
}

type DatabaseSyncConstructor = new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase;

let sqliteConstructorPromise: Promise<DatabaseSyncConstructor | null> | null = null;

async function getSqliteConstructor(): Promise<DatabaseSyncConstructor | null> {
  if (!sqliteConstructorPromise) {
    sqliteConstructorPromise = import('node:sqlite' as string)
      .then((mod) => (typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync as DatabaseSyncConstructor : null))
      .catch(() => null);
  }
  return sqliteConstructorPromise;
}

async function findCodexSqlitePath(codexHome: string): Promise<string | null> {
  if (!existsSync(codexHome)) return null;
  try {
    const entries = await readdir(codexHome);
    let bestPath: string | null = null;
    let bestVersion = -1;
    for (const name of entries) {
      const match = /^state_(\d+)\.sqlite$/.exec(name);
      if (!match) continue;
      const version = Number(match[1]);
      if (version > bestVersion) {
        bestVersion = version;
        bestPath = join(codexHome, name);
      }
    }
    return bestPath;
  } catch {
    return null;
  }
}

function isSqliteSubagentRow(row: Record<string, unknown>): boolean {
  return isCodexSubagentMeta(row.thread_source, row.source);
}

function isSqliteNonInteractiveRow(row: Record<string, unknown>): boolean {
  return isCodexNonInteractiveMeta(row.source, row.originator);
}

interface CodexSqliteMatch {
  sessionId: string;
  runner: 'codex' | 'tcodex';
  rolloutPath: string;
  model?: string;
  title?: string;
  firstPrompt?: string;
  gitBranch?: string;
}

/**
 * Query Codex / tCodex's local `state_*.sqlite` index by `(archived, cwd, updated_at_ms)`.
 * Returns `null` when SQLite is unavailable or unreadable so callers can fall back
 * seamlessly to scanning `.jsonl` files.
 */
async function queryCodexSqliteMatches(
  codexHome: string,
  runner: 'codex' | 'tcodex',
  acceptedCwds: string[],
  maxAgeMs?: number,
): Promise<CodexSqliteMatch[] | null> {
  const dbPath = await findCodexSqlitePath(codexHome);
  if (!dbPath) return null;
  const DatabaseSync = await getSqliteConstructor();
  if (!DatabaseSync) return null;

  let db: SqliteDatabase | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const columns = new Set(
      db.prepare('PRAGMA table_info(threads)').all()
        .map((row) => (typeof row.name === 'string' ? row.name : '')),
    );
    if (!columns.has('id') || !columns.has('cwd') || !columns.has('rollout_path')) {
      return null;
    }

    const selectCols = [
      'id',
      'rollout_path',
      'cwd',
      columns.has('model') ? 'model' : 'NULL AS model',
      columns.has('title') ? 'title' : 'NULL AS title',
      columns.has('first_user_message') ? 'first_user_message' : 'NULL AS first_user_message',
      columns.has('preview') ? 'preview' : 'NULL AS preview',
      columns.has('git_branch') ? 'git_branch' : 'NULL AS git_branch',
      columns.has('source') ? 'source' : 'NULL AS source',
      columns.has('thread_source') ? 'thread_source' : 'NULL AS thread_source',
      columns.has('originator') ? 'originator' : 'NULL AS originator',
    ].join(', ');

    const archivedClause = columns.has('archived') ? 'archived = 0 AND ' : '';
    const hasUpdatedAtMs = columns.has('updated_at_ms');
    const hasUpdatedAt = columns.has('updated_at');
    // Allow a generous margin so mid-turn sessions whose rollout file was
    // updated more recently than the DB row are still verified via stat().
    const marginMs = Math.max(CODEX_SQLITE_TIME_MARGIN_MS, 10 * 60 * 1000);
    const cutoffMs = maxAgeMs !== undefined && maxAgeMs > 0
      ? Date.now() - maxAgeMs - marginMs
      : undefined;
    const timeClause = cutoffMs !== undefined
      ? (hasUpdatedAtMs ? ' AND updated_at_ms >= ?' : (hasUpdatedAt ? ' AND updated_at >= ?' : ''))
      : '';
    const timeParam = cutoffMs !== undefined
      ? (hasUpdatedAtMs ? cutoffMs : Math.floor(cutoffMs / 1000))
      : undefined;

    const exactStmt = db.prepare(`SELECT ${selectCols} FROM threads WHERE ${archivedClause}cwd = ?${timeClause}`);
    const rangeStmt = db.prepare(`SELECT ${selectCols} FROM threads WHERE ${archivedClause}cwd >= ? AND cwd < ?${timeClause}`);

    const seen = new Map<string, CodexSqliteMatch>();
    const addRows = (rows: Array<Record<string, unknown>>) => {
      for (const row of rows) {
        const id = typeof row.id === 'string' ? row.id : '';
        const rolloutPath = typeof row.rollout_path === 'string' ? row.rollout_path : '';
        if (
          !id ||
          !rolloutPath ||
          !isSafeSessionId(id) ||
          isSqliteSubagentRow(row) ||
          isSqliteNonInteractiveRow(row)
        ) continue;
        const firstUser = typeof row.first_user_message === 'string' ? row.first_user_message.trim() : '';
        const preview = typeof row.preview === 'string' ? row.preview.trim() : '';
        const title = typeof row.title === 'string' ? row.title.trim() : '';
        const promptCandidate = [firstUser, preview, title]
          .find((value) => value && !isCodexInternalUserMessage(value));
        seen.set(id, {
          sessionId: id,
          runner,
          rolloutPath,
          model: typeof row.model === 'string' && row.model ? row.model : undefined,
          title: title || (promptCandidate ? buildSessionTitle(promptCandidate) : undefined),
          firstPrompt: promptCandidate ? promptCandidate.slice(0, 200) : undefined,
          gitBranch: typeof row.git_branch === 'string' && row.git_branch ? row.git_branch : undefined,
        });
      }
    };

    for (const root of acceptedCwds) {
      addRows(timeParam !== undefined ? exactStmt.all(root, timeParam) : exactStmt.all(root));
      for (const worktreeDir of ['/.worktrees', '/.qwen/worktrees']) {
        const lower = `${root}${worktreeDir}/`;
        const upper = `${root}${worktreeDir}0`;
        addRows(timeParam !== undefined ? rangeStmt.all(lower, upper, timeParam) : rangeStmt.all(lower, upper));
      }
    }

    return Array.from(seen.values());
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}

async function lookupCodexSqliteRolloutPaths(
  codexHome: string,
  runner: 'codex' | 'tcodex',
  sessionIds: string[],
  acceptedCwds: string[],
): Promise<Map<string, SessionFile>> {
  const result = new Map<string, SessionFile>();
  if (sessionIds.length === 0) return result;
  const dbPath = await findCodexSqlitePath(codexHome);
  if (!dbPath) return result;
  const DatabaseSync = await getSqliteConstructor();
  if (!DatabaseSync) return result;

  let db: SqliteDatabase | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const placeholders = sessionIds.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT id, rollout_path, cwd, source, thread_source FROM threads WHERE id IN (${placeholders})`)
      .all(...sessionIds);
    for (const row of rows) {
      const id = typeof row.id === 'string' ? row.id : '';
      const rolloutPath = typeof row.rollout_path === 'string' ? row.rollout_path : '';
      const cwd = typeof row.cwd === 'string' ? row.cwd : undefined;
      if (!id || !rolloutPath || isSqliteSubagentRow(row)) continue;
      if (!existsSync(rolloutPath)) continue;
      if (!await pathBelongsToProject(cwd, acceptedCwds)) continue;
      result.set(id, { filePath: rolloutPath, format: 'codex', runner, acceptedCwds });
    }
  } catch {
    // Fall back to filesystem lookup.
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
  return result;
}

interface StoreHomes {
  home: string;
  claudeHome: string;
  qwenHome: string;
  codexHome: string;
  tcodexHome: string;
}

function resolveStoreHomes(options: SessionQueryOptions = {}): StoreHomes {
  const home = options.homeDir || homedir();
  return {
    home,
    claudeHome: options.homeDir
      ? join(home, '.claude')
      : process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'),
    qwenHome: options.homeDir
      ? join(home, '.qwen')
      : process.env.QWEN_RUNTIME_DIR || process.env.QWEN_HOME || join(home, '.qwen'),
    // `tcodex` launchers commonly export CODEX_HOME themselves. The long-lived
    // manager agent must not let an inherited CODEX_HOME collapse the two stores.
    codexHome: join(home, '.codex'),
    tcodexHome: options.homeDir
      ? join(home, '.tcodex')
      : process.env.TCODEX_HOME || join(home, '.tcodex'),
  };
}

async function discoverNonCodexSessionFiles(
  projectPath: string,
  acceptedCwds: string[],
  homes: StoreHomes,
  options: SessionQueryOptions = {},
): Promise<SessionFile[]> {
  const files = [
    ...await collectProjectStoreFiles(join(homes.claudeHome, 'projects'), projectPath, 'claude', undefined, acceptedCwds),
    ...await collectProjectStoreFiles(join(homes.home, '.tclaude', 'projects'), projectPath, 'claude', 'tclaude', acceptedCwds),
    ...await collectProjectStoreFiles(join(homes.qwenHome, 'projects'), projectPath, 'qwen', 'qwen', acceptedCwds),
  ];

  if (options.projectId) {
    const dockerHome = join(
      options.dockerSessionsDir || join(homes.home, '.ccm-sessions'),
      options.projectId,
    );
    const dockerFiles = await collectProjectStoreFiles(
      join(dockerHome, '.claude', 'projects'),
      '/workspace',
      'claude',
      'claude',
      [projectPath, '/workspace'],
    );
    for (const file of dockerFiles) file.isDockerStore = true;
    files.push(...dockerFiles);
  }

  return files;
}

async function discoverSessionFiles(projectPath: string, options: SessionQueryOptions = {}): Promise<SessionFile[]> {
  const homes = resolveStoreHomes(options);
  const acceptedCwds = await equivalentProjectPaths(projectPath);
  const files = await discoverNonCodexSessionFiles(projectPath, acceptedCwds, homes, options);
  files.push(
    ...await collectCodexFiles(homes.codexHome, 'codex', acceptedCwds),
    ...await collectCodexFiles(homes.tcodexHome, 'tcodex', acceptedCwds),
  );
  return files;
}

async function statAndFilterFiles(
  files: SessionFile[],
  cutoffMs: number | undefined,
): Promise<Array<{ source: SessionFile; mtime: Date; size: number }>> {
  const matched: Array<{ source: SessionFile; mtime: Date; size: number }> = [];
  const statConcurrency = 50;
  for (let i = 0; i < files.length; i += statConcurrency) {
    const batch = files.slice(i, i + statConcurrency);
    const items = await Promise.all(batch.map(async (source) => {
      try {
        const fileStat = await stat(source.filePath);
        if (cutoffMs !== undefined && fileStat.mtime.getTime() < cutoffMs) return null;
        return { source, mtime: fileStat.mtime, size: Number(fileStat.size) };
      } catch {
        return null;
      }
    }));
    for (const item of items) if (item) matched.push(item);
  }
  return matched;
}

async function loadSessionMetadata(
  source: SessionFile,
  fileStat?: { mtimeMs: number; size: number },
  includeNonInteractive = false,
): Promise<SessionMetadata | null> {
  const allowNonInteractive = includeNonInteractive || source.isDockerStore === true;
  if (fileStat) {
    const cached = fileMetadataCache.get(source.filePath);
    if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
      const meta = cached.metadata;
      if (!meta || !isSafeSessionId(meta.sessionId)) return null;
      if (!allowNonInteractive && meta.isNonInteractive) return null;
      return await pathBelongsToProject(meta.cwd, source.acceptedCwds) ? meta : null;
    }
  }

  // Fast stage-1 rejection for Codex stores: check session_meta on line 1
  // before scanning further lines (which may contain multi-MB base64 images).
  if (source.format === 'codex') {
    const header = await getCodexHeader(source.filePath);
    if (header) {
      if (
        header.isSubagent ||
        (!allowNonInteractive && header.isNonInteractive) ||
        !isSafeSessionId(header.sessionId)
      ) {
        if (fileStat && header.isSubagent) {
          setBoundedCache(fileMetadataCache, source.filePath, {
            mtimeMs: fileStat.mtimeMs,
            size: fileStat.size,
            metadata: null,
          }, METADATA_CACHE_MAX_ENTRIES);
        }
        return null;
      }
      if (!await pathBelongsToProject(header.cwd, source.acceptedCwds)) {
        return null;
      }
    }
  }

  let hasSessionId = false;
  let hasModel = false;
  let hasPrompt = false;
  const lines = await readHeadLines(source.filePath, 160, (line) => {
    if (source.format === 'codex') {
      if (!hasSessionId && line.includes('"session_meta"')) hasSessionId = true;
      if (!hasModel && line.includes('"turn_context"')) hasModel = true;
      if (!hasPrompt && line.includes('"user_message"')) hasPrompt = true;
      return hasSessionId && hasModel && hasPrompt;
    }
    return false;
  });

  const metadata = parseMetadata(source.format, parseJsonLines(lines), source.runner);
  if (fileStat) {
    setBoundedCache(fileMetadataCache, source.filePath, {
      mtimeMs: fileStat.mtimeMs,
      size: fileStat.size,
      metadata,
    }, METADATA_CACHE_MAX_ENTRIES);
  }
  if (
    !metadata ||
    !isSafeSessionId(metadata.sessionId) ||
    (!allowNonInteractive && metadata.isNonInteractive) ||
    !await pathBelongsToProject(metadata.cwd, source.acceptedCwds)
  ) return null;
  return metadata;
}

async function listCodexStoreSessions(
  codexHome: string,
  runner: 'codex' | 'tcodex',
  acceptedCwds: string[],
  now: number,
  cutoffMs: number | undefined,
  maxAgeMs: number | undefined,
): Promise<{ items: SessionListItem[]; fallbackFiles: SessionFile[] }> {
  const sqliteMatches = await queryCodexSqliteMatches(codexHome, runner, acceptedCwds, maxAgeMs);
  if (sqliteMatches === null) {
    return {
      items: [],
      fallbackFiles: await collectCodexFiles(codexHome, runner, acceptedCwds),
    };
  }

  const items: SessionListItem[] = [];
  const statConcurrency = 30;
  for (let i = 0; i < sqliteMatches.length; i += statConcurrency) {
    const batch = sqliteMatches.slice(i, i + statConcurrency);
    const resolved = await Promise.all(batch.map(async (match) => {
      try {
        const fileStat = await stat(match.rolloutPath);
        if (cutoffMs !== undefined && fileStat.mtime.getTime() < cutoffMs) return null;
        let firstPrompt = match.firstPrompt;
        let model = match.model;
        let title = match.title;
        let gitBranch = match.gitBranch;
        if (!firstPrompt) {
          const meta = await loadSessionMetadata(
            { filePath: match.rolloutPath, format: 'codex', runner, acceptedCwds },
            { mtimeMs: fileStat.mtimeMs, size: Number(fileStat.size) },
          );
          if (!meta) return null;
          firstPrompt = meta.firstPrompt;
          model ||= meta.model;
          title ||= meta.title;
          gitBranch ||= meta.gitBranch;
        }
        return {
          sessionId: match.sessionId,
          runner,
          model,
          title: title || buildSessionTitle(firstPrompt),
          firstPrompt,
          lastModified: fileStat.mtime.toISOString(),
          fileSize: Number(fileStat.size),
          gitBranch,
          isActive: now - fileStat.mtime.getTime() <= ACTIVE_THRESHOLD_MS,
        } satisfies SessionListItem;
      } catch {
        // Rollout file was removed or is unreadable.
        return null;
      }
    }));
    for (const item of resolved) if (item) items.push(item);
  }
  return { items, fallbackFiles: [] };
}

export async function listSessions(projectPath: string, options: SessionQueryOptions = {}): Promise<SessionListItem[]> {
  const now = Date.now();
  const cutoffMs = options.maxAgeMs !== undefined && options.maxAgeMs > 0
    ? now - options.maxAgeMs
    : undefined;
  const homes = resolveStoreHomes(options);
  const acceptedCwds = await equivalentProjectPaths(projectPath);

  const [nonCodexFiles, codexStore, tcodexStore] = await Promise.all([
    discoverNonCodexSessionFiles(projectPath, acceptedCwds, homes, options),
    listCodexStoreSessions(homes.codexHome, 'codex', acceptedCwds, now, cutoffMs, options.maxAgeMs),
    listCodexStoreSessions(homes.tcodexHome, 'tcodex', acceptedCwds, now, cutoffMs, options.maxAgeMs),
  ]);

  const filesToScan = [
    ...nonCodexFiles,
    ...codexStore.fallbackFiles,
    ...tcodexStore.fallbackFiles,
  ];
  const recentFiles = await statAndFilterFiles(filesToScan, cutoffMs);
  recentFiles.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());

  const results: SessionListItem[] = [...codexStore.items, ...tcodexStore.items];
  const concurrency = 20;

  for (let i = 0; i < recentFiles.length; i += concurrency) {
    const batch = recentFiles.slice(i, i + concurrency);
    const items = await Promise.all(batch.map(async ({ source, mtime, size }) => {
      try {
        const metadata = await loadSessionMetadata(source, { mtimeMs: mtime.getTime(), size });
        if (!metadata) return null;
        return {
          sessionId: metadata.sessionId,
          runner: metadata.runner,
          model: metadata.model,
          title: metadata.title,
          firstPrompt: metadata.firstPrompt,
          lastModified: mtime.toISOString(),
          fileSize: size,
          gitBranch: metadata.gitBranch,
          isActive: now - mtime.getTime() <= ACTIVE_THRESHOLD_MS,
        } satisfies SessionListItem;
      } catch {
        return null;
      }
    }));
    for (const item of items) if (item) results.push(item);
  }

  const deduped = new Map<string, SessionListItem>();
  for (const item of results) {
    const key = `${item.runner}:${item.sessionId}`;
    const previous = deduped.get(key);
    if (!previous || new Date(item.lastModified).getTime() > new Date(previous.lastModified).getTime()) {
      deduped.set(key, item);
    }
  }
  return Array.from(deduped.values())
    .sort((a, b) => new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime());
}

export async function listActiveSessions(projectPath: string, options: SessionQueryOptions = {}): Promise<SessionListItem[]> {
  const sessions = await listSessions(projectPath, { ...options, maxAgeMs: ACTIVE_THRESHOLD_MS });
  return sessions.map((session) => ({ ...session, isActive: true }));
}

function pushTextEntry(
  entries: SessionTimelineEntry[],
  id: string,
  type: 'output' | 'user_message',
  timestamp: number,
  content: string,
): void {
  const trimmed = content.trim();
  if (trimmed) entries.push({ id, type, timestamp, content: trimmed });
}

function parseClaudeTimeline(records: Array<Record<string, any>>, idPrefix: string): SessionTimelineEntry[] {
  const entries: SessionTimelineEntry[] = [];
  const toolUseMap = new Map<string, SessionTimelineEntry>();
  let counter = 0;
  for (const obj of records) {
    if (obj.type === 'queue-operation' || obj.type === 'system') continue;
    const timestamp = obj.timestamp ? new Date(obj.timestamp).getTime() : 0;
    const message = obj.message;
    if (!message) continue;
    if (obj.type === 'user') {
      if (typeof message.content === 'string') {
        const cleaned = cleanClaudeUserMessage(message.content);
        if (cleaned) pushTextEntry(entries, `${idPrefix}user-${counter++}`, 'user_message', timestamp, cleaned);
      } else if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block?.type !== 'tool_result') continue;
          const result = typeof block.content === 'string'
            ? block.content
            : textFromParts(block.content, 'user') || JSON.stringify(block.content);
          const matching = toolUseMap.get(block.tool_use_id);
          if (matching) matching.toolResult = result;
          else entries.push({
            id: `${idPrefix}result-${counter++}`,
            type: 'tool_result',
            timestamp,
            content: '',
            toolName: 'tool',
            toolResult: result,
          });
        }
      }
    } else if (obj.type === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type === 'text') {
          pushTextEntry(entries, `${idPrefix}text-${counter++}`, 'output', timestamp, block.text || '');
        } else if (block?.type === 'tool_use') {
          const entry: SessionTimelineEntry = {
            id: `${idPrefix}tool-${block.id || counter++}`,
            type: 'tool_use',
            timestamp,
            content: '',
            toolName: block.name,
            toolInput: block.input,
          };
          entries.push(entry);
          if (block.id) toolUseMap.set(block.id, entry);
        }
      }
    }
  }
  return entries;
}

function qwenToolResultText(obj: Record<string, any>): unknown {
  const display = obj.toolCallResult?.resultDisplay;
  if (display !== undefined) return display;
  const parts = obj.message?.parts;
  if (!Array.isArray(parts)) return '';
  const response = parts.find((part: Record<string, any>) => part?.functionResponse)?.functionResponse;
  return response?.response?.output ?? response?.response ?? response ?? '';
}

function parseQwenTimeline(records: Array<Record<string, any>>, idPrefix: string): SessionTimelineEntry[] {
  const entries: SessionTimelineEntry[] = [];
  const toolUseMap = new Map<string, SessionTimelineEntry>();
  let counter = 0;
  for (const obj of records) {
    const timestamp = obj.timestamp ? new Date(obj.timestamp).getTime() : 0;
    if (obj.type === 'user') {
      const text = obj.subtype === 'user_prompt' && typeof obj.systemPayload?.displayText === 'string'
        ? obj.systemPayload.displayText
        : textFromParts(obj.message?.parts, 'user');
      pushTextEntry(entries, `${idPrefix}user-${counter++}`, 'user_message', timestamp, text);
    } else if (obj.type === 'assistant') {
      for (const part of Array.isArray(obj.message?.parts) ? obj.message.parts : []) {
        if (typeof part?.text === 'string' && part.thought !== true) {
          pushTextEntry(entries, `${idPrefix}text-${counter++}`, 'output', timestamp, part.text);
        } else if (part?.functionCall) {
          const call = part.functionCall;
          const id = call.id || obj.uuid || `${idPrefix}qwen-${counter++}`;
          const entry: SessionTimelineEntry = {
            id: `${idPrefix}tool-${id}`,
            type: 'tool_use',
            timestamp,
            content: '',
            toolName: call.name,
            toolInput: call.args,
          };
          entries.push(entry);
          toolUseMap.set(id, entry);
        }
      }
    } else if (obj.type === 'tool_result') {
      const callId = obj.toolCallResult?.callId ||
        (Array.isArray(obj.message?.parts) ? obj.message.parts.find((part: Record<string, any>) => part?.functionResponse)?.functionResponse?.id : undefined);
      const result = qwenToolResultText(obj);
      const matching = callId ? toolUseMap.get(callId) : undefined;
      if (matching) matching.toolResult = result;
      else entries.push({
        id: `${idPrefix}result-${callId || counter++}`,
        type: 'tool_result',
        timestamp,
        content: '',
        toolName: 'tool',
        toolResult: result,
      });
    }
  }
  return entries;
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function parseCodexTimeline(records: Array<Record<string, any>>, idPrefix: string): SessionTimelineEntry[] {
  const entries: SessionTimelineEntry[] = [];
  const eventUserMessages = new Set(records
    .filter((obj) => obj.type === 'event_msg' && obj.payload?.type === 'user_message' && typeof obj.payload.message === 'string')
    .map((obj) => obj.payload.message.trim()));
  const responseAssistantMessages = new Set(records
    .filter((obj) => obj.type === 'response_item' && obj.payload?.type === 'message' && obj.payload.role === 'assistant')
    .map((obj) => codexMessageText(obj.payload).trim())
    .filter(Boolean));
  const toolUseMap = new Map<string, SessionTimelineEntry>();
  let counter = 0;

  for (const obj of records) {
    const payload = obj.payload || {};
    const timestamp = obj.timestamp ? new Date(obj.timestamp).getTime() : 0;
    if (obj.type === 'event_msg' && payload.type === 'user_message' && typeof payload.message === 'string') {
      const text = payload.message.trim();
      if (text) {
        pushTextEntry(entries, `${idPrefix}user-${counter++}`, 'user_message', timestamp, text);
      }
    } else if (obj.type === 'response_item' && payload.type === 'message') {
      const text = codexMessageText(payload).trim();
      if (!text) continue;
      if (payload.role === 'assistant') {
        pushTextEntry(entries, `${idPrefix}text-${counter++}`, 'output', timestamp, text);
      } else if (
        payload.role === 'user' &&
        eventUserMessages.size === 0 &&
        !isCodexInternalUserMessage(text)
      ) {
        pushTextEntry(entries, `${idPrefix}user-${counter++}`, 'user_message', timestamp, text);
      }
    } else if (obj.type === 'event_msg' && payload.type === 'agent_message' && typeof payload.message === 'string') {
      if (!responseAssistantMessages.has(payload.message.trim())) {
        pushTextEntry(entries, `${idPrefix}text-${counter++}`, 'output', timestamp, payload.message);
      }
    } else if (obj.type === 'response_item' && (payload.type === 'function_call' || payload.type === 'custom_tool_call')) {
      const callId = payload.call_id || payload.id || `codex-${counter++}`;
      const entry: SessionTimelineEntry = {
        id: `${idPrefix}tool-${callId}`,
        type: 'tool_use',
        timestamp,
        content: '',
        toolName: payload.name || 'tool',
        toolInput: parseMaybeJson(payload.arguments ?? payload.input),
      };
      entries.push(entry);
      toolUseMap.set(callId, entry);
    } else if (obj.type === 'response_item' && (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output')) {
      const callId = payload.call_id || payload.id;
      const result = parseMaybeJson(payload.output);
      const matching = callId ? toolUseMap.get(callId) : undefined;
      if (matching) matching.toolResult = result;
      else {
        entries.push({
          id: `${idPrefix}result-${callId || counter++}`,
          type: 'tool_result',
          timestamp,
          content: '',
          toolName: payload.name || 'tool',
          toolResult: result,
        });
      }
    }
  }
  return entries;
}

function parseTimelineAndModel(
  source: SessionFile,
  content: string,
  idPrefix: string,
): { entries: SessionTimelineEntry[]; model?: string } {
  const records = parseJsonLines(content.split('\n'));
  const metadata = parseMetadata(source.format, records, source.runner);
  const entries = source.format === 'claude'
    ? parseClaudeTimeline(records, idPrefix)
    : source.format === 'qwen'
      ? parseQwenTimeline(records, idPrefix)
      : parseCodexTimeline(records, idPrefix);
  return { entries, model: metadata?.model };
}

async function findSessionFiles(
  projectPath: string,
  runner: Runner,
  sessionIds: string[],
  options: SessionQueryOptions,
): Promise<Map<string, SessionFile>> {
  const wanted = new Set(sessionIds);
  const result = new Map<string, SessionFile>();
  const homes = resolveStoreHomes(options);
  const acceptedCwds = await equivalentProjectPaths(projectPath);

  if (runner === 'codex' || runner === 'tcodex') {
    const codexHome = runner === 'tcodex' ? homes.tcodexHome : homes.codexHome;
    const sqliteHits = await lookupCodexSqliteRolloutPaths(codexHome, runner, sessionIds, acceptedCwds);
    for (const [id, source] of sqliteHits) result.set(id, source);
    if (result.size === wanted.size) return result;

    const remaining = Array.from(wanted).filter((id) => !result.has(id));
    const allCodexFiles = await collectCodexFiles(codexHome, runner, acceptedCwds);
    // Real Codex rollout files embed the session UUID in their filename
    // (`rollout-YYYY-MM-DDTHH-MM-SS-<id>.jsonl`). Check those first.
    const filenameMatches: SessionFile[] = [];
    const fallbackFiles: SessionFile[] = [];
    for (const source of allCodexFiles) {
      const name = basename(source.filePath);
      if (remaining.some((id) => name.includes(id))) filenameMatches.push(source);
      else fallbackFiles.push(source);
    }

    const scanCandidates = async (candidates: SessionFile[]) => {
      const concurrency = 30;
      for (let index = 0; index < candidates.length; index += concurrency) {
        const batch = candidates.slice(index, index + concurrency);
        const matches = await Promise.all(batch.map(async (source) => {
          const metadata = await loadSessionMetadata(source, undefined, true);
          return metadata?.runner === runner && wanted.has(metadata.sessionId)
            ? { sessionId: metadata.sessionId, source }
            : null;
        }));
        for (const match of matches) {
          if (match) result.set(match.sessionId, match.source);
        }
        if (result.size === wanted.size) break;
      }
    };

    await scanCandidates(filenameMatches);
    if (result.size < wanted.size) {
      await scanCandidates(fallbackFiles);
    }
    return result;
  }

  const sources = await discoverNonCodexSessionFiles(projectPath, acceptedCwds, homes, options);
  const candidates = sources.filter((source) => {
    if (source.runner && source.runner !== runner) return false;
    const id = basename(source.filePath).replace(/\.jsonl$/, '');
    return wanted.has(id);
  });

  const concurrency = 30;
  for (let index = 0; index < candidates.length; index += concurrency) {
    const batch = candidates.slice(index, index + concurrency);
    const matches = await Promise.all(batch.map(async (source) => {
      const metadata = await loadSessionMetadata(source, undefined, true);
      return metadata?.runner === runner && wanted.has(metadata.sessionId)
        ? { sessionId: metadata.sessionId, source }
        : null;
    }));
    for (const match of matches) {
      if (match) result.set(match.sessionId, match.source);
    }
    if (result.size === wanted.size) break;
  }
  return result;
}

export async function getSessionDetailWithMeta(
  projectPath: string,
  runner: Runner,
  sessionId: string,
  relatedSessionIds?: string[],
  options: SessionQueryOptions = {},
): Promise<SessionDetailWithMeta | null> {
  const idsToLoad = relatedSessionIds?.length ? relatedSessionIds : [sessionId];
  if (idsToLoad.some((id) => !isSafeSessionId(id))) return null;
  const sources = await findSessionFiles(projectPath, runner, idsToLoad, options);
  const allEntries: SessionTimelineEntry[] = [];
  let model: string | undefined;
  for (const id of idsToLoad) {
    const source = sources.get(id);
    if (!source) continue;
    try {
      const content = await readFile(source.filePath, 'utf8');
      const parsed = parseTimelineAndModel(
        source,
        content,
        idsToLoad.length > 1 ? `${id.slice(0, 8)}-` : '',
      );
      if (parsed.model) model = parsed.model;
      allEntries.push(...parsed.entries);
    } catch {
      // Skip unreadable files in a merged chain.
    }
  }
  if (allEntries.length === 0) return null;
  allEntries.sort((a, b) => a.timestamp - b.timestamp);
  return { entries: allEntries, model };
}

export async function getSessionDetail(
  projectPath: string,
  runner: Runner,
  sessionId: string,
  relatedSessionIds?: string[],
  options: SessionQueryOptions = {},
): Promise<SessionTimelineEntry[] | null> {
  const detail = await getSessionDetailWithMeta(projectPath, runner, sessionId, relatedSessionIds, options);
  return detail ? detail.entries : null;
}

export async function searchSessions(
  projectPath: string,
  query: string,
  options: SessionQueryOptions = {},
): Promise<SessionSearchResult[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const now = Date.now();
  const cutoffMs = options.maxAgeMs !== undefined && options.maxAgeMs > 0
    ? now - options.maxAgeMs
    : undefined;
  const homes = resolveStoreHomes(options);
  const acceptedCwds = await equivalentProjectPaths(projectPath);

  const [nonCodexFiles, codexSqlite, tcodexSqlite] = await Promise.all([
    discoverNonCodexSessionFiles(projectPath, acceptedCwds, homes, options),
    queryCodexSqliteMatches(homes.codexHome, 'codex', acceptedCwds, options.maxAgeMs),
    queryCodexSqliteMatches(homes.tcodexHome, 'tcodex', acceptedCwds, options.maxAgeMs),
  ]);

  const projectSources: Array<{
    source: SessionFile;
    metadata: SessionMetadata;
    mtime: Date;
    size: number;
  }> = [];

  const sqliteSources: Array<{ match: CodexSqliteMatch; source: SessionFile }> = [];
  const fallbackFiles: SessionFile[] = [...nonCodexFiles];

  if (codexSqlite === null) {
    fallbackFiles.push(...await collectCodexFiles(homes.codexHome, 'codex', acceptedCwds));
  } else {
    for (const match of codexSqlite) {
      sqliteSources.push({
        match,
        source: { filePath: match.rolloutPath, format: 'codex', runner: 'codex', acceptedCwds },
      });
    }
  }

  if (tcodexSqlite === null) {
    fallbackFiles.push(...await collectCodexFiles(homes.tcodexHome, 'tcodex', acceptedCwds));
  } else {
    for (const match of tcodexSqlite) {
      sqliteSources.push({
        match,
        source: { filePath: match.rolloutPath, format: 'codex', runner: 'tcodex', acceptedCwds },
      });
    }
  }

  const statConcurrency = 30;
  for (let i = 0; i < sqliteSources.length; i += statConcurrency) {
    const batch = sqliteSources.slice(i, i + statConcurrency);
    const items = await Promise.all(batch.map(async ({ match, source }) => {
      try {
        const fileStat = await stat(source.filePath);
        if (cutoffMs !== undefined && fileStat.mtime.getTime() < cutoffMs) return null;
        const metadata: SessionMetadata = {
          sessionId: match.sessionId,
          runner: match.runner,
          model: match.model,
          title: match.title,
          firstPrompt: match.firstPrompt || match.title || '',
          gitBranch: match.gitBranch,
        };
        return { source, metadata, mtime: fileStat.mtime, size: Number(fileStat.size) };
      } catch {
        return null;
      }
    }));
    for (const item of items) if (item) projectSources.push(item);
  }

  const recentFiles = await statAndFilterFiles(fallbackFiles, cutoffMs);
  const metadataConcurrency = 20;
  for (let i = 0; i < recentFiles.length; i += metadataConcurrency) {
    const batch = recentFiles.slice(i, i + metadataConcurrency);
    const items = await Promise.all(batch.map(async ({ source, mtime, size }) => {
      try {
        const metadata = await loadSessionMetadata(source, { mtimeMs: mtime.getTime(), size });
        return metadata ? { source, metadata, mtime, size } : null;
      } catch {
        return null;
      }
    }));
    for (const item of items) if (item) projectSources.push(item);
  }

  const results: SessionSearchResult[] = [];
  const concurrency = 8;

  for (let i = 0; i < projectSources.length; i += concurrency) {
    const batch = projectSources.slice(i, i + concurrency);
    const matches = await Promise.all(batch.map(async ({ source, metadata, mtime, size }) => {
      try {
        const content = await readFile(source.filePath, 'utf8');
        if (!content.toLowerCase().includes(q)) return null;
        const records = parseJsonLines(content.split('\n'));
        const entries = source.format === 'claude'
          ? parseClaudeTimeline(records, '')
          : source.format === 'qwen'
            ? parseQwenTimeline(records, '')
            : parseCodexTimeline(records, '');
        const found: SessionSearchMatch[] = [];
        for (let index = 0; index < entries.length; index++) {
          const entry = entries[index];
          if (entry.type !== 'user_message' || !entry.content.toLowerCase().includes(q)) continue;
          const context: Array<{ type: string; content: string }> = [];
          for (let before = index - 1; before >= Math.max(0, index - 3); before--) {
            if (entries[before].type === 'tool_use' || entries[before].type === 'tool_result') continue;
            context.unshift({ type: entries[before].type, content: entries[before].content.slice(0, 200) });
            break;
          }
          for (let after = index + 1; after < Math.min(entries.length, index + 4); after++) {
            if (entries[after].type === 'tool_use' || entries[after].type === 'tool_result') continue;
            context.push({ type: entries[after].type, content: entries[after].content.slice(0, 200) });
            break;
          }
          found.push({ message: entry.content.slice(0, 300), entryId: entry.id, context });
        }
        if (found.length === 0) return null;
        return {
          sessionId: metadata.sessionId,
          runner: metadata.runner,
          model: metadata.model,
          title: metadata.title || buildSessionTitle(metadata.firstPrompt || found[0].message),
          firstPrompt: metadata.firstPrompt || found[0].message.slice(0, 200),
          lastModified: mtime.toISOString(),
          fileSize: size,
          gitBranch: metadata.gitBranch,
          isActive: Date.now() - mtime.getTime() <= ACTIVE_THRESHOLD_MS,
          matches: found,
          matchedMessage: found[0].message,
          matchedEntryIndex: 0,
          matchedEntryId: found[0].entryId,
        } satisfies SessionSearchResult;
      } catch {
        return null;
      }
    }));
    for (const match of matches) if (match) results.push(match);
  }
  const deduped = new Map<string, SessionSearchResult>();
  for (const result of results) {
    const key = `${result.runner}:${result.sessionId}`;
    const previous = deduped.get(key);
    if (!previous || new Date(result.lastModified).getTime() > new Date(previous.lastModified).getTime()) {
      deduped.set(key, result);
    }
  }
  return Array.from(deduped.values())
    .sort((a, b) => new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime());
}
