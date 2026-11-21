import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SDKModel } from '@cursor/sdk';
import { getCursorModels } from '../src/cursorModelCache.js';

const HOUR = 60 * 60 * 1000;
const cached: SDKModel[] = [{ id: 'claude-opus-5-5', displayName: 'Opus 5.5' }];
const fresh: SDKModel[] = [{ id: 'composer-2.5', displayName: 'Composer 2.5' }];

async function withCache(
  contents: unknown,
  run: (file: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'ccm-cursor-models-'));
  const file = join(dir, 'cursor-models.json');
  try {
    if (contents !== undefined) await writeFile(file, JSON.stringify(contents));
    await run(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function readCache(file: string): Promise<{ lastUsedAt: number; models: SDKModel[] }> {
  return JSON.parse(await readFile(file, 'utf8'));
}

test('reuses the cached Cursor model list within an hour of the last run', async () => {
  const now = 10 * HOUR;
  await withCache({ lastUsedAt: now - 59 * 60 * 1000, models: cached }, async (file) => {
    let fetches = 0;
    const models = await getCursorModels(async () => {
      fetches++;
      return fresh;
    }, () => true, { file, now });
    assert.deepEqual(models, cached);
    assert.equal(fetches, 0);
    assert.deepEqual(await readCache(file), { lastUsedAt: now, models: cached });
  });
});

test('fetches the Cursor model list again on the first run after an idle hour', async () => {
  const now = 10 * HOUR;
  await withCache({ lastUsedAt: now - HOUR, models: cached }, async (file) => {
    const models = await getCursorModels(async () => fresh, () => true, { file, now });
    assert.deepEqual(models, fresh);
    assert.deepEqual(await readCache(file), { lastUsedAt: now, models: fresh });
  });
});

test('fetches the Cursor model list when the cache cannot serve the run', async () => {
  const now = 10 * HOUR;
  await withCache({ lastUsedAt: now - 60_000, models: cached }, async (file) => {
    const models = await getCursorModels(
      async () => fresh,
      (models) => models.some((model) => model.id === 'composer-2.5'),
      { file, now },
    );
    assert.deepEqual(models, fresh);
  });
});

test('fetches and stores the Cursor model list when no usable cache exists', async () => {
  const now = 10 * HOUR;
  for (const contents of [undefined, { models: cached }]) {
    await withCache(contents, async (file) => {
      const models = await getCursorModels(async () => fresh, () => true, { file, now });
      assert.deepEqual(models, fresh);
      assert.deepEqual(await readCache(file), { lastUsedAt: now, models: fresh });
    });
  }
});
