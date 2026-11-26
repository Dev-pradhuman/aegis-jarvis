import { executeModelPool } from '../brain/modelPool.js';
import { cosineSimilarity, embedDocument } from './embedder.js';
import { getMemoryStore } from './memoryStore.js';
import { retrieveFacts, retrieveFactsSync } from './retrieval.js';

const DEFAULT_SUMMARY_INTERVAL = 6;
const VALID_ACTIONS = new Set(['ADD', 'UPDATE', 'NOOP']);
const sessionTurnCounts = new Map();

export function resetExtractorState() {
  sessionTurnCounts.clear();
}

function stripJsonFences(raw) {
  return String(raw || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
}

function normalizeFactText(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function parseExtractionJson(raw) {
  const cleaned = stripJsonFences(raw);
  if (!cleaned) return null;
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (!Array.isArray(parsed.operations)) return null;

  const operations = [];
  for (const op of parsed.operations.slice(0, 5)) {
    if (!op || typeof op !== 'object' || Array.isArray(op)) return null;
    if (typeof op.action !== 'string') return null;
    const action = op.action.trim().toUpperCase();
    if (!VALID_ACTIONS.has(action)) return null;

    if (action === 'NOOP') {
      operations.push({ action: 'NOOP' });
      continue;
    }

    if (typeof op.content !== 'string' || !op.content.trim()) return null;
    if (action === 'UPDATE' && (typeof op.id !== 'string' || !op.id.trim())) return null;

    const importance = op.importance === undefined
      ? 0.6
      : Math.max(0.1, Math.min(1, Number(op.importance)));
    if (!Number.isFinite(importance)) return null;

    const category = typeof op.category === 'string' && op.category.trim()
      ? op.category.trim().slice(0, 40)
      : 'fact';

    operations.push({
      action,
      id: action === 'UPDATE' ? op.id.trim() : null,
      category,
      content: op.content.trim().slice(0, 500),
      importance,
    });
  }

  const profileUpdates = [];
  if (parsed.profileUpdates !== undefined) {
    if (!Array.isArray(parsed.profileUpdates)) return null;
    for (const item of parsed.profileUpdates.slice(0, 3)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const key = typeof item.key === 'string' ? item.key.trim().slice(0, 40) : '';
      const value = typeof item.value === 'string' ? item.value.trim().slice(0, 200) : '';
      if (!key || !value) return null;
      profileUpdates.push({ key, value });
    }
  }

  return { operations, profileUpdates };
}

export function parseSummaryJson(raw) {
  const cleaned = stripJsonFences(raw);
  if (!cleaned) return null;
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) return null;
  return { summary: parsed.summary.trim().slice(0, 1200) };
}

export async function defaultFastExecute({ prompt, kind = 'facts', state = {}, poolExecute = executeModelPool, fetchImpl = fetch } = {}) {
  const isLocal = state?.modelRouting?.executionMode === 'local';
  const safeState = state
    ? {
        ...state,
        modelRouting: {
          ...(state.modelRouting || {}),
          providerHealth: { ...(state.modelRouting?.providerHealth || {}) },
        },
      }
    : {};

  const context = [
    {
      role: 'system',
      content: 'You are a strict JSON memory extraction engine. Output ONLY a single valid JSON object matching the requested schema, with no markdown fences or extra commentary.',
    },
  ];
  const validator = kind === 'summary' ? parseSummaryJson : parseExtractionJson;
  const attempts = isLocal
    ? [
        { logicalModel: 'deepseek-v4-flash', sourceTier: 'local' },
        { logicalModel: 'agent_brain', sourceTier: 'local' },
      ]
    : [
        { logicalModel: 'nemotron-3.5-lightning', sourceTier: 'all' },
        { logicalModel: 'agent_brain', sourceTier: 'local' },
        { logicalModel: 'agent_brain', sourceTier: 'api' },
      ];

  let lastError = null;
  let lastMalformedReply = '';
  for (const target of attempts) {
    try {
      const result = await poolExecute({
        logicalModel: target.logicalModel,
        request: prompt,
        context,
        state: safeState,
        allowFallback: true,
        sourceTier: target.sourceTier,
        timeoutMs: 12_000,
        fetchImpl,
      });
      if (result?.reply) {
        if (validator(result.reply)) return result.reply;
        lastMalformedReply = result.reply;
      }
    } catch (error) {
      lastError = error;
    }
  }

  if (lastMalformedReply) return lastMalformedReply;
  throw lastError || Object.assign(new Error('No working zero-cost or local chat model available for extraction'), { code: 'NO_ZERO_COST_MODEL_AVAILABLE' });
}

function buildExtractionPrompt({ userText, assistantReply, existingFacts }) {
  const existingLines = existingFacts.length
    ? existingFacts.map((f) => `- id="${f.id}" category="${f.category}" content=${JSON.stringify(f.content)}`).join('\n')
    : '(none)';

  return [
    'Extract durable, long-term user facts, preferences, project decisions, or system details from this conversation turn.',
    'Ignore ephemeral chitchat, transient tool outputs, or one-off greetings.',
    'Compare each candidate fact against Existing Similar Facts:',
    '- Use action "ADD" only for genuinely new durable facts.',
    '- Use action "UPDATE" with the matching existing id when new information refines, corrects, or supersedes an existing fact.',
    '- Use action "NOOP" when nothing durable should be stored or the fact is already accurately captured.',
    '',
    'Always return a single valid JSON object (never a bare array or bare word) matching this exact structure:',
    '{"operations":[{"action":"ADD","id":null,"category":"preference","content":"<concise durable fact>","importance":0.8}],"profileUpdates":[]}',
    'Only include entries in "profileUpdates" (as {"key":"<snake_case_key>","value":"<concise_value>"}) when a concrete user profile attribute is stated; otherwise use [].',
    '',
    `Existing Similar Facts (top ${existingFacts.length}):`,
    existingLines,
    '',
    `User turn: ${String(userText || '').slice(0, 1500)}`,
    `Assistant reply: ${String(assistantReply || '').slice(0, 1500)}`,
  ].join('\n');
}

function buildSummaryPrompt({ previousSummary, recentMessages }) {
  const transcript = recentMessages
    .map((m) => {
      const role = m.role || (m.who === 'YOU' ? 'user' : 'assistant');
      const text = String(m.content || m.lines?.join('\n') || '').trim().slice(0, 600);
      return text ? `${role}: ${text}` : null;
    })
    .filter(Boolean)
    .join('\n');

  return [
    'Update the rolling conversation summary so key topics, decisions, user goals, and unresolved items remain clear beyond the recent turn window.',
    'Keep the summary concise (under 800 characters).',
    'Return ONLY strict JSON: {"summary":"..."}',
    '',
    `Previous summary: ${previousSummary || '(none)'}`,
    '',
    'Recent conversation turns:',
    transcript,
  ].join('\n');
}

function buildTranscriptForSummary(conversations = [], userText = '', assistantReply = '', interval = DEFAULT_SUMMARY_INTERVAL) {
  const windowMessages = Array.isArray(conversations) ? conversations.slice(-(interval * 2)) : [];
  const lastText = windowMessages.length
    ? String(windowMessages.at(-1)?.content || windowMessages.at(-1)?.lines?.join('\n') || '').trim()
    : '';
  const result = [...windowMessages];
  if (assistantReply && lastText !== String(assistantReply).trim()) {
    if (userText) result.push({ role: 'user', content: userText });
    result.push({ role: 'assistant', content: assistantReply });
  }
  return result.slice(-(interval * 2));
}

export async function extractAndStoreTurn(options = {}) {
  const {
    userText = '',
    assistantReply = '',
    sessionId = 'default',
    turnId = null,
    conversations = [],
    state = {},
    store = null,
    dbPath = null,
    execute = defaultFastExecute,
    embedOptions = {},
    summaryInterval = DEFAULT_SUMMARY_INTERVAL,
    turnCount = undefined,
    forceInTest = false,
  } = options;

  if (process.env.JARVIS_TEST === '1' && !forceInTest && options.execute === undefined) {
    return { ok: false, skipped: true, reason: 'TEST_ISOLATION' };
  }

  const cleanUser = String(userText || '').trim();
  const cleanReply = String(assistantReply || '').trim();
  if (cleanUser.length < 4 || !cleanReply) {
    return { ok: false, skipped: true, reason: 'EMPTY_OR_TRIVIAL_TURN' };
  }

  const activeStore = store || getMemoryStore({ dbPath });
  const existingSummary = activeStore.getSessionSummary(sessionId);
  const prevTurn = Math.max(sessionTurnCounts.get(sessionId) || 0, existingSummary?.turnCount || 0);
  const nextTurn = Number.isFinite(Number(turnCount))
    ? Math.max(1, Math.trunc(Number(turnCount)))
    : prevTurn + 1;
  sessionTurnCounts.set(sessionId, nextTurn);

  const summary = { added: 0, updated: 0, noop: 0, profileUpdated: 0, summaryRefreshed: false };

  try {
    const similar = await retrieveFacts({
      store: activeStore,
      query: `${cleanUser}\n${cleanReply}`.slice(0, 400),
      limit: 3,
      minScore: 0.05,
      embedOptions,
    });
    const existingFacts = similar.map((item) => item.fact);

    const prompt = buildExtractionPrompt({ userText: cleanUser, assistantReply: cleanReply, existingFacts });
    const rawResponse = await execute({ prompt, kind: 'facts', state });
    const replyText = typeof rawResponse === 'string' ? rawResponse : rawResponse?.reply || '';
    const parsed = parseExtractionJson(replyText);

    if (!parsed) {
      console.warn('[memory:extractor] Skipping malformed fact extraction JSON');
    } else {
      for (const op of parsed.operations) {
        if (op.action === 'NOOP') {
          summary.noop += 1;
          continue;
        }
        if (op.action === 'ADD') {
          const normalizedOp = normalizeFactText(op.content);
          const embedding = await embedDocument(op.content, embedOptions);
          const contentMatches = retrieveFactsSync({
            store: activeStore,
            query: op.content,
            queryEmbedding: embedding,
            limit: 3,
            minScore: 0.1,
          }).map((item) => item.fact);
          const candidates = [...existingFacts, ...contentMatches];
          const dupByText = candidates.some((f) => normalizeFactText(f.content) === normalizedOp);
          const dupByVec = embedding && candidates.some((f) => f.embedding && cosineSimilarity(embedding, f.embedding) >= 0.95);
          if (dupByText || dupByVec) {
            summary.noop += 1;
            continue;
          }
          activeStore.insertFact({
            category: op.category,
            content: op.content,
            embedding,
            importance: op.importance,
            sourceTurnId: turnId,
          });
          summary.added += 1;
        } else if (op.action === 'UPDATE') {
          const target = activeStore.getFact(op.id);
          if (!target) {
            console.warn(`[memory:extractor] Skipping UPDATE for unknown fact id: ${op.id}`);
            summary.noop += 1;
            continue;
          }
          const embedding = await embedDocument(op.content, embedOptions);
          activeStore.updateFact(target.id, {
            category: op.category,
            content: op.content,
            importance: op.importance,
            embedding: embedding ?? target.embedding,
            sourceTurnId: turnId,
          });
          summary.updated += 1;
        }
      }

      for (const prof of parsed.profileUpdates) {
        activeStore.setProfile(prof.key, prof.value);
        summary.profileUpdated += 1;
      }
    }
  } catch (error) {
    console.warn(`[memory:extractor] Fact extraction unavailable: ${error?.code || 'EXTRACTION_FAILED'} - ${error?.message || error}`);
  }

  const lastSummarizedTurn = existingSummary?.turnCount || 0;
  if (nextTurn - lastSummarizedTurn >= Math.max(1, Number(summaryInterval) || DEFAULT_SUMMARY_INTERVAL)) {
    try {
      const recentMessages = buildTranscriptForSummary(conversations, cleanUser, cleanReply, summaryInterval);
      const summaryPrompt = buildSummaryPrompt({
        previousSummary: existingSummary?.summary || '',
        recentMessages,
      });
      const rawSummary = await execute({ prompt: summaryPrompt, kind: 'summary', state });
      const summaryText = typeof rawSummary === 'string' ? rawSummary : rawSummary?.reply || '';
      const parsedSummary = parseSummaryJson(summaryText);
      if (!parsedSummary) {
        console.warn('[memory:extractor] Skipping malformed session summary JSON');
      } else {
        activeStore.upsertSessionSummary(sessionId, {
          summary: parsedSummary.summary,
          turnCount: nextTurn,
        });
        summary.summaryRefreshed = true;
      }
    } catch (error) {
      console.warn('[memory:extractor] Session summary skipped:', error?.message || error);
    }
  }

  return { ok: true, turnCount: nextTurn, ...summary };
}

export function schedulePostTurnExtraction(options = {}) {
  if (process.env.JARVIS_TEST === '1' && !options.forceInTest) {
    return null;
  }
  const job = new Promise((resolve) => {
    queueMicrotask(() => {
      extractAndStoreTurn(options)
        .then(resolve)
        .catch((error) => {
          console.warn('[memory:extractor] Background extraction failed:', error?.message || error);
          resolve({ ok: false, skipped: true, reason: error?.message || 'ERROR' });
        });
    });
  });
  return job;
}
