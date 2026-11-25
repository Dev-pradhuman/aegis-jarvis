import crypto from 'node:crypto';

export function embed(text, dimensions = 64) {
  const vector = Array(dimensions).fill(0);
  const tokens = String(text).toLowerCase().match(/[a-z0-9]+/g) || [];
  for (const token of tokens) { const hash = crypto.createHash('sha256').update(token).digest(); for (let i = 0; i < 4; i += 1) vector[hash[i] % dimensions] += 1 / (i + 1); }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
  return vector.map((value) => value / norm);
}

export function vectorSearch(records, query, limit = 10) {
  const target = embed(query);
  return records.filter((record) => record.embedding).map((record) => ({ ...record, score: record.embedding.reduce((sum, value, index) => sum + value * target[index], 0) })).sort((a, b) => b.score - a.score).slice(0, limit);
}
