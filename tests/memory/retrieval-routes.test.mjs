import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resetEmbedderCircuitBreaker } from '../../server/memory/embedder.js';
import { closeMemoryStores, getMemoryStore } from '../../server/memory/memoryStore.js';
import { retrieveFacts, retrieveFactsSync, sanitizeFtsQuery } from '../../server/memory/retrieval.js';
import brainRoutes from '../../server/routes/brain.js';

function createMemoryTestServer(state) {
  const json = (res, status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  const body = async (req) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    return raw ? JSON.parse(raw) : {};
  };
  const noop = () => {};

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const handled = await brainRoutes(req, res, url, state, {
      json,
      body,
      recordActivity: noop,
      modelFailureReply: noop,
      publicProvider: () => ({}),
      connectionStatus: () => [],
      authorized: () => true,
      uptimeSeconds: () => 1,
      desktopErrorStatus: () => null,
      processSchedulerTick: noop,
      lastSchedulerTick: null,
      schedulerEnabled: false,
      schedulerInterval: 1000,
      port: 0,
    });
    if (!handled && !res.headersSent) json(res, 404, { error: 'Not found' });
  });

  return server;
}

test('sanitizeFtsQuery neutralizes FTS5 operators and punctuation', () => {
  assert.equal(sanitizeFtsQuery(''), '');
  assert.equal(sanitizeFtsQuery('!@#$%^&*()_+-='), '');
  assert.equal(sanitizeFtsQuery('foo" OR "bar:baz* (NOT near) ^10'), '"foo" OR "bar" OR "baz" OR "near" OR "10"');
  assert.equal(sanitizeFtsQuery('what is my favorite database?'), '"favorite" OR "database"');
});

test('offline FTS5 fallback ranks matching facts without throwing on hostile query text', async () => {
  const store = getMemoryStore({ dbPath: ':memory:' });
  try {
    const now = Date.now();
    store.insertFact({
      id: 'fact-old',
      category: 'architecture',
      content: 'JARVIS uses SQLite for persistent memory.',
      updatedAt: new Date(now - 60 * 86_400_000).toISOString(),
      importance: 0.4,
    });
    store.insertFact({
      id: 'fact-fresh',
      category: 'architecture',
      content: 'JARVIS uses SQLite for persistent memory.',
      updatedAt: new Date(now - 60_000).toISOString(),
      importance: 0.9,
    });
    store.insertFact({
      id: 'fact-unrelated',
      category: 'note',
      content: 'Buy groceries on Friday evening.',
      updatedAt: new Date(now).toISOString(),
    });

    // Offline (queryEmbedding: null) -> pure FTS5 + recency + importance
    const results = retrieveFactsSync({
      store,
      query: 'SQLite memory "AND" (NOT unknown_term*) :^',
      queryEmbedding: null,
      limit: 5,
      touchAccessed: true,
      now,
    });

    assert.equal(results.length, 2);
    assert.equal(results[0].fact.id, 'fact-fresh');
    assert.equal(results[1].fact.id, 'fact-old');
    assert.ok(store.getFact('fact-fresh').last_accessed_at);
  } finally {
    closeMemoryStores();
  }
});

test('cosine similarity ranking prioritizes semantically aligned embeddings', async () => {
  const store = getMemoryStore({ dbPath: ':memory:' });
  try {
    store.insertFact({
      id: 'fact-semantic',
      category: 'preference',
      content: 'User prefers dark solarized terminal themes.',
      embedding: new Float32Array([1, 0, 0, 0]),
      importance: 0.5,
    });
    store.insertFact({
      id: 'fact-other',
      category: 'preference',
      content: 'User takes espresso in the morning.',
      embedding: new Float32Array([0, 1, 0, 0]),
      importance: 0.9,
    });

    const results = await retrieveFacts({
      store,
      query: 'color scheme choice',
      queryEmbedding: new Float32Array([0.98, 0.05, 0, 0]),
      limit: 5,
    });

    assert.equal(results.length, 1);
    assert.equal(results[0].fact.id, 'fact-semantic');
    assert.ok(results[0].vecScore > 0.95);
  } finally {
    closeMemoryStores();
  }
});

test('memory HTTP routes support CRUD, profile endpoints, and embedding backfill', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-memory-routes-'));
  const prevDir = process.env.JARVIS_DATA_DIR;
  process.env.JARVIS_DATA_DIR = tempDir;
  resetEmbedderCircuitBreaker();

  const state = { memories: [{ id: 'legacy-1', text: 'Legacy migration fact about TypeScript.', kind: 'project', createdAt: '2026-01-01T00:00:00.000Z' }], activity: [] };
  const server = createMemoryTestServer(state);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // GET /api/memory migrates legacy state.memories on first read
    const listRes = await fetch(`${baseUrl}/api/memory`);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.memories.length, 1);
    assert.equal(listJson.memories[0].id, 'legacy-1');
    assert.equal(listJson.memories[0].hasEmbedding, false);

    // POST /api/memory creates a new fact
    const createRes = await fetch(`${baseUrl}/api/memory`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'User runs Arch Linux with Hyprland.', kind: 'system', importance: 0.85 }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.memory.text, 'User runs Arch Linux with Hyprland.');
    assert.equal(created.memory.kind, 'system');

    // GET /api/memory/search finds it via offline FTS5
    const searchRes = await fetch(`${baseUrl}/api/memory/search?q=Hyprland`);
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json();
    assert.equal(searchJson.memories.length, 1);
    assert.equal(searchJson.memories[0].id, created.memory.id);

    // PATCH /api/memory/:id updates content and category
    const patchRes = await fetch(`${baseUrl}/api/memory/${created.memory.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'User runs Arch Linux on Hyprland compositor.', category: 'environment' }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.memory.text, 'User runs Arch Linux on Hyprland compositor.');
    assert.equal(patched.memory.kind, 'environment');

    // POST /api/memory/index degrades safely offline without crashing
    const indexRes = await fetch(`${baseUrl}/api/memory/index`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(indexRes.status, 200);
    const indexJson = await indexRes.json();
    assert.equal(indexJson.indexed, 0);
    assert.equal(indexJson.pending, 2);

    // Profile GET / PUT / DELETE
    const putProf = await fetch(`${baseUrl}/api/memory/profile`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'name', value: 'Pradhuman' }),
    });
    assert.equal(putProf.status, 200);
    assert.equal((await putProf.json()).profile[0].value, 'Pradhuman');

    const getProf = await fetch(`${baseUrl}/api/memory/profile`);
    assert.equal(getProf.status, 200);
    assert.equal((await getProf.json()).profile.length, 1);

    const delProf = await fetch(`${baseUrl}/api/memory/profile?key=name`, { method: 'DELETE' });
    assert.equal(delProf.status, 200);
    assert.equal((await delProf.json()).profile.length, 0);

    // DELETE /api/memory/:id removes fact
    const delFact = await fetch(`${baseUrl}/api/memory/${created.memory.id}`, { method: 'DELETE' });
    assert.equal(delFact.status, 200);
    const afterSearch = await fetch(`${baseUrl}/api/memory/search?q=Hyprland`);
    assert.equal((await afterSearch.json()).memories.length, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    closeMemoryStores();
    if (prevDir === undefined) delete process.env.JARVIS_DATA_DIR;
    else process.env.JARVIS_DATA_DIR = prevDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
