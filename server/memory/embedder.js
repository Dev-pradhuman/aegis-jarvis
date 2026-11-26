const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
const DEFAULT_EMBED_MODEL = 'nomic-embed-text';
const DEFAULT_TIMEOUT_MS = 1500;
const DEFAULT_CIRCUIT_BREAKER_MS = 60_000;

let unavailableUntil = 0;
let lastFailureReason = null;

function isModelMissingResponse(status, bodyText) {
  if (status !== 404) return false;
  return /model|not found/i.test(bodyText) && !/^404 page not found$/i.test(bodyText.trim());
}

function toFloat32Vector(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const vec = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const val = Number(raw[i]);
    if (!Number.isFinite(val)) return null;
    vec[i] = val;
  }
  return vec;
}

export function cosineSimilarity(left, right) {
  if (!left || !right || left.length === 0 || left.length !== right.length) return 0;
  let dot = 0;
  let normLeft = 0;
  let normRight = 0;
  for (let i = 0; i < left.length; i += 1) {
    const a = Number(left[i]);
    const b = Number(right[i]);
    dot += a * b;
    normLeft += a * a;
    normRight += b * b;
  }
  const denom = Math.sqrt(normLeft) * Math.sqrt(normRight);
  return denom > 0 ? dot / denom : 0;
}

export function getEmbedderStatus(now = Date.now()) {
  const available = now >= unavailableUntil;
  return {
    available,
    model: process.env.OLLAMA_EMBED_MODEL || DEFAULT_EMBED_MODEL,
    baseUrl: (process.env.OLLAMA_BASE_URL || DEFAULT_OLLAMA_BASE_URL).replace(/\/$/, ''),
    circuitOpenUntil: available ? null : new Date(unavailableUntil).toISOString(),
    lastFailureReason,
  };
}

export function resetEmbedderCircuitBreaker() {
  unavailableUntil = 0;
  lastFailureReason = null;
}

function tripCircuit(reason, nowMs, breakerMs) {
  unavailableUntil = nowMs + breakerMs;
  lastFailureReason = reason;
}

export async function embedText(text, options = {}) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;

  const {
    mode = 'document',
    model = process.env.OLLAMA_EMBED_MODEL || DEFAULT_EMBED_MODEL,
    baseUrl = process.env.OLLAMA_BASE_URL || DEFAULT_OLLAMA_BASE_URL,
    timeoutMs = Number(process.env.MEMORY_EMBED_TIMEOUT_MS || DEFAULT_TIMEOUT_MS),
    circuitBreakerMs = DEFAULT_CIRCUIT_BREAKER_MS,
    fetchImpl = null,
    now = () => Date.now(),
    allowInTest = false,
  } = options;

  if (process.env.JARVIS_TEST === '1' && !fetchImpl && !allowInTest) {
    return null;
  }

  const currentNow = now();
  if (currentNow < unavailableUntil) {
    return null;
  }

  const effectiveFetch = fetchImpl || fetch;
  const prefix = mode === 'query' ? 'search_query: ' : 'search_document: ';
  const prefixedInput = `${prefix}${trimmed}`;
  const cleanBase = String(baseUrl || DEFAULT_OLLAMA_BASE_URL).replace(/\/$/, '');
  const boundedTimeout = Math.max(100, Math.min(15_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), boundedTimeout);

  try {
    const embedRes = await effectiveFetch(`${cleanBase}/api/embed`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: prefixedInput }),
    });

    if (embedRes.ok) {
      const payload = await embedRes.json().catch(() => ({}));
      const raw = Array.isArray(payload.embeddings) ? payload.embeddings[0] : payload.embedding;
      const vec = toFloat32Vector(raw);
      if (vec) lastFailureReason = null;
      return vec;
    }

    const errText = typeof embedRes.text === 'function' ? await embedRes.text().catch(() => '') : '';
    if (embedRes.status === 404 && isModelMissingResponse(embedRes.status, errText)) {
      tripCircuit(`HTTP 404: ${errText || 'embedding model not found'}`, now(), circuitBreakerMs);
      return null;
    }

    if (embedRes.status === 404) {
      const legacyRes = await effectiveFetch(`${cleanBase}/api/embeddings`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, prompt: prefixedInput }),
      });
      if (legacyRes.ok) {
        const payload = await legacyRes.json().catch(() => ({}));
        const vec = toFloat32Vector(payload.embedding);
        if (vec) lastFailureReason = null;
        return vec;
      }
      if (legacyRes.status === 404 || legacyRes.status >= 500) {
        tripCircuit(`HTTP ${legacyRes.status} from /api/embeddings`, now(), circuitBreakerMs);
      }
      return null;
    }

    if (embedRes.status >= 500) {
      tripCircuit(`HTTP ${embedRes.status} from Ollama`, now(), circuitBreakerMs);
    }
    return null;
  } catch (error) {
    const code = error?.cause?.code || error?.code;
    const reason = error?.name === 'AbortError'
      ? `Timeout after ${boundedTimeout}ms`
      : code ? `${code}: ${error.message}` : (error?.message || 'Ollama unreachable');
    tripCircuit(reason, now(), circuitBreakerMs);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function embedDocument(text, options = {}) {
  return embedText(text, { ...options, mode: 'document' });
}

export function embedQuery(text, options = {}) {
  return embedText(text, { ...options, mode: 'query' });
}
