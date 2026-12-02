import assert from 'node:assert/strict';
import { mkdtemp, mkdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  clearSessionMetadataCache,
  getSessionDetail,
  getSessionDetailWithMeta,
  listSessions,
  searchSessions,
} from '../src/sessions.js';

async function writeJsonl(filePath: string, records: unknown[]): Promise<void> {
  await mkdir(join(filePath, '..'), { recursive: true });
  await writeFile(filePath, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
}

describe('multi-runner session browsing', () => {
  it('discovers and parses Claude, tClaude, Codex, tCodex, Qwen, and Docker Claude sessions', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'ccm-sessions-'));
    const projectPath = '/workspace/demo-project';
    const projectHash = projectPath.replace(/[^a-zA-Z0-9]/g, '-');
    const timestamp = '2026-08-23T12:00:00.000Z';

    await writeJsonl(join(homeDir, '.claude', 'projects', projectHash, '11111111-1111-4111-8111-111111111111.jsonl'), [
      {
        type: 'user',
        sessionId: '11111111-1111-4111-8111-111111111111',
        timestamp,
        cwd: projectPath,
        gitBranch: 'main',
        message: { content: 'Claude prompt' },
      },
      {
        type: 'assistant',
        sessionId: '11111111-1111-4111-8111-111111111111',
        timestamp,
        cwd: projectPath,
        message: { model: 'claude-opus-5', content: [{ type: 'text', text: 'Claude answer' }] },
      },
    ]);

    await writeJsonl(join(homeDir, '.claude', 'projects', projectHash, '22222222-2222-4222-8222-222222222222.jsonl'), [
      {
        type: 'user',
        sessionId: '22222222-2222-4222-8222-222222222222',
        timestamp,
        cwd: projectPath,
        message: { content: 'Grok prompt' },
      },
      {
        type: 'assistant',
        sessionId: '22222222-2222-4222-8222-222222222222',
        timestamp,
        cwd: projectPath,
        message: { model: 'distill-grok/api_xai_grok-4.6', content: [{ type: 'text', text: 'Grok answer' }] },
      },
    ]);

    await writeJsonl(join(homeDir, '.tclaude', 'projects', projectHash, '33333333-3333-4333-8333-333333333333.jsonl'), [
      {
        type: 'user',
        sessionId: '33333333-3333-4333-8333-333333333333',
        timestamp,
        cwd: projectPath,
        message: { content: 'tClaude prompt' },
      },
      {
        type: 'assistant',
        sessionId: '33333333-3333-4333-8333-333333333333',
        timestamp,
        cwd: projectPath,
        message: { model: 'claude-opus-5', content: [{ type: 'text', text: 'tClaude answer' }] },
      },
    ]);

    const codexRecords = (sessionId: string, prompt: string, answer: string) => [
      {
        type: 'session_meta',
        timestamp,
        payload: { session_id: sessionId, cwd: projectPath, git: { branch: 'main' } },
      },
      { type: 'turn_context', timestamp, payload: { model: 'gpt-test' } },
      { type: 'event_msg', timestamp, payload: { type: 'user_message', message: prompt } },
      {
        type: 'response_item',
        timestamp,
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: answer }],
        },
      },
    ];
    await writeJsonl(join(homeDir, '.codex', 'sessions', '2026', '08', '23', 'rollout-codex.jsonl'),
      codexRecords('44444444-4444-4444-8444-444444444444', 'Codex prompt', 'Codex answer'));
    await writeJsonl(join(homeDir, '.tcodex', 'sessions', '2026', '08', '23', 'rollout-tcodex.jsonl'),
      codexRecords('55555555-5555-4555-8555-555555555555', 'tCodex prompt', 'tCodex answer'));

    await writeJsonl(join(homeDir, '.qwen', 'projects', projectHash, 'chats', '66666666-6666-4666-8666-666666666666.jsonl'), [
      {
        uuid: 'qwen-user',
        parentUuid: null,
        sessionId: '66666666-6666-4666-8666-666666666666',
        timestamp,
        type: 'user',
        cwd: projectPath,
        gitBranch: 'main',
        version: 'test',
        message: { role: 'user', parts: [{ text: 'Qwen prompt' }] },
      },
      {
        uuid: 'qwen-assistant',
        parentUuid: 'qwen-user',
        sessionId: '66666666-6666-4666-8666-666666666666',
        timestamp,
        type: 'assistant',
        cwd: projectPath,
        version: 'test',
        model: 'qwen-test',
        message: { role: 'model', parts: [{ text: 'Qwen answer' }] },
      },
    ]);

    const dockerSessionsDir = join(homeDir, 'docker-sessions');
    await writeJsonl(join(
      dockerSessionsDir,
      'project-1',
      '.claude',
      'projects',
      '-workspace',
      '77777777-7777-4777-8777-777777777777.jsonl',
    ), [
      {
        type: 'user',
        sessionId: '77777777-7777-4777-8777-777777777777',
        timestamp,
        cwd: '/workspace',
        message: { content: 'Docker prompt' },
      },
      {
        type: 'assistant',
        sessionId: '77777777-7777-4777-8777-777777777777',
        timestamp,
        cwd: '/workspace',
        message: { model: 'claude-opus-5', content: [{ type: 'text', text: 'Docker answer' }] },
      },
    ]);

    const options = { homeDir, projectId: 'project-1', dockerSessionsDir };
    const sessions = await listSessions(projectPath, options);
    assert.deepEqual(
      new Set(sessions.map((session) => session.runner)),
      new Set(['claude', 'claude-grok', 'tclaude', 'codex', 'tcodex', 'qwen']),
    );
    assert.equal(sessions.find((session) => session.runner === 'claude-grok')?.model, 'grok-4.6');
    assert.ok(sessions.some((session) => session.firstPrompt === 'Docker prompt'));

    const detail = await getSessionDetail(
      projectPath,
      'tcodex',
      '55555555-5555-4555-8555-555555555555',
      undefined,
      options,
    );
    assert.ok(detail?.some((entry) => entry.type === 'user_message' && entry.content === 'tCodex prompt'));
    assert.ok(detail?.some((entry) => entry.type === 'output' && entry.content === 'tCodex answer'));

    const search = await searchSessions(projectPath, 'Qwen prompt', options);
    assert.equal(search.length, 1);
    assert.equal(search[0].runner, 'qwen');
  });

  it('matches tClaude and tCodex history through an equivalent project symlink', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'ccm-session-alias-'));
    const realProject = join(homeDir, 'projects', 'video_reward');
    const aliasProject = join(homeDir, 'video_reward-link');
    await mkdir(realProject, { recursive: true });
    await symlink(realProject, aliasProject);
    const projectHash = realProject.replace(/[^a-zA-Z0-9]/g, '-');
    const timestamp = '2026-09-30T12:00:00.000Z';

    await writeJsonl(join(
      homeDir,
      '.tclaude',
      'projects',
      projectHash,
      '88888888-8888-4888-8888-888888888888.jsonl',
    ), [{
      type: 'user',
      sessionId: '88888888-8888-4888-8888-888888888888',
      timestamp,
      cwd: realProject,
      message: { content: 'Aliased tClaude prompt' },
    }]);
    await writeJsonl(join(
      homeDir,
      '.tcodex',
      'sessions',
      '2026',
      '09',
      '30',
      'rollout-alias.jsonl',
    ), [
      {
        type: 'session_meta',
        timestamp,
        payload: {
          session_id: '99999999-9999-4999-8999-999999999999',
          cwd: realProject,
        },
      },
      {
        type: 'event_msg',
        timestamp,
        payload: { type: 'user_message', message: 'Aliased tCodex prompt' },
      },
    ]);

    const sessions = await listSessions(aliasProject, { homeDir });
    assert.ok(sessions.some((session) =>
      session.runner === 'tclaude' && session.firstPrompt === 'Aliased tClaude prompt'
    ));
    assert.ok(sessions.some((session) =>
      session.runner === 'tcodex' && session.firstPrompt === 'Aliased tCodex prompt'
    ));
  });

  it('keeps a tCodex conversation separate from the subagent threads it spawned', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'ccm-session-subagent-'));
    const projectPath = '/workspace/subagent-project';
    const parentId = '01a00000-0000-7000-8000-000000000001';
    const childId = '01a00000-0000-7000-8000-000000000002';
    const thread = (id: string, extra: Record<string, unknown>, prompt: string, timestamp: string) => [
      {
        type: 'session_meta',
        timestamp,
        payload: { session_id: parentId, id, cwd: projectPath, ...extra },
      },
      { type: 'event_msg', timestamp, payload: { type: 'user_message', message: prompt } },
    ];
    await writeJsonl(join(homeDir, '.tcodex', 'sessions', '2026', '10', '01', 'rollout-parent.jsonl'),
      thread(parentId, { source: 'cli' }, 'Parent prompt', '2026-10-01T10:00:00.000Z'));
    await writeJsonl(join(homeDir, '.tcodex', 'sessions', '2026', '10', '01', 'rollout-child.jsonl'),
      thread(childId, {
        forked_from_id: parentId,
        thread_source: 'subagent',
        source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: 1 } } },
      }, 'Subagent task', '2026-10-01T10:05:00.000Z'));

    const sessions = await listSessions(projectPath, { homeDir });
    assert.deepEqual(
      sessions.map((session) => [session.sessionId, session.firstPrompt]),
      [[parentId, 'Parent prompt']],
    );
    const detail = await getSessionDetail(projectPath, 'tcodex', parentId, undefined, { homeDir });
    assert.deepEqual(
      detail?.filter((entry) => entry.type === 'user_message').map((entry) => entry.content),
      ['Parent prompt'],
    );
  });

  it('filters listed and searched sessions by maxAgeMs before reading old files', async () => {
    clearSessionMetadataCache();
    const homeDir = await mkdtemp(join(tmpdir(), 'ccm-session-age-'));
    const projectPath = '/workspace/age-project';
    const projectHash = projectPath.replace(/[^a-zA-Z0-9]/g, '-');
    const now = Date.now();
    const hourMs = 3_600_000;

    const recentFile = join(homeDir, '.claude', 'projects', projectHash, 'aaaaaaaa-1111-4111-8111-111111111111.jsonl');
    const fourDayFile = join(homeDir, '.codex', 'sessions', '2026', '11', '28', 'rollout-2026-11-28-bbbbbbbb-2222-4222-8222-222222222222.jsonl');
    const tenDayFile = join(homeDir, '.claude', 'projects', projectHash, 'cccccccc-3333-4333-8333-333333333333.jsonl');

    await writeJsonl(recentFile, [{
      type: 'user',
      sessionId: 'aaaaaaaa-1111-4111-8111-111111111111',
      timestamp: new Date(now - 2 * hourMs).toISOString(),
      cwd: projectPath,
      message: { content: 'Recent needle prompt' },
    }]);
    await writeJsonl(fourDayFile, [
      {
        type: 'session_meta',
        timestamp: new Date(now - 96 * hourMs).toISOString(),
        payload: { id: 'bbbbbbbb-2222-4222-8222-222222222222', cwd: projectPath },
      },
      { type: 'turn_context', timestamp: new Date(now - 96 * hourMs).toISOString(), payload: { model: 'gpt-6-test' } },
      { type: 'event_msg', timestamp: new Date(now - 96 * hourMs).toISOString(), payload: { type: 'user_message', message: 'Four-day needle prompt' } },
    ]);
    await writeJsonl(tenDayFile, [{
      type: 'user',
      sessionId: 'cccccccc-3333-4333-8333-333333333333',
      timestamp: new Date(now - 240 * hourMs).toISOString(),
      cwd: projectPath,
      message: { content: 'Ten-day needle prompt' },
    }]);

    await utimes(recentFile, new Date(now - 2 * hourMs), new Date(now - 2 * hourMs));
    await utimes(fourDayFile, new Date(now - 96 * hourMs), new Date(now - 96 * hourMs));
    await utimes(tenDayFile, new Date(now - 240 * hourMs), new Date(now - 240 * hourMs));

    const last24h = await listSessions(projectPath, { homeDir, maxAgeMs: 24 * hourMs });
    assert.deepEqual(last24h.map((s) => s.sessionId), ['aaaaaaaa-1111-4111-8111-111111111111']);

    const last5d = await listSessions(projectPath, { homeDir, maxAgeMs: 120 * hourMs });
    assert.deepEqual(
      last5d.map((s) => s.sessionId),
      ['aaaaaaaa-1111-4111-8111-111111111111', 'bbbbbbbb-2222-4222-8222-222222222222'],
    );

    const all = await listSessions(projectPath, { homeDir });
    assert.equal(all.length, 3);

    const search24h = await searchSessions(projectPath, 'needle', { homeDir, maxAgeMs: 24 * hourMs });
    assert.deepEqual(search24h.map((s) => s.sessionId), ['aaaaaaaa-1111-4111-8111-111111111111']);

    const searchAll = await searchSessions(projectPath, 'needle', { homeDir });
    assert.equal(searchAll.length, 3);

    const detailWithMeta = await getSessionDetailWithMeta(
      projectPath,
      'codex',
      'bbbbbbbb-2222-4222-8222-222222222222',
      undefined,
      { homeDir },
    );
    assert.equal(detailWithMeta?.model, 'gpt-6-test');
    assert.equal(detailWithMeta?.entries[0]?.content, 'Four-day needle prompt');
  });

  it('uses Codex state_5.sqlite index when present and skips subagents and missing rollouts', async () => {
    clearSessionMetadataCache();
    let DatabaseSync: (new (path: string) => { exec: (sql: string) => void; close: () => void }) | null = null;
    try {
      const mod = await import('node:sqlite' as string);
      DatabaseSync = mod.DatabaseSync;
    } catch {
      return;
    }
    if (!DatabaseSync) return;

    const homeDir = await mkdtemp(join(tmpdir(), 'ccm-session-sqlite-'));
    const projectPath = '/workspace/sqlite-project';
    const now = Date.now();
    const hourMs = 3_600_000;

    const liveId = '01a20000-0000-7000-8000-000000000001';
    const oldId = '01a20000-0000-7000-8000-000000000002';
    const subId = '01a20000-0000-7000-8000-000000000003';
    const missingId = '01a20000-0000-7000-8000-000000000004';
    const sdkBatchId = '01a20000-0000-7000-8000-000000000005';
    const execBatchId = '01a20000-0000-7000-8000-000000000006';
    const livePath = join(homeDir, '.codex', 'sessions', '2026', '12', '02', `rollout-${liveId}.jsonl`);
    const oldPath = join(homeDir, '.codex', 'sessions', '2026', '11', '25', `rollout-${oldId}.jsonl`);
    const subPath = join(homeDir, '.codex', 'sessions', '2026', '12', '02', `rollout-${subId}.jsonl`);
    const sdkBatchPath = join(homeDir, '.codex', 'sessions', '2026', '12', '02', `rollout-${sdkBatchId}.jsonl`);
    const execBatchPath = join(homeDir, '.codex', 'sessions', '2026', '12', '02', `rollout-${execBatchId}.jsonl`);

    await writeJsonl(livePath, [
      { type: 'session_meta', timestamp: new Date(now - hourMs).toISOString(), payload: { id: liveId, cwd: projectPath } },
      { type: 'turn_context', timestamp: new Date(now - hourMs).toISOString(), payload: { model: 'gpt-6.2-sol' } },
      { type: 'event_msg', timestamp: new Date(now - hourMs).toISOString(), payload: { type: 'user_message', message: 'Live SQLite prompt' } },
    ]);
    await writeJsonl(oldPath, [
      { type: 'session_meta', timestamp: new Date(now - 120 * hourMs).toISOString(), payload: { id: oldId, cwd: projectPath } },
      { type: 'event_msg', timestamp: new Date(now - 120 * hourMs).toISOString(), payload: { type: 'user_message', message: 'Old SQLite prompt' } },
    ]);
    await writeJsonl(subPath, [
      { type: 'session_meta', timestamp: new Date(now - hourMs).toISOString(), payload: { id: subId, cwd: projectPath, thread_source: 'subagent' } },
      { type: 'event_msg', timestamp: new Date(now - hourMs).toISOString(), payload: { type: 'user_message', message: 'Subagent prompt' } },
    ]);
    await writeJsonl(sdkBatchPath, [
      { type: 'session_meta', timestamp: new Date(now - hourMs).toISOString(), payload: { id: sdkBatchId, cwd: projectPath, source: 'vscode', originator: 'codex_python_sdk' } },
      { type: 'event_msg', timestamp: new Date(now - hourMs).toISOString(), payload: { type: 'user_message', message: 'Batch SDK prompt' } },
    ]);
    await writeJsonl(execBatchPath, [
      { type: 'session_meta', timestamp: new Date(now - hourMs).toISOString(), payload: { id: execBatchId, cwd: projectPath, source: 'exec', originator: 'codex_exec' } },
      { type: 'event_msg', timestamp: new Date(now - hourMs).toISOString(), payload: { type: 'user_message', message: 'Exec probe prompt' } },
    ]);
    await utimes(livePath, new Date(now - hourMs), new Date(now - hourMs));
    await utimes(oldPath, new Date(now - 120 * hourMs), new Date(now - 120 * hourMs));
    await utimes(subPath, new Date(now - hourMs), new Date(now - hourMs));
    await utimes(sdkBatchPath, new Date(now - hourMs), new Date(now - hourMs));
    await utimes(execBatchPath, new Date(now - hourMs), new Date(now - hourMs));

    const db = new DatabaseSync(join(homeDir, '.codex', 'state_5.sqlite'));
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT NOT NULL,
        cwd TEXT NOT NULL,
        model TEXT,
        title TEXT,
        first_user_message TEXT,
        preview TEXT,
        git_branch TEXT,
        source TEXT,
        thread_source TEXT,
        originator TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      INSERT INTO threads VALUES
        ('${liveId}', '${livePath}', '${projectPath}', 'gpt-6.2-sol', 'Live SQLite title', 'Live SQLite prompt', '', 'main', 'vscode', 'user', 'Codex Desktop', 0, ${Math.floor((now - hourMs) / 1000)}, ${now - hourMs}),
        ('${oldId}', '${oldPath}', '${projectPath}', 'gpt-6.2-sol', 'Old SQLite title', 'Old SQLite prompt', '', 'main', 'vscode', 'user', 'Codex Desktop', 0, ${Math.floor((now - 120 * hourMs) / 1000)}, ${now - 120 * hourMs}),
        ('${subId}', '${subPath}', '${projectPath}', 'codex-auto-review', '', 'Subagent prompt', '', '', '{"subagent":{"other":"guardian"}}', 'subagent', 'Codex Desktop', 0, ${Math.floor((now - hourMs) / 1000)}, ${now - hourMs}),
        ('${missingId}', '${join(homeDir, '.codex', 'sessions', 'missing.jsonl')}', '${projectPath}', 'gpt-6.2-sol', 'Missing', 'Missing prompt', '', '', 'cli', 'user', 'codex-tui', 0, ${Math.floor((now - hourMs) / 1000)}, ${now - hourMs}),
        ('${sdkBatchId}', '${sdkBatchPath}', '${projectPath}', 'gpt-6.2-astra', 'Batch SDK', 'Batch SDK prompt', '', '', 'vscode', NULL, 'codex_python_sdk', 0, ${Math.floor((now - hourMs) / 1000)}, ${now - hourMs}),
        ('${execBatchId}', '${execBatchPath}', '${projectPath}', 'gpt-6.2-sol', 'Exec probe', 'Exec probe prompt', '', '', 'exec', 'user', 'codex_exec', 0, ${Math.floor((now - hourMs) / 1000)}, ${now - hourMs});
    `);
    db.close();

    const last24h = await listSessions(projectPath, { homeDir, maxAgeMs: 24 * hourMs });
    assert.deepEqual(last24h.map((s) => s.sessionId), [liveId]);
    assert.equal(last24h[0].model, 'gpt-6.2-sol');
    assert.equal(last24h[0].firstPrompt, 'Live SQLite prompt');

    const all = await listSessions(projectPath, { homeDir });
    assert.deepEqual(all.map((s) => s.sessionId), [liveId, oldId]);

    const detail = await getSessionDetailWithMeta(projectPath, 'codex', liveId, undefined, { homeDir });
    assert.equal(detail?.model, 'gpt-6.2-sol');
    assert.equal(detail?.entries[0]?.content, 'Live SQLite prompt');
  });

  it('excludes batch SDK, headless exec, guardian review, and Claude SDK/sidechain sessions', async () => {
    clearSessionMetadataCache();
    const homeDir = await mkdtemp(join(tmpdir(), 'ccm-session-batch-filter-'));
    const projectPath = '/workspace/batch-filter-project';
    const projectHash = projectPath.replace(/[^a-zA-Z0-9]/g, '-');
    const timestamp = new Date().toISOString();

    // Normal interactive Codex Desktop session -> KEEP
    const interactiveCodexId = '01a30000-0000-7000-8000-000000000001';
    await writeJsonl(join(homeDir, '.codex', 'sessions', '2026', '12', '02', `rollout-${interactiveCodexId}.jsonl`), [
      {
        type: 'session_meta',
        timestamp,
        payload: { id: interactiveCodexId, cwd: projectPath, source: 'vscode', originator: 'Codex Desktop', thread_source: 'user' },
      },
      { type: 'event_msg', timestamp, payload: { type: 'user_message', message: 'Normal interactive codex chat' } },
    ]);

    // Batch codex_python_sdk session -> EXCLUDE
    const sdkCodexId = '01a30000-0000-7000-8000-000000000002';
    await writeJsonl(join(homeDir, '.codex', 'sessions', '2026', '12', '02', `rollout-${sdkCodexId}.jsonl`), [
      {
        type: 'session_meta',
        timestamp,
        payload: { id: sdkCodexId, cwd: projectPath, source: 'vscode', originator: 'codex_python_sdk' },
      },
      { type: 'event_msg', timestamp, payload: { type: 'user_message', message: 'Batch SDK item #1' } },
    ]);

    // Headless codex exec batch session -> EXCLUDE
    const execCodexId = '01a30000-0000-7000-8000-000000000003';
    await writeJsonl(join(homeDir, '.codex', 'sessions', '2026', '12', '02', `rollout-${execCodexId}.jsonl`), [
      {
        type: 'session_meta',
        timestamp,
        payload: { id: execCodexId, cwd: projectPath, source: 'exec', originator: 'codex_exec' },
      },
      { type: 'event_msg', timestamp, payload: { type: 'user_message', message: 'Reply with PONG' } },
    ]);

    // Guardian review thread -> EXCLUDE
    const guardianId = '01a30000-0000-7000-8000-000000000004';
    await writeJsonl(join(homeDir, '.codex', 'sessions', '2026', '12', '02', `rollout-${guardianId}.jsonl`), [
      {
        type: 'session_meta',
        timestamp,
        payload: { id: guardianId, cwd: projectPath, source: { subagent: { other: 'guardian' } }, thread_source: 'guardian_review' },
      },
      { type: 'event_msg', timestamp, payload: { type: 'user_message', message: 'Guardian check' } },
    ]);

    // Normal interactive Claude CLI session -> KEEP
    const interactiveClaudeId = '11111111-2222-4333-8444-555555555551';
    await writeJsonl(join(homeDir, '.claude', 'projects', projectHash, `${interactiveClaudeId}.jsonl`), [
      {
        type: 'user',
        sessionId: interactiveClaudeId,
        timestamp,
        cwd: projectPath,
        entrypoint: 'cli',
        isSidechain: false,
        message: { content: 'Normal interactive claude chat' },
      },
    ]);

    // Claude Python SDK batch session -> EXCLUDE
    const sdkPyClaudeId = '11111111-2222-4333-8444-555555555552';
    await writeJsonl(join(homeDir, '.claude', 'projects', projectHash, `${sdkPyClaudeId}.jsonl`), [
      {
        type: 'user',
        sessionId: sdkPyClaudeId,
        timestamp,
        cwd: projectPath,
        entrypoint: 'sdk-py',
        message: { content: 'Batch claude sdk-py eval' },
      },
    ]);

    // Claude headless -p (sdk-cli) batch session -> EXCLUDE
    const sdkCliClaudeId = '11111111-2222-4333-8444-555555555553';
    await writeJsonl(join(homeDir, '.claude', 'projects', projectHash, `${sdkCliClaudeId}.jsonl`), [
      {
        type: 'user',
        sessionId: sdkCliClaudeId,
        timestamp,
        cwd: projectPath,
        entrypoint: 'sdk-cli',
        message: { content: 'Reply OK' },
      },
    ]);

    // Claude sidechain subagent -> EXCLUDE
    const sidechainClaudeId = '11111111-2222-4333-8444-555555555554';
    await writeJsonl(join(homeDir, '.claude', 'projects', projectHash, `${sidechainClaudeId}.jsonl`), [
      {
        type: 'user',
        sessionId: sidechainClaudeId,
        timestamp,
        cwd: projectPath,
        entrypoint: 'cli',
        isSidechain: true,
        message: { content: 'Sidechain task' },
      },
    ]);

    const sessions = await listSessions(projectPath, { homeDir });
    assert.deepEqual(
      new Set(sessions.map((s) => s.sessionId)),
      new Set([interactiveCodexId, interactiveClaudeId]),
    );

    const search = await searchSessions(projectPath, 'Batch', { homeDir });
    assert.equal(search.length, 0);

    // Explicit detail lookup still works if an existing task references an exec session.
    const detail = await getSessionDetailWithMeta(projectPath, 'codex', execCodexId, undefined, { homeDir });
    assert.equal(detail?.entries[0]?.content, 'Reply with PONG');
  });
});
