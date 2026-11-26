import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  closeMemoryStores,
  deserializeEmbedding,
  formatFact,
  getMemoryStore,
  resolveMemoryDbPath,
  serializeEmbedding,
} from '../../server/memory/memoryStore.js';
import {
  cosineSimilarity,
  embedDocument,
  embedQuery,
  embedText,
  getEmbedderStatus,
  resetEmbedderCircuitBreaker,
} from '../../server/memory/embedder.js';
import { DEFAULT_DATA_DIR } from '../../server/paths.js';

test('JARVIS_TEST=1 refuses opening memory.db inside real server/data', () => {
  const prevTest = process.env.JARVIS_TEST;
  const prevDir = process.env.JARVIS_DATA_DIR;
  process.env.JARVIS_TEST = '1';
  delete process.env.JARVIS_DATA_DIR;
  try {
    assert.equal(resolveMemoryDbPath(), path.join(DEFAULT_DATA_DIR, 'memory.db'));
    assert.throws(() => getMemoryStore(), /Refusing to write inside real server\/data/);
  } finally {
    if (prevTest === undefined) delete process.env.JARVIS_TEST;
    else process.env.JARVIS_TEST = prevTest;
    if (prevDir === undefined) delete process.env.JARVIS_DATA_DIR;
    else process.env.JARVIS_DATA_DIR = prevDir;
    closeMemoryStores();
  }
});

test('memoryStore uses JARVIS_DATA_DIR, configures WAL pragmas, and syncs FTS5 triggers across CRUD', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-memory-store-'));
  const prevDir = process.env.JARVIS_DATA_DIR;
  process.env.JARVIS_DATA_DIR = tempDir;

  try {
    const store = getMemoryStore();
    assert.equal(store.dbPath, path.join(tempDir, 'memory.db'));
    assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(store.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);

    const vec = new Float32Array([0.6, 0.8, 0.0]);
    const inserted = store.insertFact({
      category: 'architecture',
      content: 'JARVIS uses SQLite FTS5 for persistent local memory.',
      embedding: vec,
      importance: 0.9,
      sourceTurnId: 'turn-1',
    });

    assert.ok(inserted.id.startsWith('fact-'));
    assert.equal(inserted.category, 'architecture');
    assert.equal(inserted.importance, 0.9);
    assert.ok(inserted.embedding instanceof Float32Array);
    assert.equal(inserted.embedding.length, 3);
    assert.ok(Math.abs(inserted.embedding[0] - 0.6) < 1e-6);

    const ftsHit = store.searchFactsFts('"SQLite" OR "persistent"', 10);
    assert.equal(ftsHit.length, 1);
    assert.equal(ftsHit[0].id, inserted.id);

    const updated = store.updateFact(inserted.id, {
      content: 'JARVIS uses SQLite WAL mode with FTS5 indexing.',
      category: 'system',
    });
    assert.equal(updated.category, 'system');
    assert.equal(store.searchFactsFts('"persistent"', 10).length, 0);
    assert.equal(store.searchFactsFts('"WAL"', 10).length, 1);

    // Touching access time should not break FTS5 index
    assert.equal(store.touchFacts([inserted.id]), 1);
    assert.ok(store.getFact(inserted.id).last_accessed_at);
    assert.equal(store.searchFactsFts('"WAL"', 10).length, 1);

    const formatted = formatFact(store.getFact(inserted.id));
    assert.equal(formatted.text, 'JARVIS uses SQLite WAL mode with FTS5 indexing.');
    assert.equal(formatted.kind, 'system');
    assert.equal(formatted.hasEmbedding, true);
    assert.equal(formatted.embedding, undefined);

    // Profile CRUD
    store.setProfile('name', 'Pradhuman');
    store.setProfile('editor', 'Neovim');
    assert.equal(store.getProfile().length, 2);
    assert.equal(store.getProfileEntry('name').value, 'Pradhuman');
    assert.equal(store.deleteProfile('editor'), true);
    assert.equal(store.getProfile().length, 1);

    // Session summary CRUD
    store.upsertSessionSummary('ses-1', { summary: 'Discussed SQLite memory schema.', turnCount: 6 });
    const summary = store.getSessionSummary('ses-1');
    assert.equal(summary.turnCount, 6);
    assert.match(summary.summary, /SQLite memory schema/);

    // Delete fact removes FTS5 entry
    assert.equal(store.deleteFact(inserted.id), true);
    assert.equal(store.searchFactsFts('"WAL"', 10).length, 0);
    assert.equal(store.countFacts(), 0);
  } finally {
    closeMemoryStores();
    if (prevDir === undefined) delete process.env.JARVIS_DATA_DIR;
    else process.env.JARVIS_DATA_DIR = prevDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('embedding serialization handles misaligned Uint8Array slices safely', () => {
  const vec = new Float32Array([1.25, -0.5, 0.75]);
  const buf = serializeEmbedding(vec);
  const padded = Buffer.concat([Buffer.from([0xaa]), buf]);
  const misalignedSlice = padded.subarray(1);
  assert.equal(misalignedSlice.byteOffset % 4, 1);
  const decoded = deserializeEmbedding(misalignedSlice);
  assert.ok(decoded instanceof Float32Array);
  assert.equal(decoded.length, 3);
  assert.ok(Math.abs(decoded[0] - 1.25) < 1e-6);
  assert.ok(Math.abs(decoded[1] + 0.5) < 1e-6);
  assert.ok(Math.abs(decoded[2] - 0.75) < 1e-6);
});

test('embedder prepends nomic prefixes, degrades in JARVIS_TEST=1, and enforces 60s circuit breaker', async () => {
  resetEmbedderCircuitBreaker();

  // Default JARVIS_TEST=1 without fetchImpl degrades immediately to null
  assert.equal(await embedText('hello world'), null);

  // Prefix checks for document vs query mode
  const calls = [];
  const mockOkFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      json: async () => ({ embeddings: [[0.5, 0.5, 0.5, 0.5]] }),
    };
  };

  const docVec = await embedDocument('user prefers dark mode', { fetchImpl: mockOkFetch });
  const queryVec = await embedQuery('what theme does user prefer?', { fetchImpl: mockOkFetch });
  assert.equal(calls[0].body.input, 'search_document: user prefers dark mode');
  assert.equal(calls[1].body.input, 'search_query: what theme does user prefer?');
  assert.ok(docVec instanceof Float32Array);
  assert.ok(Math.abs(cosineSimilarity(docVec, queryVec) - 1) < 1e-6);

  // 404 model missing trips 60s circuit breaker and subsequent calls short-circuit without fetch
  resetEmbedderCircuitBreaker();
  let fetchCount = 0;
  let clock = 10_000;
  const mock404Fetch = async () => {
    fetchCount += 1;
    return {
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ error: 'model "nomic-embed-text" not found' }),
    };
  };

  const first = await embedQuery('test', { fetchImpl: mock404Fetch, now: () => clock });
  assert.equal(first, null);
  assert.equal(fetchCount, 1);
  assert.equal(getEmbedderStatus(clock).available, false);

  // Within 60s window, fetch is not called at all
  clock += 30_000;
  const second = await embedQuery('test again', { fetchImpl: mock404Fetch, now: () => clock });
  assert.equal(second, null);
  assert.equal(fetchCount, 1);

  // After 60s window expires, circuit allows retry
  clock += 31_000;
  assert.equal(getEmbedderStatus(clock).available, true);
  const third = await embedQuery('retry after cooldown', { fetchImpl: mockOkFetch, now: () => clock });
  assert.ok(third instanceof Float32Array);

  resetEmbedderCircuitBreaker();
});
