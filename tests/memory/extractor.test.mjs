import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultFastExecute,
  extractAndStoreTurn,
  parseExtractionJson,
  parseSummaryJson,
  resetExtractorState,
  schedulePostTurnExtraction,
} from '../../server/memory/extractor.js';
import { closeMemoryStores, getMemoryStore } from '../../server/memory/memoryStore.js';

test('parseExtractionJson and parseSummaryJson enforce strict JSON schemas', () => {
  assert.equal(parseExtractionJson('not json'), null);
  assert.equal(parseExtractionJson('{"operations": "bad"}'), null);
  assert.equal(parseExtractionJson('{"operations": [{"action": "DELETE", "content": "x"}]}'), null);
  assert.equal(parseExtractionJson('{"operations": [{"action": "UPDATE", "content": "missing id"}]}'), null);

  const valid = parseExtractionJson('```json\n{"operations":[{"action":"ADD","category":"preference","content":"Prefers dark mode","importance":0.8}],"profileUpdates":[{"key":"editor","value":"Neovim"}]}\n```');
  assert.equal(valid.operations.length, 1);
  assert.equal(valid.operations[0].action, 'ADD');
  assert.equal(valid.profileUpdates[0].key, 'editor');

  assert.equal(parseSummaryJson('{"summary": ""}'), null);
  assert.equal(parseSummaryJson('{"text": "wrong key"}'), null);
  assert.deepEqual(parseSummaryJson('{"summary": "Discussed memory schema."}'), { summary: 'Discussed memory schema.' });
});

test('schedulePostTurnExtraction skips automatic background work in JARVIS_TEST=1 unless forced', () => {
  const prevTest = process.env.JARVIS_TEST;
  process.env.JARVIS_TEST = '1';
  try {
    const job = schedulePostTurnExtraction({
      userText: 'My favorite language is Rust',
      assistantReply: 'Noted!',
      execute: async () => {
        throw new Error('Should not execute automatically in JARVIS_TEST=1');
      },
    });
    assert.equal(job, null);
  } finally {
    if (prevTest === undefined) delete process.env.JARVIS_TEST;
    else process.env.JARVIS_TEST = prevTest;
  }
});

test('extractor performs ADD, UPDATE, NOOP dedupe against top-3 similar facts and skips malformed output', async () => {
  resetExtractorState();
  const store = getMemoryStore({ dbPath: ':memory:' });

  try {
    // 1. ADD new fact
    const addResult = await extractAndStoreTurn({
      store,
      sessionId: 'ses-dedupe',
      userText: 'I live in Bengaluru and work on Aegis-JARVIS.',
      assistantReply: 'Got it, I will remember that.',
      turnId: 'turn-1',
      forceInTest: true,
      execute: async () => JSON.stringify({
        operations: [
          { action: 'ADD', category: 'person', content: 'User lives in Bengaluru.', importance: 0.8 },
          { action: 'ADD', category: 'project', content: 'User works on Aegis-JARVIS.', importance: 0.9 },
        ],
        profileUpdates: [{ key: 'city', value: 'Bengaluru' }],
      }),
    });
    assert.equal(addResult.added, 2);
    assert.equal(addResult.profileUpdated, 1);
    assert.equal(store.countFacts(), 2);

    const cityFact = store.listFacts().find((f) => f.content.includes('Bengaluru'));
    assert.ok(cityFact);

    // 2. UPDATE existing fact + NOOP duplicate
    let sawExistingInPrompt = false;
    const updateResult = await extractAndStoreTurn({
      store,
      sessionId: 'ses-dedupe',
      userText: 'Actually I moved from Bengaluru to Pune this week.',
      assistantReply: 'Congrats on the move to Pune!',
      turnId: 'turn-2',
      forceInTest: true,
      execute: async ({ prompt }) => {
        if (prompt.includes(cityFact.id)) sawExistingInPrompt = true;
        return JSON.stringify({
          operations: [
            { action: 'UPDATE', id: cityFact.id, category: 'person', content: 'User lives in Pune.', importance: 0.85 },
            { action: 'ADD', category: 'project', content: 'User works on Aegis-JARVIS.', importance: 0.9 },
            { action: 'NOOP' },
          ],
        });
      },
    });

    assert.equal(sawExistingInPrompt, true);
    assert.equal(updateResult.updated, 1);
    assert.equal(updateResult.added, 0, 'Exact duplicate ADD should be deduplicated to NOOP');
    assert.equal(updateResult.noop, 2);
    assert.equal(store.countFacts(), 2);
    assert.equal(store.getFact(cityFact.id).content, 'User lives in Pune.');

    // 3. Malformed JSON silently logs & skips without throwing or corrupting store
    const badResult = await extractAndStoreTurn({
      store,
      sessionId: 'ses-dedupe',
      userText: 'Tell me a joke about SQLite.',
      assistantReply: 'Why did the query cross the index?',
      turnId: 'turn-3',
      forceInTest: true,
      execute: async () => 'Here is my analysis: {broken json',
    });
    assert.equal(badResult.ok, true);
    assert.equal(badResult.added, 0);
    assert.equal(store.countFacts(), 2);
  } finally {
    closeMemoryStores();
  }
});

