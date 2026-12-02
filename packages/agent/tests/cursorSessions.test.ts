import assert from 'node:assert/strict';
import { mkdtemp, mkdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  getCursorSessionDetail,
  listCursorSessions,
  searchCursorSessions,
} from '../src/cursorSessions.js';

async function writeJsonl(filePath: string, records: unknown[]): Promise<void> {
  await mkdir(join(filePath, '..'), { recursive: true });
  await writeFile(filePath, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
}

describe('Cursor history browsing', () => {
  it('reads Cursor IDE transcripts through an equivalent project symlink', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'ccm-cursor-history-'));
    const realProject = join(homeDir, 'projects', 'video_reward');
    const aliasProject = join(homeDir, 'video_reward-link');
    await mkdir(realProject, { recursive: true });
    await symlink(realProject, aliasProject);

    const storeName = realProject.replace(/[^a-zA-Z0-9]/g, '-').replace(/^-+|-+$/g, '');
    const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const transcript = join(
      homeDir,
      '.cursor',
      'projects',
      storeName,
      'agent-transcripts',
      sessionId,
      `${sessionId}.jsonl`,
    );
    await writeJsonl(transcript, [
      {
        role: 'user',
        message: {
          content: [{
            type: 'text',
            text: '<timestamp>Wednesday, Sep 30, 2026</timestamp>\n<user_query>Cursor prompt</user_query>',
          }],
        },
      },
      {
        role: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Cursor answer' },
            { type: 'tool_use', name: 'Shell', input: { command: 'pwd' } },
          ],
        },
      },
      { type: 'turn_ended', status: 'success' },
    ]);
    const chatMeta = join(homeDir, '.cursor', 'chats', 'workspace', sessionId, 'meta.json');
    await mkdir(join(chatMeta, '..'), { recursive: true });
    await writeFile(chatMeta, JSON.stringify({
      title: 'Cursor title',
      cwd: realProject,
      createdAtMs: 1_790_000_000_000,
      updatedAtMs: 1_790_000_001_000,
    }));

    const sessions = await listCursorSessions(aliasProject, false, { homeDir });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].runner, 'cursor');
    assert.equal(sessions[0].title, 'Cursor title');
    assert.equal(sessions[0].firstPrompt, 'Cursor prompt');

    const detail = await getCursorSessionDetail(aliasProject, sessionId, { homeDir });
    assert.ok(detail?.some((entry) => entry.type === 'output' && entry.content === 'Cursor answer'));
    assert.ok(detail?.some((entry) => entry.type === 'tool_use' && entry.toolName === 'Shell'));

    const search = await searchCursorSessions(aliasProject, 'Cursor prompt', { homeDir });
    assert.equal(search.length, 1);
    assert.equal(search[0].sessionId, sessionId);
  });

  it('does not attribute a subdirectory workspace to its parent project', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'ccm-cursor-parent-'));
    const parentProject = join(homeDir, 'work');
    const childProject = join(parentProject, 'generation');
    await mkdir(childProject, { recursive: true });
    const storeName = (path: string) => path.replace(/[^a-zA-Z0-9]/g, '-').replace(/^-+|-+$/g, '');
    const sessionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await writeJsonl(join(
      homeDir,
      '.cursor',
      'projects',
      storeName(childProject),
      'agent-transcripts',
      sessionId,
      `${sessionId}.jsonl`,
    ), [{ role: 'user', message: { content: [{ type: 'text', text: '<user_query>Child prompt</user_query>' }] } }]);

    assert.deepEqual(await listCursorSessions(parentProject, false, { homeDir }), []);
    assert.deepEqual(
      (await listCursorSessions(childProject, false, { homeDir })).map((session) => session.sessionId),
      [sessionId],
    );
  });

  it('filters Cursor sessions and searches by maxAgeMs', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'ccm-cursor-age-'));
    const projectPath = join(homeDir, 'proj');
    await mkdir(projectPath, { recursive: true });
    const storeName = projectPath.replace(/[^a-zA-Z0-9]/g, '-').replace(/^-+|-+$/g, '');
    const now = Date.now();
    const hourMs = 3_600_000;

    const recentId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const oldId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const recentPath = join(homeDir, '.cursor', 'projects', storeName, 'agent-transcripts', recentId, `${recentId}.jsonl`);
    const oldPath = join(homeDir, '.cursor', 'projects', storeName, 'agent-transcripts', oldId, `${oldId}.jsonl`);

    await writeJsonl(recentPath, [{ role: 'user', message: { content: [{ type: 'text', text: '<user_query>Recent cursor needle</user_query>' }] } }]);
    await writeJsonl(oldPath, [{ role: 'user', message: { content: [{ type: 'text', text: '<user_query>Old cursor needle</user_query>' }] } }]);
    await utimes(recentPath, new Date(now - 3 * hourMs), new Date(now - 3 * hourMs));
    await utimes(oldPath, new Date(now - 96 * hourMs), new Date(now - 96 * hourMs));

    const last24h = await listCursorSessions(projectPath, false, { homeDir, maxAgeMs: 24 * hourMs });
    assert.deepEqual(last24h.map((s) => s.sessionId), [recentId]);

    const last5d = await listCursorSessions(projectPath, false, { homeDir, maxAgeMs: 120 * hourMs });
    assert.deepEqual(last5d.map((s) => s.sessionId), [recentId, oldId]);

    const search24h = await searchCursorSessions(projectPath, 'needle', { homeDir, maxAgeMs: 24 * hourMs });
    assert.deepEqual(search24h.map((s) => s.sessionId), [recentId]);
  });

  it('excludes Cursor subagent and @cursor/sdk batch agent-* sessions from history listing', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'ccm-cursor-batch-'));
    const projectPath = join(homeDir, 'proj');
    await mkdir(projectPath, { recursive: true });
    const storeName = projectPath.replace(/[^a-zA-Z0-9]/g, '-').replace(/^-+|-+$/g, '');

    const normalId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const subagentId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const sdkBatchId = 'agent-12345678-1234-4123-8123-123456789abc';

    for (const [id, text] of [
      [normalId, 'Normal cursor chat'],
      [subagentId, 'Subagent cursor task'],
      [sdkBatchId, 'SDK batch cursor task'],
    ] as const) {
      await writeJsonl(
        join(homeDir, '.cursor', 'projects', storeName, 'agent-transcripts', id, `${id}.jsonl`),
        [{ role: 'user', message: { content: [{ type: 'text', text: `<user_query>${text}</user_query>` }] } }],
      );
    }

    const subMeta = join(homeDir, '.cursor', 'chats', 'ws', subagentId, 'meta.json');
    await mkdir(join(subMeta, '..'), { recursive: true });
    await writeFile(subMeta, JSON.stringify({ cwd: projectPath, isSubagent: true }));

    const sessions = await listCursorSessions(projectPath, false, { homeDir });
    assert.deepEqual(sessions.map((s) => s.sessionId), [normalId]);

    const search = await searchCursorSessions(projectPath, 'task', { homeDir });
    assert.equal(search.length, 0);

    // Explicit detail lookup still works for an adopted SDK session ID.
    const sdkDetail = await getCursorSessionDetail(projectPath, sdkBatchId, { homeDir });
    assert.equal(sdkDetail?.[0]?.content, 'SDK batch cursor task');
  });
});
