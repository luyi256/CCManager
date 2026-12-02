import { useState, useMemo, useRef, useCallback, useEffect, type RefObject } from 'react';
import { motion } from 'framer-motion';
import {
  X,
  ArrowLeft,
  Search,
  GitBranch,
  Clock,
  ArrowDown,
  ExternalLink,
  Loader2,
  Copy,
  Check,
  Play,
} from 'lucide-react';
import { useSessions, useActiveSessions, useSessionDetail, useSessionSearch } from '../../hooks/useSessions';
import { adoptSession } from '../../services/api';
import type { SessionHistoryRange, SessionSearchMatch } from '../../services/api';
import { groupTimeline, TimelineView } from '../Task/TimelineRenderer';
import type { TimelineItem } from '../Task/TimelineRenderer';
import type { Runner, Task } from '../../types';
import { formatRelativeTime } from '../../utils/dateTime';
import { useWebSocket } from '../../contexts/WebSocketContext';

/** Flattened search result: one entry per matched message */
interface FlatSearchResult {
  sessionId: string;
  runner: Runner;
  model?: string;
  firstPrompt: string;
  lastModified: string;
  fileSize: number;
  gitBranch?: string;
  linkedTaskId?: number;
  relatedSessionIds?: string[];
  match: SessionSearchMatch;
}

const RUNNER_LABELS: Record<Runner, string> = {
  claude: 'Claude',
  'claude-grok': 'Grok',
  codex: 'Codex',
  cursor: 'Cursor',
  qwen: 'Qwen',
  tclaude: 'tClaude',
  tcodex: 'tCodex',
};

