import { spawn } from 'node:child_process';
import { once, type EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { ModelSelection } from '@cursor/sdk';
import type { TaskRequest } from './types.js';

interface CursorCliEvent {
  type: string;
  subtype?: string;
  session_id?: string;
  timestamp_ms?: number;
  model_call_id?: string;
  call_id?: string;
  tool_call?: Record<string, { args?: unknown; result?: unknown }>;
  message?: { content?: Array<{ type: string; text?: string }> };
  result?: string;
  is_error?: boolean;
}

export async function resumeCursorCliSession(
  events: EventEmitter,
  task: TaskRequest,
  sessionId: string,
  cwd: string,
  model: ModelSelection | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (task.images?.length) {
    throw new Error('Cursor CLI cannot attach images to a resumed chat. Send the image in Cursor.');
  }

  const localCommand = join(homedir(), '.local', 'bin', 'cursor-agent');
  const command = existsSync(localCommand) ? localCommand : 'cursor-agent';
  const args = ['--print', '--output-format', 'stream-json', '--stream-partial-output', '--trust', `--resume=${sessionId}`];
  if (task.isPlanMode) args.push('--mode', 'plan');
  if (model) {
    const params = model.params?.map(({ id, value }) => `${id}=${value}`).join(',');
    args.push('--model', params ? `${model.id}[${params}]` : model.id);
  }

  const child = spawn(command, args, { cwd, signal, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4096);
  });
  // A fast startup failure can close stdin before the prompt is written.
  child.stdin.on('error', () => {});
  child.stdin.end(task.prompt);

  let resumed = false;
  let streamed = false;
  let result: CursorCliEvent | undefined;
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const consume = async (): Promise<void> => {
    for await (const line of lines) {
      let event: CursorCliEvent;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }

      if (event.type === 'system' && event.subtype === 'init') {
        if (event.session_id !== sessionId) {
          child.kill();
          throw new Error('Cursor CLI opened another session instead of the requested chat');
        }
        resumed = true;
        events.emit('session_id', sessionId);
      } else if (resumed && event.type === 'assistant' && event.timestamp_ms && !event.model_call_id) {
        for (const block of event.message?.content ?? []) {
          if (block.type === 'text' && block.text) {
            streamed = true;
            events.emit('output', block.text);
          }
        }
      } else if (resumed && event.type === 'tool_call' && event.call_id) {
        const tool = Object.entries(event.tool_call ?? {})[0];
        if (event.subtype === 'started' && tool) {
          events.emit('tool_use', { id: event.call_id, name: tool[0], input: tool[1].args });
        } else if (event.subtype === 'completed' && tool) {
          events.emit('tool_result', { id: event.call_id, result: tool[1].result });
        }
      } else if (event.type === 'result') {
        result = event;
      }
    }
  };

  const [[code]] = await Promise.all([closed, consume()]);
  if (code !== 0 || !resumed || !result || result.is_error ||
      result.subtype !== 'success' || result.session_id !== sessionId) {
    throw new Error(stderr.trim() || result?.result || 'Cursor CLI did not complete the resumed turn');
  }
  if (!streamed && result.result) events.emit('output', result.result);
}
