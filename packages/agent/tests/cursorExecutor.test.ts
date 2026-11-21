import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CursorExecutor, canSelectCursorModel, parseCursorImage, selectCursorModel } from '../src/cursorExecutor.js';
import { hasCursorCliSession } from '../src/cursorSessions.js';

test('converts CCManager data URLs to Cursor SDK image inputs', () => {
  assert.deepEqual(
    parseCursorImage('data:image/png;base64,iVBORw0KGgo='),
    { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
  );
  assert.equal(parseCursorImage('data:image/svg+xml;base64,PHN2Zz4='), null);
});

test('uses an explicitly requested Cursor model', () => {
  assert.deepEqual(selectCursorModel([], 'composer-2.5'), { id: 'composer-2.5' });
});

test('avoids Cursor Router as the implicit default when another model exists', () => {
  assert.deepEqual(selectCursorModel([
    { id: 'auto-smart', displayName: 'Cursor Router' },
    { id: 'composer-2.5', displayName: 'Composer 2.5' },
  ], undefined), { id: 'composer-2.5' });
});

test('uses the default variant parameters when Router is the only model', () => {
  assert.deepEqual(selectCursorModel([{
    id: 'auto-smart',
    displayName: 'Cursor Router',
    variants: [{
      displayName: 'Balanced',
      isDefault: true,
      params: [{ id: 'optimize_for', value: 'balanced' }],
    }],
  }], undefined), {
    id: 'auto-smart',
    params: [{ id: 'optimize_for', value: 'balanced' }],
  });
});

test('adds the default Router mode when it is explicitly selected', () => {
  assert.deepEqual(selectCursorModel([{
    id: 'auto-smart',
    displayName: 'Cursor Router',
    variants: [{
      displayName: 'Intelligence',
      isDefault: true,
      params: [{ id: 'optimize_for', value: 'intelligence' }],
    }],
  }], 'auto-smart'), {
    id: 'auto-smart',
    params: [{ id: 'optimize_for', value: 'intelligence' }],
  });
});

test('overrides the Cursor model default with the selected reasoning effort', () => {
  assert.deepEqual(selectCursorModel([{
    id: 'gpt-5.6-sol',
    displayName: 'GPT-5.6 Sol',
    parameters: [{
      id: 'reasoning',
      displayName: 'Reasoning',
      values: [{ value: 'medium' }, { value: 'xhigh' }],
    }],
    variants: [{
      displayName: 'Default',
      isDefault: true,
      params: [
        { id: 'context', value: '1m' },
        { id: 'reasoning', value: 'medium' },
      ],
    }],
  }], 'gpt-5.6-sol', 'xhigh'), {
    id: 'gpt-5.6-sol',
    params: [
      { id: 'context', value: '1m' },
      { id: 'reasoning', value: 'xhigh' },
    ],
  });
});

test('rejects an effort not supported by the Cursor model', () => {
  assert.throws(() => selectCursorModel([{
    id: 'composer-2.5',
    displayName: 'Composer',
    parameters: [],
  }], 'composer-2.5', 'high'), /not supported/);
});

test('a cached model list serves a run only if it lists the model and effort', () => {
  const models = [{
    id: 'claude-opus-5-5',
    displayName: 'Opus 5.5',
    parameters: [{ id: 'effort', displayName: 'Effort', values: [{ value: 'high' }, { value: 'max' }] }],
  }];
  assert.equal(canSelectCursorModel(models, undefined), true);
  assert.equal(canSelectCursorModel([], undefined), false);
  assert.equal(canSelectCursorModel(models, 'claude-opus-5-5'), true);
  assert.equal(canSelectCursorModel(models, 'claude-opus-5-5', 'max'), true);
  assert.equal(canSelectCursorModel(models, 'claude-opus-5-5', 'low'), false);
  assert.equal(canSelectCursorModel(models, 'composer-2.5'), false);
});

test('resumes an existing Cursor CLI chat with its original session ID and prompt', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ccm-cursor-resume-'));
  const previousHome = process.env.HOME;
  const projectPath = join(home, 'caption');
  const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const chat = join(home, '.cursor', 'chats', 'workspace', sessionId);
  const bin = join(home, '.local', 'bin');
  try {
    await mkdir(projectPath);
    await mkdir(chat, { recursive: true });
    await mkdir(bin, { recursive: true });
    await writeFile(join(chat, 'meta.json'), JSON.stringify({ cwd: projectPath, hasConversation: true }));
    await writeFile(join(chat, 'store.db'), '');
    await writeFile(join(bin, 'cursor-agent'), `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
assert(process.argv.includes('--resume=${sessionId}'));
assert(process.argv.includes('--stream-partial-output'));
assert.equal(fs.readFileSync(0, 'utf8'), '现在什么状态');
const session_id = '${sessionId}';
const message = { content: [{ type: 'text', text: '已续接' }] };
const emit = (event) => console.log(JSON.stringify({ ...event, session_id }));
emit({ type: 'system', subtype: 'init' });
emit({ type: 'assistant', timestamp_ms: 1, message });
emit({ type: 'assistant', message });
emit({ type: 'result', subtype: 'success', is_error: false, result: '已续接' });
`, { mode: 0o700 });

    process.env.HOME = home;
    const executor = new CursorExecutor(5_000);
    const output: string[] = [];
    const sessionIds: string[] = [];
    executor.on('output', (text) => output.push(text));
    executor.on('session_id', (id) => sessionIds.push(id));
    await executor.execute({
      taskId: 1,
      projectId: 'caption',
      projectPath,
      prompt: '现在什么状态',
      isPlanMode: false,
      continueSession: true,
      sessionId,
    }, projectPath);
    assert.deepEqual(output, ['已续接']);
    assert.deepEqual(sessionIds, [sessionId]);
    assert.equal(executor.getSessionId(), sessionId);
    assert.equal(await hasCursorCliSession(join(home, 'another-project'), sessionId), false);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});
