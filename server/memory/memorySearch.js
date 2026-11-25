export function searchMemory(memories, query) {
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  return memories.map((item) => ({ item, score: terms.reduce((score, term) => score + (JSON.stringify(item).toLowerCase().includes(term) ? 1 : 0), 0) })).filter((entry) => entry.score > 0).sort((a, b) => b.score - a.score).map((entry) => entry.item);
}
