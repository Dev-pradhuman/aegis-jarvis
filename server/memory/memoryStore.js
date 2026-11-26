import sqlite from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertSafeDataWrite, DATA_DIR } from '../paths.js';

const SqliteDb = sqlite.Database ?? sqlite.DatabaseSync;

const fileStores = new Map();
const openStores = new Set();

export function activeMemoryDataDir() {
  return process.env.JARVIS_DATA_DIR || DATA_DIR;
}

export function resolveMemoryDbPath(dbPath = null) {
  if (dbPath === ':memory:') return ':memory:';
  if (dbPath) return path.resolve(String(dbPath));
  return path.join(activeMemoryDataDir(), 'memory.db');
}

export function serializeEmbedding(vector) {
  if (!vector) return null;
  if (vector instanceof Float32Array) {
    if (vector.length === 0) return null;
    const copy = new Float32Array(vector.length);
    copy.set(vector);
    return Buffer.from(copy.buffer);
  }
  if (Array.isArray(vector)) {
    if (vector.length === 0) return null;
    const arr = new Float32Array(vector.length);
    for (let i = 0; i < vector.length; i += 1) {
      const n = Number(vector[i]);
      if (!Number.isFinite(n)) return null;
      arr[i] = n;
    }
    return Buffer.from(arr.buffer);
  }
  return null;
}

export function deserializeEmbedding(blob) {
  if (!blob) return null;
  if (blob instanceof Float32Array) return blob.length ? blob : null;
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  if (!bytes.byteLength || bytes.byteLength % 4 !== 0) return null;
  if (bytes.byteOffset % 4 === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  }
  const aligned = new Uint8Array(bytes.byteLength);
  aligned.set(bytes);
  return new Float32Array(aligned.buffer);
}

export function formatFact(row) {
  if (!row) return null;
  const embedding = deserializeEmbedding(row.embedding);
  return {
    id: row.id,
    category: row.category,
    kind: row.category,
    content: row.content,
    text: row.content,
    importance: Number(row.importance ?? 0.5),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastAccessedAt: row.last_accessed_at || null,
    sourceTurnId: row.source_turn_id || null,
    hasEmbedding: Boolean(embedding && embedding.length > 0),
  };
}

function hydrateFactRow(row) {
  if (!row) return null;
  return {
    ...row,
    importance: Number(row.importance ?? 0.5),
    embedding: deserializeEmbedding(row.embedding),
  };
}

function initSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS facts (
      id TEXT PRIMARY KEY,
      category TEXT NOT NULL DEFAULT 'general',
      content TEXT NOT NULL,
      embedding BLOB,
      importance REAL NOT NULL DEFAULT 0.5,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_accessed_at TEXT,
      source_turn_id TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_facts_category ON facts(category);
    CREATE INDEX IF NOT EXISTS idx_facts_updated_at ON facts(updated_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
      id UNINDEXED,
      category,
      content,
      content='facts',
      content_rowid='rowid'
    );

    CREATE TRIGGER IF NOT EXISTS facts_ai AFTER INSERT ON facts BEGIN
      INSERT INTO facts_fts(rowid, id, category, content)
      VALUES (new.rowid, new.id, new.category, new.content);
    END;

    CREATE TRIGGER IF NOT EXISTS facts_ad AFTER DELETE ON facts BEGIN
      INSERT INTO facts_fts(facts_fts, rowid, id, category, content)
      VALUES ('delete', old.rowid, old.id, old.category, old.content);
    END;

    CREATE TRIGGER IF NOT EXISTS facts_au AFTER UPDATE OF category, content ON facts BEGIN
      INSERT INTO facts_fts(facts_fts, rowid, id, category, content)
      VALUES ('delete', old.rowid, old.id, old.category, old.content);
      INSERT INTO facts_fts(rowid, id, category, content)
      VALUES (new.rowid, new.id, new.category, new.content);
    END;

    CREATE TABLE IF NOT EXISTS profile (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_summaries (
      session_id TEXT PRIMARY KEY,
      summary TEXT NOT NULL,
      turn_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);
}

function buildStoreWrapper(db, dbPath) {
  const stmts = {
    insertFact: db.prepare(`
      INSERT INTO facts (id, category, content, embedding, importance, created_at, updated_at, last_accessed_at, source_turn_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getFact: db.prepare(`SELECT * FROM facts WHERE id = ?`),
    listFacts: db.prepare(`SELECT * FROM facts ORDER BY updated_at DESC, created_at DESC LIMIT ? OFFSET ?`),
    listFactsByCategory: db.prepare(`SELECT * FROM facts WHERE category = ? ORDER BY updated_at DESC, created_at DESC LIMIT ? OFFSET ?`),
    listFactsWithEmbeddings: db.prepare(`SELECT * FROM facts WHERE embedding IS NOT NULL ORDER BY updated_at DESC LIMIT ?`),
    listFactsMissingEmbeddings: db.prepare(`SELECT * FROM facts WHERE embedding IS NULL ORDER BY created_at ASC LIMIT ?`),
    deleteFact: db.prepare(`DELETE FROM facts WHERE id = ?`),
    touchFact: db.prepare(`UPDATE facts SET last_accessed_at = ? WHERE id = ?`),
    countFacts: db.prepare(`SELECT COUNT(*) AS count FROM facts`),
    searchFts: db.prepare(`
      SELECT f.*, bm25(facts_fts) AS bm25_score
      FROM facts_fts
      JOIN facts f ON f.rowid = facts_fts.rowid
      WHERE facts_fts MATCH ?
      ORDER BY bm25_score ASC
      LIMIT ?
    `),
    getProfileAll: db.prepare(`SELECT key, value, updated_at FROM profile ORDER BY key ASC`),
    getProfileKey: db.prepare(`SELECT key, value, updated_at FROM profile WHERE key = ?`),
    upsertProfile: db.prepare(`
      INSERT INTO profile (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `),
    deleteProfile: db.prepare(`DELETE FROM profile WHERE key = ?`),
    getSummary: db.prepare(`SELECT session_id, summary, turn_count, updated_at FROM session_summaries WHERE session_id = ?`),
    upsertSummary: db.prepare(`
      INSERT INTO session_summaries (session_id, summary, turn_count, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        summary = excluded.summary,
        turn_count = excluded.turn_count,
        updated_at = excluded.updated_at
    `),
    deleteSummary: db.prepare(`DELETE FROM session_summaries WHERE session_id = ?`),
  };

  let closed = false;

  const wrapper = {
    db,
    dbPath,
    isClosed() {
      return closed || db.isOpen === false;
    },
    close() {
      if (closed) return;
      closed = true;
      openStores.delete(wrapper);
      if (dbPath !== ':memory:' && fileStores.get(dbPath) === wrapper) {
        fileStores.delete(dbPath);
      }
      try {
        if (db.isOpen !== false) db.close();
      } catch {}
    },
    insertFact({
      id = null,
      category = 'general',
      content,
      embedding = null,
      importance = 0.5,
      createdAt = null,
      updatedAt = null,
      lastAccessedAt = null,
      sourceTurnId = null,
    }) {
      const cleanContent = String(content || '').trim();
      if (!cleanContent) throw new Error('Fact content is required');
      const cleanCategory = String(category || 'general').trim().slice(0, 64) || 'general';
      const numImportance = Number(importance);
      const boundedImportance = Number.isFinite(numImportance) ? Math.max(0, Math.min(1, numImportance)) : 0.5;
      const now = new Date().toISOString();
      const factId = String(id || `fact-${crypto.randomUUID()}`);
      const created = createdAt || now;
      const updated = updatedAt || created;
      const blob = serializeEmbedding(embedding);
      stmts.insertFact.run(
        factId,
        cleanCategory,
        cleanContent,
        blob,
        boundedImportance,
        created,
        updated,
        lastAccessedAt || null,
        sourceTurnId || null
      );
      return wrapper.getFact(factId);
    },
    getFact(id) {
      return hydrateFactRow(stmts.getFact.get(String(id || '')));
    },
    listFacts({ category = null, limit = 200, offset = 0 } = {}) {
      const boundedLimit = Math.max(1, Math.min(2000, Number(limit) || 200));
      const boundedOffset = Math.max(0, Number(offset) || 0);
      const rows = category
        ? stmts.listFactsByCategory.all(String(category), boundedLimit, boundedOffset)
        : stmts.listFacts.all(boundedLimit, boundedOffset);
      return rows.map(hydrateFactRow);
    },
    listFactsWithEmbeddings(limit = 1000) {
      const boundedLimit = Math.max(1, Math.min(5000, Number(limit) || 1000));
      return stmts.listFactsWithEmbeddings.all(boundedLimit).map(hydrateFactRow);
    },
    listFactsMissingEmbeddings(limit = 100) {
      const boundedLimit = Math.max(1, Math.min(1000, Number(limit) || 100));
      return stmts.listFactsMissingEmbeddings.all(boundedLimit).map(hydrateFactRow);
    },
    updateFact(id, patch = {}) {
      const existing = wrapper.getFact(id);
      if (!existing) return null;
      const nextCategory = patch.category !== undefined
        ? (String(patch.category || 'general').trim().slice(0, 64) || 'general')
        : existing.category;
      const nextContent = patch.content !== undefined
        ? String(patch.content || '').trim()
        : existing.content;
      if (!nextContent) throw new Error('Fact content cannot be empty');
      const nextImportance = patch.importance !== undefined
        ? Math.max(0, Math.min(1, Number.isFinite(Number(patch.importance)) ? Number(patch.importance) : existing.importance))
        : existing.importance;
      const nextEmbeddingBlob = patch.embedding !== undefined
        ? serializeEmbedding(patch.embedding)
        : serializeEmbedding(existing.embedding);
      const contentChanged = nextContent !== existing.content || nextCategory !== existing.category || nextImportance !== existing.importance || patch.embedding !== undefined;
      const nextUpdatedAt = patch.updatedAt || (contentChanged ? new Date().toISOString() : existing.updated_at);
      const nextLastAccessed = patch.lastAccessedAt !== undefined ? patch.lastAccessedAt : existing.last_accessed_at;
      const nextSourceTurnId = patch.sourceTurnId !== undefined ? patch.sourceTurnId : existing.source_turn_id;

      db.prepare(`
        UPDATE facts
        SET category = ?, content = ?, embedding = ?, importance = ?, updated_at = ?, last_accessed_at = ?, source_turn_id = ?
        WHERE id = ?
      `).run(
        nextCategory,
        nextContent,
        nextEmbeddingBlob,
        nextImportance,
        nextUpdatedAt,
        nextLastAccessed || null,
        nextSourceTurnId || null,
        existing.id
      );
      return wrapper.getFact(existing.id);
    },
    touchFacts(ids = []) {
      const cleanIds = [...new Set((ids || []).map((id) => String(id || '')).filter(Boolean))];
      if (!cleanIds.length) return 0;
      const now = new Date().toISOString();
      let updated = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const id of cleanIds) {
          const result = stmts.touchFact.run(now, id);
          updated += Number(result?.changes || 0);
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      return updated;
    },
    deleteFact(id) {
      const result = stmts.deleteFact.run(String(id || ''));
      return Number(result?.changes || 0) > 0;
    },
    countFacts() {
      return Number(stmts.countFacts.get()?.count || 0);
    },
    searchFactsFts(ftsQuery, limit = 20) {
      if (!ftsQuery) return [];
      const boundedLimit = Math.max(1, Math.min(200, Number(limit) || 20));
      return stmts.searchFts.all(String(ftsQuery), boundedLimit).map((row) => ({
        ...hydrateFactRow(row),
        bm25Score: Number(row.bm25_score ?? 0),
      }));
    },
    getProfile() {
      return stmts.getProfileAll.all().map((row) => ({
        key: row.key,
        value: row.value,
        updatedAt: row.updated_at,
      }));
    },
    getProfileEntry(key) {
      const row = stmts.getProfileKey.get(String(key || '').trim());
      return row ? { key: row.key, value: row.value, updatedAt: row.updated_at } : null;
    },
    setProfile(key, value) {
      const cleanKey = String(key || '').trim().slice(0, 80);
      const cleanValue = String(value ?? '').trim().slice(0, 2000);
      if (!cleanKey) throw new Error('Profile key is required');
      if (!cleanValue) throw new Error('Profile value is required');
      const now = new Date().toISOString();
      stmts.upsertProfile.run(cleanKey, cleanValue, now);
      return { key: cleanKey, value: cleanValue, updatedAt: now };
    },
    deleteProfile(key) {
      const result = stmts.deleteProfile.run(String(key || '').trim());
      return Number(result?.changes || 0) > 0;
    },
    getSessionSummary(sessionId = 'default') {
      const cleanId = String(sessionId || 'default').trim() || 'default';
      const row = stmts.getSummary.get(cleanId);
      if (!row) return null;
      return {
        sessionId: row.session_id,
        summary: row.summary,
        turnCount: Number(row.turn_count || 0),
        updatedAt: row.updated_at,
      };
    },
    upsertSessionSummary(sessionId = 'default', { summary, turnCount = 0 } = {}) {
      const cleanId = String(sessionId || 'default').trim() || 'default';
      const cleanSummary = String(summary || '').trim();
      if (!cleanSummary) throw new Error('Session summary cannot be empty');
      const count = Math.max(0, Math.trunc(Number(turnCount) || 0));
      const now = new Date().toISOString();
      stmts.upsertSummary.run(cleanId, cleanSummary, count, now);
      return {
        sessionId: cleanId,
        summary: cleanSummary,
        turnCount: count,
        updatedAt: now,
      };
    },
    deleteSessionSummary(sessionId = 'default') {
      const result = stmts.deleteSummary.run(String(sessionId || 'default').trim() || 'default');
      return Number(result?.changes || 0) > 0;
    },
    importLegacyMemories(memories = []) {
      if (!Array.isArray(memories) || memories.length === 0 || wrapper.countFacts() > 0) return 0;
      let imported = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const item of memories) {
          const text = String(item?.text || item?.content || '').trim();
          if (!text) continue;
          const id = String(item.id || `fact-${crypto.randomUUID()}`);
          const category = String(item.kind || item.category || 'project').trim().slice(0, 64) || 'project';
          const created = item.createdAt || new Date().toISOString();
          stmts.insertFact.run(id, category, text, null, 0.5, created, created, null, null);
          imported += 1;
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      return imported;
    },
  };

  return wrapper;
}

export function getMemoryStore({ dbPath = null } = {}) {
  const resolved = resolveMemoryDbPath(dbPath);
  if (resolved !== ':memory:') {
    assertSafeDataWrite(resolved);
    const cached = fileStores.get(resolved);
    if (cached && !cached.isClosed()) return cached;
    fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  }

  const db = new SqliteDb(resolved);
  if (resolved !== ':memory:' && process.platform !== 'win32') {
    try { fs.chmodSync(resolved, 0o600); } catch {}
  }
  initSchema(db);
  const store = buildStoreWrapper(db, resolved);
  openStores.add(store);
  if (resolved !== ':memory:') {
    fileStores.set(resolved, store);
  }
  return store;
}

export function closeMemoryStores() {
  for (const store of [...openStores]) {
    store.close();
  }
  openStores.clear();
  fileStores.clear();
}
