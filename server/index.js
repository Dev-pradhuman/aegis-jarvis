import http from 'node:http';

import { startHUDManager, toggleHUD } from './desktop/hudManager.js';

import { createGoal, spawnAgent, updateAgentMemory, completeAgentTask } from './core/agentManager.js';


import { getState, updateState, activityEntry } from './core/store.js';
import { getTool, listCapabilities, listTools } from './core/registry.js';
import { validateToolInput } from './core/toolSchema.js';
import { publicPools } from './brain/modelPool.js';
import { assembleModelContext, prepareMemoryForContext } from './brain/contextAssembler.js';
import { schedulePostTurnExtraction } from './memory/extractor.js';
import { closeMemoryStores } from './memory/memoryStore.js';
import { modelRegistry, selectLogicalModel } from './brain/modelRouting.js';
import { executeBrainWorkflow } from './brain/brainWorkflow.js';
import { openWebAiSession, webAiStatus } from './brain/webAiProvider.js';
import { paidApiUsageEnabled, pricingClass } from './safety/spendPolicy.js';
import { executeTool } from './core/toolExecutor.js';
import { runWorkflow, workflowSummary } from './core/workflowEngine.js';
import { resolveApprovalRequest } from './safety/approvalContinuation.js';
import { executeApiTool } from './core/apiToolRun.js';
import { capabilityStatus } from './core/capabilityStatus.js';
import { publicApprovalPolicy, validateApprovalRules } from './safety/approvalPolicy.js';
import { expirePendingApprovals } from './safety/approvalExpiry.js';
import { diagnostics, ingestDocument, integrationStatus, researchSearch } from './core/systemModules.js';
import { tick } from './core/scheduler.js';
import { claimDueReminders, deliverDesktopReminder } from './core/reminders.js';
import crypto from 'node:crypto';
import { adapterStatus, extractDocument, mcpError, mcpResponse } from './integrations/extendedAdapters.js';
import { embed, vectorSearch } from './memory/vectorSearch.js';
import { searchMemory } from './memory/memorySearch.js';
import { calendarRequest, createSession, validSession } from './integrations/liveAdapters.js';
import { beginRun, errorRun, finishRun } from './core/orchestrator.js';
import { transitionRun } from './core/runEngine.js';
import { routeRequest } from './core/router.js';
import { publicConfig, saveConfig } from './core/config.js';
import { synthesizeSpeech, transcribeAudio, ttsStatus } from './voice/tts.js';
import { downloadVideoJob, generateMedia, readGeneratedMedia, refreshVideoJob } from './integrations/mediaGeneration.js';
import { composioStatus, composioToolRisk, createComposioConnectLink, listComposioAccounts, listComposioTools, validateComposioProjectKey } from './integrations/composioAdapter.js';
import { complete as completeConfiguredProvider, providerForLogicalModel } from './brain/providerClient.js';
import { systemMetrics } from './core/systemMetrics.js';
import { browserManager } from './browser/index.js';
import { ensureDisplayEnvironment } from './browser/engines.js';

ensureDisplayEnvironment();
import { listProjectStatus } from './integrations/projectIntelligence.js';
import { discoverMcpServers } from './integrations/mcpDiscovery.js';
import { deviceStatus, ingestDeviceEvent, pairDevice, revokeDevice } from './integrations/deviceBridge.js';
import { planGroundedResearch } from './integrations/researchWorkflow.js';
import { requestOriginAllowed } from './safety/requestSecurity.js';
import { executeModelToolLoop } from './brain/modelToolLoop.js';
import { executeModelPool } from './brain/modelPool.js';
import { invokeToolRequest } from './core/toolRuntime.js';
import { unattendedTool, unattendedTools } from './safety/toolPolicy.js';
import { brainCatalog } from './brain/brainSources.js';
import { detectedCliSources, discoverBrainModels, ollamaRuntimeStatus, testBrainSource, warmUpLocalModels } from './brain/brainService.js';
import { publicProviderPresets, presetFor } from './brain/providerPresets.js';
import systemRoutes from './routes/system.js';
import chatRoutes from './routes/chat.js';
import deviceRoutes from './routes/device.js';
import brainRoutes from './routes/brain.js';
import { safeWrite, safeEnd } from './core/streamUtils.js';
import { serveStatic } from './core/staticServer.js';


