import { embed } from './vectorSearch.js';
import { cosineSimilarity, embedQuery } from './embedder.js';

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'could', 'did',
  'do', 'does', 'for', 'from', 'had', 'has', 'have', 'how', 'i', 'in', 'is',
  'it', 'its', 'me', 'my', 'not', 'of', 'on', 'or', 'our', 'please',
  'should', 'that', 'the', 'their', 'these', 'this', 'those', 'to', 'was',
  'we', 'were', 'what', 'when', 'where', 'which', 'who', 'why', 'will',
  'with', 'would', 'you', 'your',
]);

export function sanitizeFtsQuery(query) {
  const raw = String(query || '').trim();
  if (!raw) return '';

  const allTokens = (raw.match(/[\p{L}\p{N}]+/gu) || [])
    .map((token) => token.trim())
    .filter(Boolean);
  if (!allTokens.length) return '';

  const longTokens = allTokens.filter((token) => token.length >= 2);
  const candidates = longTokens.length ? longTokens : allTokens;
  const meaningful = candidates.filter((token) => !STOPWORDS.has(token.toLowerCase()));
  const selected = meaningful.length ? meaningful : candidates;

  const deduped = [];
  const seen = new Set();
  for (const token of selected) {
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(`"${token}"`);
    if (deduped.length >= 16) break;
  }

  return deduped.join(' OR ');
}

export function recencyScore(fact, nowMs = Date.now()) {
  const stamp = Date.parse(fact?.last_accessed_at || fact?.updated_at || fact?.created_at || '');
  if (!Number.isFinite(stamp)) return 0.5;
  const ageDays = Math.max(0, (nowMs - stamp) / 86_400_000);
  return Math.exp(-ageDays / 30);
}

export function retrieveFactsSync({
  store,
  query = '',
  queryEmbedding = null,
  limit = 5,
  minScore = 0.15,
  touchAccessed = false,
  now = Date.now(),
  category = null,
} = {}) {
  const cleanQuery = String(query || '').trim();
  if (!store || !cleanQuery) return [];
  const boundedLimit = Math.max(1, Math.min(50, Number(limit) || 5));

  const ftsQuery = sanitizeFtsQuery(cleanQuery);
  const ftsRows = ftsQuery ? store.searchFactsFts(ftsQuery, Math.max(boundedLimit * 8, 40)) : [];
  const maxMag = ftsRows.reduce((max, row) => Math.max(max, Math.max(0, -Number(row.bm25Score || 0))), 0);

  const candidates = new Map();
  for (const row of ftsRows) {
    const mag = Math.max(0, -Number(row.bm25Score || 0));
    const rel = maxMag > 0 ? mag / maxMag : 1;
    const ftsScore = 0.35 + (0.65 * rel);
    candidates.set(row.id, { fact: row, ftsScore, vecScore: 0 });
  }

  const hasVectorQuery = Boolean(queryEmbedding && queryEmbedding.length > 0);
  if (hasVectorQuery) {
    const embeddedFacts = store.listFactsWithEmbeddings(1000);
    for (const fact of embeddedFacts) {
      if (!fact.embedding || fact.embedding.length !== queryEmbedding.length) continue;
      const vecScore = Math.max(0, Math.min(1, cosineSimilarity(queryEmbedding, fact.embedding)));
      const existing = candidates.get(fact.id);
      if (existing) {
        existing.vecScore = vecScore;
      } else {
        candidates.set(fact.id, { fact, ftsScore: 0, vecScore });
      }
    }
  }

  const scored = [];
  for (const entry of candidates.values()) {
    if (category && entry.fact.category !== category) continue;
    const recency = recencyScore(entry.fact, now);
    const importance = Math.max(0, Math.min(1, Number(entry.fact.importance ?? 0.5)));

    let score;
    if (hasVectorQuery) {
      if (entry.ftsScore <= 0 && entry.vecScore < 0.3) continue;
      score = (0.55 * entry.vecScore) + (0.30 * entry.ftsScore) + (0.10 * recency) + (0.05 * importance);
    } else {
      if (entry.ftsScore <= 0) continue;
      score = (0.75 * entry.ftsScore) + (0.15 * recency) + (0.10 * importance);
    }

    if (score < minScore) continue;
    scored.push({
      fact: entry.fact,
      score,
      vecScore: entry.vecScore,
      ftsScore: entry.ftsScore,
      recency,
    });
  }

  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return String(right.fact.updated_at || '').localeCompare(String(left.fact.updated_at || ''));
  });

  const top = scored.slice(0, boundedLimit);
  if (touchAccessed && top.length > 0) {
    store.touchFacts(top.map((item) => item.fact.id));
  }
  return top;
}

export async function retrieveFacts({
  store,
  query = '',
  queryEmbedding = undefined,
  limit = 5,
  minScore = 0.15,
  touchAccessed = false,
  now = Date.now(),
  category = null,
  embedOptions = {},
} = {}) {
  const cleanQuery = String(query || '').trim();
  if (!store || !cleanQuery) return [];

  const resolvedEmbedding = queryEmbedding === undefined
    ? await embedQuery(cleanQuery, embedOptions)
    : queryEmbedding;

  return retrieveFactsSync({
    store,
    query: cleanQuery,
    queryEmbedding: resolvedEmbedding,
    limit,
    minScore,
    touchAccessed,
    now,
    category,
  });
}

export function rankInMemoryMemories(memories, query, { limit = 5, minScore = 0.2 } = {}) {
  const cleanQuery = String(query || '').trim();
  if (!Array.isArray(memories) || memories.length === 0 || !cleanQuery) return [];
  const target = embed(cleanQuery);
  const queryTerms = new Set((cleanQuery.toLowerCase().match(/[a-z0-9]+/g) || []).filter((term) => term.length > 2));

  return memories
    .map((memory) => {
      const text = String(memory?.text || memory?.content || memory?.summary || '').trim();
      const vector = Array.isArray(memory?.embedding) && memory.embedding.length === target.length
        ? memory.embedding
        : embed(text);
      const vectorScore = text ? cosineSimilarity(target, vector) : 0;
      const terms = new Set((text.toLowerCase().match(/[a-z0-9]+/g) || []).filter((term) => term.length > 2));
      const lexicalMatches = [...queryTerms].filter((term) => terms.has(term)).length;
      const score = vectorScore + Math.min(0.25, lexicalMatches * 0.08);
      return { memory, text, vectorScore, lexicalMatches, score };
    })
    .filter((entry) => entry.text && entry.score >= minScore && (entry.lexicalMatches > 0 || entry.vectorScore >= 0.55))
    .sort((left, right) => right.score - left.score)
    .slice(0, limit);
}