function RunnerBadge({ runner }: { runner: Runner }) {
  return (
    <span className="rounded bg-dark-700 px-1.5 py-0.5 text-[10px] font-medium text-dark-300">
      {RUNNER_LABELS[runner]}
    </span>
  );
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Highlight matching portions of text */
function HighlightText({ text, query }: { text: string; query: string }) {
  if (!query.trim()) return <>{text}</>;
  const q = query.trim().toLowerCase();
  const lower = text.toLowerCase();
  const idx = lower.indexOf(q);
  if (idx === -1) return <>{text}</>;

  return (
    <>
      {text.slice(0, idx)}
      <mark className="bg-yellow-500/30 text-yellow-200 rounded px-0.5">{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

function CopySessionId({ sessionId, short }: { sessionId: string; short?: boolean }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard.writeText(sessionId);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <button
      onClick={handleCopy}
      className="inline-flex items-center gap-1 font-mono text-xs text-dark-500 hover:text-dark-300 transition-colors shrink-0"
      title={`Copy session ID: ${sessionId}`}
    >
      <span className="truncate">{short ? `${sessionId.slice(0, 8)}...` : sessionId}</span>
      {copied ? <Check size={12} className="text-green-400 shrink-0" /> : <Copy size={12} className="shrink-0" />}
    </button>
  );
}

interface SessionBrowserProps {
  projectId: string;
  initialSession?: { id: string; runner: Runner; model?: string; relatedIds?: string[] };
  onClose: () => void;
  onNavigateToTask?: (taskId: number) => void;
  onTaskCreated?: (task: Task) => void;
}

const HISTORY_RANGE_OPTIONS: Array<{ value: SessionHistoryRange; label: string }> = [
  { value: 24, label: '24h' },
  { value: 72, label: '3天' },
  { value: 120, label: '5天' },
  { value: 168, label: '7天' },
  { value: 720, label: '30天' },
  { value: 'all', label: '全部' },
];

function historyRangeLabel(range: SessionHistoryRange): string {
  return HISTORY_RANGE_OPTIONS.find((opt) => opt.value === range)?.label ?? `${range}h`;
}

export default function SessionBrowser({ projectId, initialSession, onClose, onNavigateToTask, onTaskCreated }: SessionBrowserProps) {
  const [selectedSession, setSelectedSession] = useState<{
    id: string;
    runner: Runner;
    model?: string;
    relatedIds?: string[];
    scrollToEntryId?: string;
  } | null>(initialSession ? {
    id: initialSession.id,
    runner: initialSession.runner,
    model: initialSession.model,
    relatedIds: initialSession.relatedIds,
  } : null);
  const [searchQuery, setSearchQuery] = useState('');
  const [historyRange, setHistoryRange] = useState<SessionHistoryRange>(24);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    previouslyFocusedRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    document.addEventListener('keydown', handleEscape);
    window.requestAnimationFrame(() => closeButtonRef.current?.focus());
    return () => {
      document.removeEventListener('keydown', handleEscape);
      previouslyFocusedRef.current?.focus();
    };
  }, [onClose]);

  return (
    <>
      {/* Backdrop */}
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 top-14 bg-black/30 z-30 backdrop-blur-sm"
        onClick={onClose}
      />
      {/* Panel */}
      <motion.div
        initial={{ x: '100%' }}
        animate={{ x: 0 }}
        exit={{ x: '100%' }}
        transition={{ type: 'spring', damping: 25, stiffness: 300 }}
        className="fixed right-0 top-14 bottom-0 w-full max-w-xl bg-dark-900 border-l border-dark-700 overflow-hidden flex flex-col z-40 shadow-2xl"
        role="dialog"
        aria-modal="true"
        aria-label="CLI sessions"
      >
        {selectedSession ? (
          <SessionDetailView
            projectId={projectId}
            runner={selectedSession.runner}
            model={selectedSession.model}
            sessionId={selectedSession.id}
            relatedSessionIds={selectedSession.relatedIds}
            scrollToEntryId={selectedSession.scrollToEntryId}
            onBack={() => setSelectedSession(null)}
            onClose={onClose}
            closeButtonRef={closeButtonRef}
            onNavigateToTask={onNavigateToTask}
            onTaskCreated={onTaskCreated}
          />
        ) : (
          <SessionListView
            projectId={projectId}
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            historyRange={historyRange}
            onHistoryRangeChange={setHistoryRange}
            onSelectSession={(id, runner, model, relatedIds, scrollToEntryId) =>
              setSelectedSession({ id, runner, model, relatedIds, scrollToEntryId })
            }
            onClose={onClose}
            closeButtonRef={closeButtonRef}
            onNavigateToTask={onNavigateToTask}
          />
        )}
      </motion.div>
    </>
  );
}

// --- Session List View ---

function SessionListView({
  projectId,
  searchQuery,
  onSearchChange,
  historyRange,
  onHistoryRangeChange,
  onSelectSession,
  onClose,
  closeButtonRef,
  onNavigateToTask,
}: {
  projectId: string;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  historyRange: SessionHistoryRange;
  onHistoryRangeChange: (range: SessionHistoryRange) => void;
  onSelectSession: (
    id: string,
    runner: Runner,
    model?: string,
    relatedIds?: string[],
    scrollToEntryId?: string,
  ) => void;
  onClose: () => void;
  closeButtonRef: RefObject<HTMLButtonElement>;
  onNavigateToTask?: (taskId: number) => void;
}) {
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const {
    data: activeSessions,
    refetch: refetchActive,
  } = useActiveSessions(projectId);
  const {
    data: sessions,
    isLoading: sessionsLoading,
    isFetching: sessionsFetching,
    isError: sessionsError,
    refetch: refetchSessions,
  } = useSessions(projectId, historyRange, true);
  const {
    data: searchResults,
    isLoading: searchLoading,
    isError: searchError,
    refetch: refetchSearch,
  } = useSessionSearch(projectId, debouncedQuery, historyRange);
  const { isConnected } = useWebSocket();

  useEffect(() => {
    if (!isConnected) return;
    refetchActive();
    refetchSessions();
  }, [isConnected, refetchActive, refetchSessions]);

  // Debounce search query
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(searchQuery), 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const isSearching = debouncedQuery.trim().length >= 2;
  const rangeLabel = historyRangeLabel(historyRange);

  // Flatten search results: one entry per matched message
  const flatResults = useMemo<FlatSearchResult[]>(() => {
    if (!searchResults) return [];
    const flat: FlatSearchResult[] = [];
    for (const r of searchResults) {
      const matches = r.matches ?? [];
      if (matches.length === 0 && r.matchedMessage) {
        // Backward compat: use deprecated single-match fields
        flat.push({
          sessionId: r.sessionId,
          runner: r.runner,
          model: r.model,
          firstPrompt: r.firstPrompt,
          lastModified: r.lastModified,
          fileSize: r.fileSize,
          gitBranch: r.gitBranch,
          linkedTaskId: r.linkedTaskId,
          relatedSessionIds: r.relatedSessionIds,
          match: { message: r.matchedMessage, entryId: r.matchedEntryId, context: [] },
        });
      } else {
        for (const m of matches) {
          flat.push({
            sessionId: r.sessionId,
            runner: r.runner,
            model: r.model,
            firstPrompt: r.firstPrompt,
            lastModified: r.lastModified,
            fileSize: r.fileSize,
            gitBranch: r.gitBranch,
            linkedTaskId: r.linkedTaskId,
            relatedSessionIds: r.relatedSessionIds,
            match: m,
          });
        }
      }
    }
    return flat;
  }, [searchResults]);

  // Merge active status indicators into loaded sessions
  const displaySessions = useMemo(() => {
    if (!sessions) return [];
    const activeIds = new Set(activeSessions?.map(s => `${s.runner}:${s.sessionId}`) ?? []);
    return sessions.map(s => ({
      ...s,
      isActive: activeIds.has(`${s.runner}:${s.sessionId}`) || s.isActive,
    }));
  }, [sessions, activeSessions]);

  const activeCount = useMemo(
    () => displaySessions.filter((s) => s.isActive).length || (activeSessions?.length ?? 0),
    [displaySessions, activeSessions],
  );

  const nextExpandRange: SessionHistoryRange | null = historyRange === 24
    ? 72
    : historyRange === 72
      ? 168
      : historyRange === 120
        ? 168
        : historyRange === 168
          ? 720
          : historyRange === 720
            ? 'all'
            : null;

  return (
    <>
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-dark-700">
        <div className="flex items-center gap-2">
          <h2 className="text-lg font-semibold text-dark-100">CLI Sessions</h2>
          {!isSearching && sessionsFetching && !sessionsLoading && (
            <Loader2 size={14} className="text-dark-400 animate-spin" />
          )}
        </div>
        <button ref={closeButtonRef} onClick={onClose} className="p-1 text-dark-400 hover:text-dark-100" aria-label="Close CLI sessions">
          <X size={20} />
        </button>
      </div>

      {/* Search + History Range Selector */}
      <div className="px-4 py-2.5 border-b border-dark-700 space-y-2">
        <div className="relative">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-dark-500" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={historyRange === 'all' ? 'Search all messages...' : `Search messages (${rangeLabel})...`}
            className="w-full pl-9 pr-3 py-2 bg-dark-800 border border-dark-700 rounded-lg text-dark-200 text-sm placeholder-dark-500 focus:outline-none focus:border-primary-500"
          />
          {searchLoading && isSearching && (
            <Loader2 size={16} className="absolute right-3 top-1/2 -translate-y-1/2 text-dark-500 animate-spin" />
          )}
        </div>
        <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label="History time range">
          <span className="inline-flex items-center gap-1 text-xs text-dark-500 mr-0.5">
            <Clock size={12} />
            范围
          </span>
          {HISTORY_RANGE_OPTIONS.map((option) => {
            const selected = historyRange === option.value;
            return (
              <button
                key={String(option.value)}
                type="button"
                onClick={() => onHistoryRangeChange(option.value)}
                aria-pressed={selected}
                className={`px-2 py-0.5 rounded text-xs font-medium border transition-colors ${
                  selected
                    ? 'bg-primary-500/20 text-primary-300 border-primary-500/40'
                    : 'bg-dark-800 text-dark-400 border-dark-700 hover:text-dark-200 hover:border-dark-600'
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* List */}
      <div className="flex-1 overflow-y-auto">
        {isSearching ? (
          // Search results mode
          searchLoading ? (
            <div className="p-4 space-y-3">
              {[1, 2, 3].map(i => (
                <div key={i} className="animate-pulse bg-dark-800 rounded-lg p-4 space-y-2">
                  <div className="h-4 bg-dark-700 rounded w-3/4" />
                  <div className="h-3 bg-dark-700 rounded w-1/2" />
                </div>
              ))}
            </div>
          ) : searchError ? (
            <div className="p-8 text-center">
              <p className="text-red-400 text-sm mb-3">Could not search sessions</p>
              <button onClick={() => refetchSearch()} className="btn btn-secondary text-sm">Try again</button>
            </div>
          ) : flatResults.length === 0 ? (
            <div className="p-8 text-center space-y-3">
              <p className="text-dark-500 text-sm">
                No messages match "{debouncedQuery}"{historyRange === 'all' ? '' : ` in ${rangeLabel}`}
              </p>
              {historyRange !== 'all' && (
                <div className="flex items-center justify-center gap-2">
                  {nextExpandRange && nextExpandRange !== 'all' && (
                    <button
                      type="button"
                      onClick={() => onHistoryRangeChange(nextExpandRange)}
                      className="btn btn-secondary text-xs"
                    >
                      扩大到 {historyRangeLabel(nextExpandRange)}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onHistoryRangeChange('all')}
                    className="btn btn-secondary text-xs"
                  >
                    搜索全部历史
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="p-2 space-y-1">
              {flatResults.map(result => (
                <SearchResultItem
                  key={`${result.runner}:${result.sessionId}-${result.match.entryId}`}
                  result={result}
                  query={debouncedQuery}
                  onSelect={() => onSelectSession(
                    result.sessionId,
                    result.runner,
                    result.model,
                    result.relatedSessionIds,
                    result.match.entryId
                  )}
                  onNavigateToTask={onNavigateToTask}
                />
              ))}
            </div>
          )
        ) : (
          // Normal browse mode
          sessionsLoading ? (
            <div className="p-4 space-y-3">
              {[1, 2, 3].map(i => (
                <div key={i} className="animate-pulse bg-dark-800 rounded-lg p-4 space-y-2">
                  <div className="h-4 bg-dark-700 rounded w-3/4" />
                  <div className="h-3 bg-dark-700 rounded w-1/2" />
                </div>
              ))}
            </div>
          ) : sessionsError ? (
            <div className="p-8 text-center">
              <p className="text-red-400 text-sm mb-3">Could not load sessions</p>
              <button
                onClick={() => refetchSessions()}
                className="btn btn-secondary text-sm"
              >
                Try again
              </button>
            </div>
          ) : displaySessions.length === 0 ? (
            <div className="p-8 text-center space-y-3">
              <p className="text-dark-500 text-sm">
                {historyRange === 'all' ? 'No sessions found' : `过去 ${rangeLabel} 内没有历史 session`}
              </p>
              {historyRange !== 'all' && (
                <div className="flex items-center justify-center gap-2 flex-wrap">
                  {nextExpandRange && nextExpandRange !== 'all' && (
                    <button
                      type="button"
                      onClick={() => onHistoryRangeChange(nextExpandRange)}
                      className="btn btn-secondary text-xs"
                    >
                      加载过去 {historyRangeLabel(nextExpandRange)}
                    </button>
                  )}
                  {historyRange !== 168 && nextExpandRange !== 168 && (
                    <button
                      type="button"
                      onClick={() => onHistoryRangeChange(168)}
                      className="btn btn-secondary text-xs"
                    >
                      加载过去 7天
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onHistoryRangeChange('all')}
                    className="btn btn-secondary text-xs"
                  >
                    加载全部
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="p-2 space-y-1">
              {displaySessions.map(session => (
                <button
                  key={`${session.runner}:${session.sessionId}`}
                  onClick={() => onSelectSession(
                    session.sessionId,
                    session.runner,
                    session.model,
                    session.relatedSessionIds,
                  )}
                  className="w-full text-left p-3 rounded-lg hover:bg-dark-800 transition-colors group"
                >
                  <div className="flex items-start gap-2">
                    {session.isActive && (
                      <span className="mt-1.5 shrink-0 relative flex h-2.5 w-2.5">
                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75" />
                        <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-green-500" />
                      </span>
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="text-dark-200 text-sm line-clamp-2 mb-2">
                        {session.firstPrompt}
                      </p>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-dark-500">
                        <CopySessionId sessionId={session.sessionId} short />
                        <RunnerBadge runner={session.runner} />
                        <span className="flex items-center gap-1">
                          <Clock size={12} />
                          {formatRelativeTime(session.lastModified)}
                        </span>
                        {session.gitBranch && (
                          <span className="flex items-center gap-1">
                            <GitBranch size={12} />
                            {session.gitBranch}
                          </span>
                        )}
                        <span>{formatFileSize(session.fileSize)}</span>
                        {session.relatedSessionIds && session.relatedSessionIds.length > 1 && (
                          <span className="text-dark-400">
                            {session.relatedSessionIds.length} sessions
                          </span>
                        )}
                        {session.linkedTaskId && (
                          <span
                            className="flex items-center gap-1 text-primary-400 hover:text-primary-300"
                            onClick={(e) => {
                              e.stopPropagation();
                              onNavigateToTask?.(session.linkedTaskId!);
                            }}
                          >
                            <ExternalLink size={12} />
                            Task #{session.linkedTaskId}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )
        )}
      </div>

      {/* Footer */}
      <div className="px-4 py-2 border-t border-dark-700 text-xs text-dark-500 flex items-center justify-between">
        <span>
          {isSearching
            ? `${flatResults.length} match${flatResults.length !== 1 ? 'es' : ''} in ${searchResults?.length ?? 0} session${(searchResults?.length ?? 0) !== 1 ? 's' : ''} · ${rangeLabel}`
            : `${displaySessions.length} session${displaySessions.length !== 1 ? 's' : ''} · ${rangeLabel}`
          }
        </span>
        {activeCount > 0 && (
          <span className="inline-flex items-center gap-1.5 text-green-400">
            <span className="inline-flex rounded-full h-2 w-2 bg-green-500" />
            {activeCount} active
          </span>
        )}
      </div>
    </>
  );
}

// --- Search Result Item ---

function SearchResultItem({ result, query, onSelect, onNavigateToTask }: {
  result: FlatSearchResult;
  query: string;
  onSelect: () => void;
  onNavigateToTask?: (taskId: number) => void;
}) {
  const { match } = result;
  const contextBefore = match.context?.filter(c => c.type === 'output').slice(0, 1);
  const contextAfter = match.context?.filter(c => c.type === 'output').slice(-1);

  return (
    <button
      onClick={onSelect}
      className="w-full text-left p-3 rounded-lg hover:bg-dark-800 transition-colors group"
    >
      <div className="min-w-0">
        {/* Session title (firstPrompt) */}
        <div className="flex items-center gap-2 mb-1.5">
          <p className="text-dark-400 text-xs line-clamp-1 min-w-0 flex-1">
            {result.firstPrompt}
          </p>
          <CopySessionId sessionId={result.sessionId} short />
          <RunnerBadge runner={result.runner} />
        </div>

        {/* Context block: before → matched message → after */}
        <div className="space-y-0.5 mb-2">
          {/* Context before (assistant response) */}
          {contextBefore && contextBefore.length > 0 && (
            <p className="text-dark-500 text-xs line-clamp-1 pl-2 border-l-2 border-dark-700">
              {contextBefore[0].content}
            </p>
          )}

          {/* Matched user message with highlight */}
          <div className="bg-dark-800/50 rounded px-2 py-1.5 border-l-2 border-yellow-500/50">
            <p className="text-dark-200 text-sm line-clamp-3 break-words">
              <HighlightText text={match.message} query={query} />
            </p>
          </div>

          {/* Context after (assistant response) */}
          {contextAfter && contextAfter.length > 0 && contextAfter[0] !== contextBefore?.[0] && (
            <p className="text-dark-500 text-xs line-clamp-1 pl-2 border-l-2 border-dark-700">
              {contextAfter[0].content}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-dark-500">
          <span className="flex items-center gap-1">
            <Clock size={12} />
            {formatRelativeTime(result.lastModified)}
          </span>
          {result.gitBranch && (
            <span className="flex items-center gap-1">
              <GitBranch size={12} />
              {result.gitBranch}
            </span>
          )}
          <span>{formatFileSize(result.fileSize)}</span>
          {result.linkedTaskId && (
            <span
              className="flex items-center gap-1 text-primary-400 hover:text-primary-300"
              onClick={(e) => {
                e.stopPropagation();
                onNavigateToTask?.(result.linkedTaskId!);
              }}
            >
              <ExternalLink size={12} />
              Task #{result.linkedTaskId}
            </span>
          )}
        </div>
      </div>
    </button>
  );
}

// --- Session Detail View ---

function SessionDetailView({ projectId, runner, model, sessionId, relatedSessionIds, scrollToEntryId, onBack, onClose, closeButtonRef, onNavigateToTask, onTaskCreated }: {
  projectId: string;
  runner: Runner;
  model?: string;
  sessionId: string;
  relatedSessionIds?: string[];
  scrollToEntryId?: string;
  onBack: () => void;
  onClose: () => void;
  closeButtonRef: RefObject<HTMLButtonElement>;
  onNavigateToTask?: (taskId: number) => void;
  onTaskCreated?: (task: Task) => void;
}) {
  const {
    data: detail,
    isLoading,
    isError: detailError,
    refetch: refetchDetail,
  } = useSessionDetail(projectId, runner, sessionId, relatedSessionIds);
  const containerRef = useRef<HTMLDivElement>(null);
  const [autoScroll, setAutoScroll] = useState(false);
  const [adopting, setAdopting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasScrolledToEntry = useRef(false);

  const timeline: TimelineItem[] = useMemo(() => {
    if (!detail) return [];
    return detail.entries.map(e => ({
      ...e,
      toolStatus: e.type === 'tool_use' ? 'completed' as const : undefined,
    }));
  }, [detail]);

  const grouped = useMemo(() => groupTimeline(timeline), [timeline]);

  // Scroll to matched entry after timeline loads
  useEffect(() => {
    if (!scrollToEntryId || !detail || hasScrolledToEntry.current) return;
    hasScrolledToEntry.current = true;

    // Small delay to let DOM render
    requestAnimationFrame(() => {
      setTimeout(() => {
        const container = containerRef.current;
        if (!container) return;

        // Try exact match first, then suffix match for merged sessions
        // (search returns "user-0" but merged detail uses "abc12345-user-0")
        let el = container.querySelector(`[data-entry-id="${scrollToEntryId}"]`);
        if (!el) {
          const all = container.querySelectorAll('[data-entry-id]');
          for (const candidate of all) {
            const id = candidate.getAttribute('data-entry-id') || '';
            if (id.endsWith(`-${scrollToEntryId}`) || id === scrollToEntryId) {
              el = candidate;
              break;
            }
          }
        }
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          // Brief highlight flash
          el.classList.add('ring-2', 'ring-yellow-500/50', 'rounded-lg');
          setTimeout(() => {
            el!.classList.remove('ring-2', 'ring-yellow-500/50', 'rounded-lg');
          }, 3000);
        }
      }, 100);
    });
  }, [scrollToEntryId, detail]);

  const handleScroll = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const { scrollTop, scrollHeight, clientHeight } = container;
    const isAtBottom = scrollHeight - scrollTop - clientHeight <= 80;
    setAutoScroll(!isAtBottom && scrollTop > 0);
  }, []);

  const handleContinue = async () => {
    if (adopting) return;
    setAdopting(true);
    setError(null);
    try {
      const task = await adoptSession(projectId, runner, sessionId, relatedSessionIds, model);
      // Close the browser and open the adopted conversation (sidebar + center).
      onClose();
      onTaskCreated?.(task);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to continue session');
    } finally {
      setAdopting(false);
    }
  };

  return (
    <>
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-dark-700">
        <div className="flex items-center gap-2 min-w-0">
          <button onClick={onBack} className="p-1 text-dark-400 hover:text-dark-100 shrink-0" aria-label="Back to session list">
            <ArrowLeft size={18} />
          </button>
          <CopySessionId sessionId={sessionId} short />
          <RunnerBadge runner={runner} />
          {detail?.linkedTaskId && (
            <button
              onClick={() => {
                onClose();
                onNavigateToTask?.(detail.linkedTaskId!);
              }}
              className="px-2 py-0.5 bg-primary-500/20 text-primary-400 rounded text-xs hover:bg-primary-500/30 shrink-0"
            >
              Task #{detail.linkedTaskId}
            </button>
          )}
        </div>
        <button ref={closeButtonRef} onClick={onClose} className="p-1 text-dark-400 hover:text-dark-100" aria-label="Close CLI sessions">
          <X size={20} />
        </button>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-hidden flex flex-col min-h-0">
        {isLoading ? (
          <div className="p-4 space-y-3 flex-1">
            {[1, 2, 3].map(i => (
              <div key={i} className="animate-pulse bg-dark-800 rounded-lg p-4 space-y-2">
                <div className="h-4 bg-dark-700 rounded w-3/4" />
                <div className="h-3 bg-dark-700 rounded w-full" />
                <div className="h-3 bg-dark-700 rounded w-2/3" />
              </div>
            ))}
          </div>
        ) : detailError ? (
          <div className="p-8 text-center">
            <p className="text-red-400 text-sm mb-3">Could not load this session</p>
            <button onClick={() => refetchDetail()} className="btn btn-secondary text-sm">Try again</button>
          </div>
        ) : timeline.length === 0 ? (
          <div className="p-8 text-center text-dark-500">
            No conversation content found
          </div>
        ) : (
          <>
            <div className="px-4 pt-4 pb-2 flex-shrink-0">
              <h3 className="text-xs font-medium text-dark-500 uppercase">
                Conversation ({timeline.length} items)
              </h3>
            </div>
            <div className="relative flex-1 min-h-0 px-4 pb-4">
              <div
                ref={containerRef}
                onScroll={handleScroll}
                className="bg-dark-800 rounded-lg h-full overflow-y-auto"
              >
                <TimelineView
                  grouped={grouped}
                  userMessageLabel={() => 'Prompt'}
                />
              </div>
              {/* Scroll-to-bottom button */}
              {autoScroll && (
                <button
                  onClick={() => {
                    const container = containerRef.current;
                    if (container) {
                      container.scrollTop = container.scrollHeight;
                    }
                    setAutoScroll(false);
                  }}
                  className="absolute bottom-6 right-6 p-2 bg-primary-600 hover:bg-primary-500 text-white rounded-full shadow-lg transition-colors"
                  title="Scroll to bottom"
                >
                  <ArrowDown size={16} />
                </button>
              )}
            </div>
          </>
        )}
      </div>

      {/* Continue action — adopt this session into the conversation view */}
      {!isLoading && timeline.length > 0 && (
        <div className="p-4 border-t border-dark-700 flex-shrink-0">
          {error && (
            <div className="text-red-400 text-xs mb-2">{error}</div>
          )}
          <button
            type="button"
            onClick={handleContinue}
            disabled={adopting}
            className="btn btn-primary w-full flex items-center justify-center gap-2 disabled:opacity-50"
          >
            {adopting ? <Loader2 size={16} className="animate-spin" /> : <Play size={16} />}
            继续
          </button>
          <p className="text-xs text-dark-600 mt-1.5 text-center">
            移入左侧对话列表，历史记录显示在中间，可继续对话
          </p>
        </div>
      )}
    </>
  );
}