const port = Number(process.env.JARVIS_PORT || 8787);
const processStartedAt = Date.now();
const uptimeSeconds = () => Math.floor((Date.now() - processStartedAt) / 1000);
const desktopErrorStatus = (code) => ({ WINDOW_NOT_FOUND: 404, AMBIGUOUS_TARGET: 409, WINDOW_FOCUS_FAILED: 409, TARGET_FOCUS_CHANGED: 409, WINDOW_OPERATION_UNSUPPORTED: 503, WINDOW_BACKEND_UNAVAILABLE: 503, WINDOW_BACKEND_TIMEOUT: 504, APP_LAUNCH_FAILED: 502 })[code];
const schedulerEnabled = process.env.JARVIS_SCHEDULER !== '0';
const schedulerInterval = Math.max(5_000, Number(process.env.JARVIS_SCHEDULER_INTERVAL_MS || 15_000));
let lastSchedulerTick = null;
let schedulerTickInFlight = null;
async function processSchedulerTick() {
  if (schedulerTickInFlight) return schedulerTickInFlight;
  schedulerTickInFlight = (async () => {
    const current = await getState();
    expirePendingApprovals(current);
    const runs = await tick(current, Date.now(), { voicePipeline });
    lastSchedulerTick = new Date().toISOString();
    await updateState((draft) => draft);
    const ringing = (current.reminders || []).filter((r) => r.status === 'due' && r.ringing);
    return { runs, reminders: ringing, ringingReminders: ringing };
  })();
  try { return await schedulerTickInFlight; }
  finally { schedulerTickInFlight = null; }
}
const json = (res, status, body) => {
  if (!res || res.writableEnded || res.destroyed) return;
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    safeEnd(res, JSON.stringify(body));
  } catch (err) {
    if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET' && err.code !== 'ERR_STREAM_WRITE_AFTER_END') {
      console.warn('[server] json write error:', err.message);
    }
  }
};

async function body(req) {
  let data = '';
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 16_000_000) throw Object.assign(new Error('Request body exceeds 16 MB'), { code: 'PAYLOAD_TOO_LARGE' });
    data += chunk;
  }
  try { return data ? JSON.parse(data) : {}; }
  catch { throw Object.assign(new Error('Request body must be valid JSON'), { code: 'INVALID_JSON' }); }
}

function recordActivity(state, entry) {
  state.activity = [entry, ...(state.activity || [])].slice(0, 200);
}

function modelFailureReply(error, runId) {
  if (error?.code === 'NO_ZERO_COST_MODEL_AVAILABLE') return 'No compatible local model, authorized web session, or verified zero-cost API model is available. No paid API call was made.';
  if (error?.code === 'HUMAN_ACTION_REQUIRED') return 'Human verification is required in the browser before JARVIS can continue.';
  if (error?.code === 'REQUEST_ERROR') return `The model request was rejected before execution: ${error.message}`;
  if (error?.code === 'CAPABILITY_UNAVAILABLE') return `The required capability is temporarily unavailable. Run ${runId} was preserved without claiming the action succeeded.`;
  return `Model capacity is currently unavailable. Run ${runId} was preserved and can be resumed when a provider becomes available.`;
}

import { VoicePipeline } from './voice/voicePipeline.js';
import { AudioCapture, AudioPlayback } from './voice/audioIo.js';
import { WhisperProvider } from './voice/sttProvider.js';
import { GroqWhisperProvider } from './voice/cloudSTT.js';
import { PiperProvider } from './voice/ttsProvider.js';
import { WakeWordProvider } from './voice/wakeWordProvider.js';
import { EnergyVADProvider } from './voice/vadProvider.js';
import { voiceRoutes } from './routes/voice.js';
import { cliAgentBridge } from './brain/cliAgentBridge.js';
import { pluginManager } from './integrations/pluginManager.js';

