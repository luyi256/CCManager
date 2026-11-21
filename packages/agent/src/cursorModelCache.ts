import fs from 'fs';
import os from 'os';
import path from 'path';
import type { SDKModel } from '@cursor/sdk';

const IDLE_REFRESH_MS = 60 * 60 * 1000;

interface CursorModelCache {
  lastUsedAt: number;
  models: SDKModel[];
}

export interface CursorModelCacheOptions {
  file?: string;
  now?: number;
}

export function cursorModelCachePath(): string {
  return process.env.CCM_CURSOR_MODEL_CACHE_PATH ||
    path.join(os.homedir(), '.ccm-agent', 'cursor-models.json');
}

function readCache(file: string): CursorModelCache | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<CursorModelCache>;
    if (typeof parsed.lastUsedAt !== 'number' || !Array.isArray(parsed.models)) return null;
    return { lastUsedAt: parsed.lastUsedAt, models: parsed.models };
  } catch {
    return null;
  }
}

function writeCache(file: string, cache: CursorModelCache): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    console.warn('[models] Failed to persist Cursor model cache:', error instanceof Error ? error.message : error);
  }
}

/**
 * Every run is a fresh runner process and listing models is a network round
 * trip, so the list is kept on disk. It is fetched again on the first run
 * after an hour without runs, or when the cached list cannot serve the run.
 */
export async function getCursorModels(
  fetchModels: () => Promise<SDKModel[]>,
  canServe: (models: SDKModel[]) => boolean,
  { file = cursorModelCachePath(), now = Date.now() }: CursorModelCacheOptions = {},
): Promise<SDKModel[]> {
  const cached = readCache(file);
  const models = cached && now - cached.lastUsedAt < IDLE_REFRESH_MS && canServe(cached.models)
    ? cached.models
    : await fetchModels();
  writeCache(file, { lastUsedAt: now, models });
  return models;
}
