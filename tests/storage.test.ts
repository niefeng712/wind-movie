import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_GENRES } from '../src/data/catalog';
import {
  AUTO_BACKUP_STORAGE_KEY,
  loadGenres,
  parseBackupJson,
  saveAutoBackupSnapshot,
  saveGenres,
} from '../src/services/storage';

test('备份解析严格拒绝不完整数据，并支持合法空分类与自动快照', (t) => {
  const data = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage } });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'window', old);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  // Incomplete backup must be rejected
  assert.throws(() => parseBackupJson(JSON.stringify({ app: 'wind-movie' })), /不完整/);
  assert.throws(
    () => parseBackupJson(JSON.stringify({ app: 'wind-movie', sources: [{}], bookmarks: [], history: [] })),
    /数据源格式无效/
  );

  // Valid complete backup including explicit empty genres
  const valid = parseBackupJson(JSON.stringify({
    app: 'wind-movie',
    version: 3,
    sources: [{ id: 's1', name: '测试源', type: 'maccms', url: 'https://demo.invalid/api', enabled: true, priority: 1, useProxy: true }],
    bookmarks: [],
    history: [],
    genres: [],
  }));
  assert.equal(valid.sources.length, 1);
  assert.deepEqual(valid.genres, []);

  // Genres persistence: default only when never saved, empty array stays empty
  assert.deepEqual(loadGenres(), DEFAULT_GENRES);
  saveGenres([]);
  assert.deepEqual(loadGenres(), []);

  // Auto backup snapshot is saved before restore
  saveAutoBackupSnapshot();
  assert.ok(data.get(AUTO_BACKUP_STORAGE_KEY)?.includes('wind-movie'));
});