pluginManager.loadAllPlugins().catch((err) => console.warn('[PluginManager] Failed to load plugins:', err.message));

const voicePipeline = new VoicePipeline({
  audioSource: new AudioCapture(),
  audioPlayback: new AudioPlayback(),
  wakeWordProvider: new WakeWordProvider(),
  vadProvider: new EnergyVADProvider(),
  sttProvider: new GroqWhisperProvider({ enabled: true, localProvider: new WhisperProvider() }),
  ttsProvider: new PiperProvider({ audioPlayback: new AudioPlayback() })
});

cliAgentBridge.setVoicePipeline(voicePipeline);
cliAgentBridge.init().catch((err) => console.warn('[CliAgentBridge] Init warning:', err.message));
voicePipeline.on('transcription', async (text) => {
  if (!text || typeof text !== 'string') {
    if (voicePipeline.state !== 'idle') voicePipeline.transition('idle');
    return;
  }
  const cleaned = text.trim();
  if (!cleaned || cleaned.startsWith('[Audio transcription failed') || cleaned.startsWith('[Local speech recognition')) {
    if (voicePipeline.state !== 'idle') voicePipeline.transition('idle');
    return;
  }
  try {
    const activeTurnId = voicePipeline.activeTurnId || `voice-${Date.now()}`;
    await updateState((draft) => {
      draft.conversations ??= [];
      draft.conversations.push({
        who: 'YOU',
        time: new Date().toISOString(),
        lines: [cleaned],
        turnId: activeTurnId,
        source: 'voice'
      });
      draft.conversations = draft.conversations.slice(-100);
      return draft;
    });

    const chatUrl = `http://127.0.0.1:${port}/api/chat`;
    const response = await fetch(chatUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'origin': `http://127.0.0.1:${port}`
      },
      body: JSON.stringify({
        message: cleaned,
        source: 'voice',
        retainTranscript: false,
        turnId: activeTurnId
      })
    });
    const result = await response.json().catch(() => ({}));
    if (result && result.reply) {
      voicePipeline.lastReply = result.reply;
      if (result.runId) voicePipeline.lastRunId = result.runId;
      const nowIso = new Date().toISOString();
      voicePipeline.updatedAt = nowIso;
      voicePipeline.lastUpdatedAt = nowIso;

      await updateState((draft) => {
        draft.conversations ??= [];
        draft.conversations.push({
          who: 'JARVIS',
          time: new Date().toISOString(),
          lines: [result.reply],
          turnId: activeTurnId,
          source: 'voice'
        });
        draft.conversations = draft.conversations.slice(-100);
        return draft;
      });

      await voicePipeline.speak(result.spokenText || result.reply);
    } else {
      if (voicePipeline.state !== 'idle') voicePipeline.transition('idle');
    }
  } catch (err) {
    console.warn('[VoicePipeline] Error forwarding transcription to chat:', err.message);
    if (voicePipeline.state !== 'idle') voicePipeline.transition('idle');
  }
});
const handleVoiceRoute = voiceRoutes(voicePipeline);