test('extractor refreshes rolling session_summaries every 6 turns', async () => {
  resetExtractorState();
  const store = getMemoryStore({ dbPath: ':memory:' });
  const kindsSeen = [];

  try {
    for (let turn = 1; turn <= 6; turn += 1) {
      const res = await extractAndStoreTurn({
        store,
        sessionId: 'ses-roll',
        userText: `Turn ${turn}: working on persistent memory feature.`,
        assistantReply: `Response ${turn}: acknowledged.`,
        turnId: `turn-${turn}`,
        forceInTest: true,
        execute: async ({ kind }) => {
          kindsSeen.push(kind);
          if (kind === 'summary') {
            return JSON.stringify({ summary: 'Built SQLite memory store, hybrid retrieval, and extractor across 6 turns.' });
          }
          return JSON.stringify({ operations: [{ action: 'NOOP' }] });
        },
      });
      if (turn < 6) {
        assert.equal(res.summaryRefreshed, false);
        assert.equal(store.getSessionSummary('ses-roll'), null);
      } else {
        assert.equal(res.summaryRefreshed, true);
      }
    }

    assert.ok(kindsSeen.includes('summary'));
    const saved = store.getSessionSummary('ses-roll');
    assert.ok(saved);
    assert.equal(saved.turnCount, 6);
    assert.match(saved.summary, /SQLite memory store/);
  } finally {
    closeMemoryStores();
  }
});

test('defaultFastExecute falls back to agent_brain/local when fast-tier models are unavailable and extractor logs concise warning on total failure', async () => {
  const attempted = [];
  const reply = await defaultFastExecute({
    prompt: 'Extract facts',
    kind: 'facts',
    state: { modelRouting: { executionMode: 'cloud' } },
    poolExecute: async ({ logicalModel, sourceTier }) => {
      attempted.push(`${logicalModel}:${sourceTier}`);
      if (logicalModel === 'nemotron-3.5-lightning') {
        return { reply: 'NOOP' };
      }
      if (sourceTier === 'local') {
        throw Object.assign(new Error('No local model'), { code: 'MODEL_CAPACITY_EXHAUSTED' });
      }
      return { reply: '{"operations":[{"action":"NOOP"}]}' };
    },
  });

  assert.deepEqual(attempted, ['nemotron-3.5-lightning:all', 'agent_brain:local', 'agent_brain:api']);
  assert.equal(reply, '{"operations":[{"action":"NOOP"}]}');

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  const store = getMemoryStore({ dbPath: ':memory:' });
  try {
    await extractAndStoreTurn({
      store,
      sessionId: 'ses-warn',
      userText: 'Remember I like green tea.',
      assistantReply: 'Got it.',
      forceInTest: true,
      execute: async () => {
        throw Object.assign(new Error('All models offline'), { code: 'NO_ZERO_COST_MODEL_AVAILABLE' });
      },
    });
    assert.ok(warnings.some((w) => w.includes('Fact extraction unavailable') && w.includes('NO_ZERO_COST_MODEL_AVAILABLE')));
  } finally {
    console.warn = origWarn;
    closeMemoryStores();
  }
});