const server = http.createServer(async (req, res) => {
  req.on('error', (err) => {
    if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') {
      console.warn('[server] req error:', err.message);
    }
  });
  res.on('error', (err) => {
    if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') {
      console.warn('[server] res error:', err.message);
    }
  });
  if (req.socket && !req.socket._hasJarvisErrorHandler) {
    req.socket._hasJarvisErrorHandler = true;
    req.socket.on('error', (err) => {
      if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') {
        console.warn('[server] socket error:', err.message);
      }
    });
  }
  if (!requestOriginAllowed(req)) return json(res, 403, { error: 'Origin or host is not allowed' });
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': req.headers.origin || '', 'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS', 'access-control-allow-headers': 'content-type,authorization', vary: 'Origin' }); return safeEnd(res); }
  const url = new URL(req.url, `http://${req.headers.host}`);
  
  if (url.pathname.startsWith('/api/voice/')) {
    const matched = await handleVoiceRoute(req, res);
    if (matched) return;
  }
  try {
    if (req.method === 'GET' && url.pathname === '/api/auth/status') return json(res, 200, { required: Boolean(process.env.JARVIS_AUTH_TOKEN), authenticated: !process.env.JARVIS_AUTH_TOKEN || authorized(req) });
    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
      const input = await body(req);
      const expected = process.env.JARVIS_AUTH_TOKEN || '';
      const supplied = String(input.token || '');
      if (expected && (supplied.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected)))) return json(res, 401, { error: 'Invalid credentials' });
      const session = createSession(input.user || 'local-operator');
      res.setHeader('set-cookie', `jarvis_session=${session.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`);
      return json(res, 200, session);
    }
    const companionEndpoint = req.method === 'POST' && ['/api/device/pair', '/api/device/events'].includes(url.pathname);
    if (process.env.JARVIS_AUTH_TOKEN && !companionEndpoint && !authorized(req)) return json(res, 401, { error: 'Authentication required' });
    const state = await getState();
    const ctx = { voicePipeline, json, safeWrite, safeEnd, body, recordActivity, modelFailureReply, publicProvider, connectionStatus, authorized, uptimeSeconds, desktopErrorStatus, processSchedulerTick, lastSchedulerTick, schedulerEnabled, schedulerInterval, port };
    await systemRoutes(req, res, url, state, ctx);
    if (res.headersSent) return;
    await chatRoutes(req, res, url, state, ctx);
    if (res.headersSent) return;
    await deviceRoutes(req, res, url, state, ctx);
    if (res.headersSent) return;
    await brainRoutes(req, res, url, state, ctx);
    if (res.headersSent) return;

    const handledStatic = await serveStatic(req, res, url);
    if (handledStatic || res.headersSent) return;

    return json(res, 404, { error: 'Not found' });
  } catch (error) { if (!desktopErrorStatus(error.code)) console.error(error); return json(res, desktopErrorStatus(error.code) || (error.code === 'PAYLOAD_TOO_LARGE' ? 413 : error.code === 'INVALID_JSON' || error.code === 'TOOL_INPUT_INVALID' ? 400 : error.code === 'HUMAN_ACTION_REQUIRED' ? 409 : error.code?.startsWith('BROWSER_') || error.code === 'NAVIGATION_FAILED' ? 502 : 500), { error: desktopErrorStatus(error.code) ? error.message : 'JARVIS service error', code: error.code || 'SERVICE_ERROR', detail: error.message }); }
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') { console.error(`JARVIS could not start because port ${port} is already in use. If /api/health responds, JARVIS is already running.`); process.exitCode = 1; return; }
  console.error(`JARVIS server error: ${error.message}`); process.exitCode = 1;
});

startHUDManager(
  async (text) => {
    // Treat text as a new chat message
    try {
      await fetch(`http://127.0.0.1:${port}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Origin': `http://127.0.0.1:${port}`
        },
        body: JSON.stringify({ request: text })
      });
    } catch(e) {}
  },
  () => {
    try {
      if (voicePipeline) {
        if (voicePipeline.state === 'capturing') {
          voicePipeline.stopCapturing(voicePipeline.vadProvider?.flush() || Buffer.alloc(0));
        } else {
          voicePipeline.pushToTalk();
        }
      }
    } catch(e) {}
  }
);
server.listen(port, '127.0.0.1', () => {
  console.log(`JARVIS service listening on http://127.0.0.1:${port}`);
  warmUpLocalModels().catch(err => console.error('Failed to warm up local models:', err));
});


async function shutdownBrowser() {
  server.close();
  closeMemoryStores();
  await browserManager.close().catch((error) => console.warn(`[browser] shutdown: ${error.message}`));
  process.exit(0);
}
process.once('SIGINT', shutdownBrowser);
process.once('SIGTERM', shutdownBrowser);

process.stdout?.on('error', (err) => {
  if (err?.code === 'EPIPE') return;
});
process.stderr?.on('error', (err) => {
  if (err?.code === 'EPIPE') return;
});
process.on('uncaughtException', (error) => {
  if (error?.code === 'EPIPE' || error?.code === 'ECONNRESET' || error?.code === 'ERR_STREAM_WRITE_AFTER_END') {
    console.warn(`[server] caught benign socket/stream error: ${error.code}`);
    return;
  }
  console.error('[server] Uncaught exception:', error);
  process.exit(1);
});

const schedulerTimer = setInterval(async () => {
  if (!schedulerEnabled) return;
  try { await processSchedulerTick(); } catch (error) { console.warn(`Scheduler tick failed: ${error.message}`); }
}, schedulerInterval);
schedulerTimer.unref();

function publicProvider(provider = {}) {
  const credentialKeys = { openrouter: 'OPENROUTER_API_KEY', 'opencode-zen': 'OPENCODE_ZEN_API_KEY', '9router': 'NINEROUTER_API_KEY', custom: 'CUSTOM_API_KEY', groq: 'GROQ_API_KEY' };
  const credentialReady = provider.id === 'local' ? provider.configured === true : Boolean(process.env[credentialKeys[provider.id]]);
  return { id: provider.id || 'local', label: provider.label || 'Local model', model: provider.model || 'Not configured', baseUrl: provider.baseUrl || '', configured: provider.configured === true && credentialReady };
}

function connectionStatus(provider = {}) {
  const env = (name) => Boolean(process.env[name]);
  return [
    { id: 'local', name: 'Local model', kind: 'runtime', status: provider.id === 'local' ? (provider.configured ? 'configured' : 'available') : 'available', detail: provider.baseUrl || '127.0.0.1:11434' },
    { id: 'openrouter', name: 'OpenRouter', kind: 'provider', status: env('OPENROUTER_API_KEY') ? 'configured' : 'needs key', detail: 'openrouter.ai/api/v1' },
    { id: 'groq', name: 'Groq', kind: 'provider', status: env('GROQ_API_KEY') ? 'configured' : 'needs key', detail: 'api.groq.com/openai/v1' },
    { id: 'opencode-zen', name: 'OpenCode Zen', kind: 'provider', status: env('OPENCODE_ZEN_API_KEY') ? 'configured' : 'needs key', detail: 'provider adapter ready' },
    { id: '9router', name: '9router', kind: 'provider', status: env('NINEROUTER_API_KEY') ? 'configured' : 'needs key', detail: 'provider adapter ready' },
    { id: 'custom', name: 'Custom OpenAI-compatible API', kind: 'provider', status: provider.id === 'custom' && provider.baseUrl ? 'configured' : 'not configured', detail: provider.baseUrl || 'Set a base URL' },
  ];
}

function authorized(req) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '') || req.headers.cookie?.match(/(?:^|;\s*)jarvis_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  const expected = process.env.JARVIS_AUTH_TOKEN || '';
  if (validSession(token)) return true;
  return Boolean(token && token.length === expected.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected)));
}

process.on('jarvis_resume_chat', async (runId) => {
  try {
    const state = await getState();
    const run = (state.runs || []).find((item) => item.id === runId);
    if (!run || run.status !== 'running' || run.type !== 'chat') return;
    const text = run.request;
    const routeStarted = performance.now();

    let providerResult = null; let modelRoute = null; let modelFailure = null; let reply = '';
    const modelStarted = performance.now();
    modelRoute = selectLogicalModel(text, state.modelRouting || {}, { hasMedia: false });
    const toolResults = run.toolCalls.filter((call) => call.status === 'completed' || call.status === 'failed').map((call) => {
      const step = (run.steps || []).find((s) => s.id === call.id || s.capability === call.tool);
      const execution = (state.toolExecutions || []).find((item) => item.idempotencyKey === call.resultId || (item.runId === run.id && item.toolId === call.tool));
      const output = call.output || call.result || step?.result?.data || step?.result || execution?.result?.data || execution?.result || null;
      return { id: call.id, tool: call.tool, resultId: call.resultId, output };
    });
    const memoryContext = await prepareMemoryForContext({ query: text, sessionId: run.conversationId || 'default', state });
    const assembledContext = assembleModelContext({ ...memoryContext, query: text, toolResults, conversations: state.conversations || [], includeTools: modelRoute.requiresTools });
    try {
      const brain = await executeBrainWorkflow({ route: modelRoute, request: text, context: assembledContext.context, continuationState: { runId: run.id, plan: run.plan, currentStep: run.currentStep, completedToolCalls: toolResults }, state, attachments: [], allowFallback: state.modelRouting?.manualFallbackAllowed !== false, execute: (options) => modelRoute.requiresTools && options.continuationState?.delegationStage === 0 ? executeModelToolLoop(options) : executeModelPool(options) });
      providerResult = brain.result;
      modelRoute.executionDecision = brain.decision;
      if (providerResult.executedToolCalls?.length) run.toolCalls.push(...providerResult.executedToolCalls);
      if (providerResult.approvalRequired) {
        run.approvals.push(providerResult.approval.id);
        transitionRun(run, 'waiting_for_approval');
        await updateState((draft) => { const stored = draft.runs.find((item) => item.id === run.id); if (stored) Object.assign(stored, run); return draft; });
        return; // Pause again
      }
      reply = providerResult.reply; run.provider = providerResult.provider; run.model = providerResult.model || providerResult.logicalModel;
      run.routing = { ...modelRoute, ...providerResult.routingTelemetry, ...assembledContext.telemetry, actualModel: providerResult.model || null, routingConfidence: modelRoute.confidence, routingReason: modelRoute.reason, routerProviderAttempts: modelRoute.classifierTelemetry?.providerAttempts || [], routerMs: (modelRoute.classifierTelemetry?.providerAttempts || []).reduce((sum, attempt) => sum + Number(attempt.latencyMs || 0), 0), modelMs: Math.round(performance.now() - modelStarted), toolMs: 0, policyMs: 0, databaseMs: assembledContext.telemetry.memoryMs, totalMs: Math.round(performance.now() - routeStarted), inputTokens: providerResult.inputTokens || 0, outputTokens: providerResult.outputTokens || 0, toolCalls: run.toolCalls.length };
    } catch (error) {
      let terminalError = error;
      if (paidApiUsageEnabled() && error.code === 'MODEL_CAPACITY_EXHAUSTED' && publicProvider(state.provider).configured) {
        try {
          const intendedModel = error.routingTelemetry?.selectedModel || modelRoute.primaryModel;
          const emergencyProvider = providerForLogicalModel(state.provider, intendedModel);
          const emergency = await completeConfiguredProvider(emergencyProvider, text, assembledContext.context);
          if (emergency) {
            providerResult = { ...emergency, logicalModel: emergency.model, inputTokens: 0, outputTokens: Number(emergency.tokens || 0) };
            reply = emergency.reply; run.provider = emergency.provider; run.model = emergency.model;
            run.routing = { ...modelRoute, ...(error.routingTelemetry || {}), ...assembledContext.telemetry, finalModel: emergency.model, modelFallbackUsed: true, fallbackFrom: error.routingTelemetry?.selectedModel || modelRoute.primaryModel, fallbackTo: emergency.model, activeProviderFallback: true, providerAttempts: [...(error.routingTelemetry?.providerAttempts || []), { providerId: emergency.provider, modelId: emergency.model, attempt: Number(error.routingTelemetry?.providerAttempts?.length || 0) + 1, startedAt: new Date().toISOString(), latencyMs: Math.round(performance.now() - modelStarted), success: true, statusCode: 200 }], routingConfidence: modelRoute.confidence, routingReason: `${modelRoute.reason} Logical pools were unavailable, so the explicitly configured active provider was used.`, routerMs: 0, modelMs: Math.round(performance.now() - modelStarted), toolMs: 0, policyMs: 0, databaseMs: assembledContext.telemetry.memoryMs, totalMs: Math.round(performance.now() - routeStarted), inputTokens: 0, outputTokens: Number(emergency.tokens || 0), toolCalls: run.toolCalls.length };
          }
        } catch (fallbackError) { terminalError = Object.assign(fallbackError, { code: error.code, routingTelemetry: error.routingTelemetry }); }
      }
      if (!providerResult) {
        modelFailure = terminalError;
        run.provider = null;
        run.model = null;
        run.routing = { ...modelRoute, ...(terminalError.routingTelemetry || {}), ...assembledContext.telemetry, routingConfidence: modelRoute?.confidence || 0, routingReason: modelRoute?.reason || '', failureReason: terminalError.message, routerMs: (modelRoute?.classifierTelemetry?.providerAttempts || []).reduce((sum, attempt) => sum + Number(attempt.latencyMs || 0), 0), modelMs: Math.round(performance.now() - modelStarted), toolMs: 0, policyMs: 0, databaseMs: assembledContext.telemetry.memoryMs, totalMs: Math.round(performance.now() - routeStarted), inputTokens: 0, outputTokens: 0, toolCalls: run.toolCalls.length };
        errorRun(run, terminalError); reply = modelFailureReply(terminalError, run.id);
      }
    }
    await updateState((draft) => { draft.runtime ??= { startedAt: new Date().toISOString(), usage: { requests: 0, tokens: 0, cost: 0 } }; draft.runtime.usage ??= { requests: 0, tokens: 0, cost: 0 }; draft.runtime.usage.requests += 1; draft.runtime.usage.tokens += providerResult?.tokens || 0; draft.runtime.usage.cost += providerResult?.cost || 0; if (run.routing) { draft.modelRouting ??= { telemetry: [], providerHealth: {} }; draft.modelRouting.providerHealth = state.modelRouting?.providerHealth || {}; draft.modelRouting.telemetry = [{ requestId: run.id, runId: run.id, timestamp: new Date().toISOString(), ...run.routing, success: !modelFailure }, ...(draft.modelRouting.telemetry || [])].slice(0, 200); draft.runtime.lastModelRoute = run.routing; draft.runtime.latency ??= {}; Object.assign(draft.runtime.latency, { routerMs: run.routing.routerMs || 0, modelMs: run.routing.modelMs || 0, toolMs: run.routing.toolMs || 0, policyMs: run.routing.policyMs || 0, databaseMs: run.routing.databaseMs || 0, totalMs: run.routing.totalMs || 0, samples: Number(draft.runtime.latency.samples || 0) + 1 }); } draft.conversations ??= []; const modelIndicator = run.model ? { handledBy: run.model, fallbackFrom: run.routing?.modelFallbackUsed ? run.routing.fallbackFrom : null } : null; const routingDebug = process.env.JARVIS_ROUTER_DEBUG === 'true' && run.routing ? { taskType: run.routing.taskType, confidence: run.routing.routingConfidence, apiRotationCount: run.routing.apiRotationCount, modelFallbackUsed: run.routing.modelFallbackUsed, totalMs: run.routing.totalMs } : null; draft.conversations.push({ who: 'JARVIS', time: new Date().toISOString(), lines: [reply], modelIndicator, routingDebug }); draft.conversations = draft.conversations.slice(-100); return draft; });
    if (!modelFailure) {
      if (run.plan.intent === 'direct' && run.steps[0]?.status === 'queued') { run.steps[0].status = 'completed'; run.steps[0].startedAt = run.startedAt; run.steps[0].completedAt = new Date().toISOString(); }
      finishRun(run, { reply }, providerResult ? { input: providerResult.inputTokens, output: providerResult.outputTokens, total: providerResult.tokens } : { total: 0 });
      if (reply) {
        schedulePostTurnExtraction({
          userText: text,
          assistantReply: reply,
          sessionId: run.conversationId || 'default',
          turnId: run.id,
          conversations: state.conversations || [],
          state,
        });
      }
    }
    await updateState((draft) => { const stored = draft.runs?.find((item) => item.id === run.id); if (stored) Object.assign(stored, run); return draft; });
  } catch (error) {
    console.error('Chat resumption error:', error);
  }
});

export { server };
