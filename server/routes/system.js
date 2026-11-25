import http from 'node:http';
import { startHUDManager, toggleHUD } from '../desktop/hudManager.js';
import { createGoal, spawnAgent, updateAgentMemory, completeAgentTask } from '../core/agentManager.js';
import { getState, updateState, activityEntry } from '../core/store.js';
import { getTool, listCapabilities, listTools } from '../core/registry.js';
import { validateToolInput } from '../core/toolSchema.js';
import { publicPools } from '../brain/modelPool.js';
import { assembleModelContext } from '../brain/contextAssembler.js';
import { modelRegistry, selectLogicalModel } from '../brain/modelRouting.js';
import { executeBrainWorkflow } from '../brain/brainWorkflow.js';
import { openWebAiSession, webAiStatus } from '../brain/webAiProvider.js';
import { paidApiUsageEnabled, pricingClass } from '../safety/spendPolicy.js';
import { executeTool } from '../core/toolExecutor.js';
import { runWorkflow, workflowSummary } from '../core/workflowEngine.js';
import { resolveApprovalRequest } from '../safety/approvalContinuation.js';
import { executeApiTool } from '../core/apiToolRun.js';
import { capabilityStatus } from '../core/capabilityStatus.js';
import { publicApprovalPolicy, validateApprovalRules } from '../safety/approvalPolicy.js';
import { expirePendingApprovals } from '../safety/approvalExpiry.js';
import { diagnostics, ingestDocument, integrationStatus, researchSearch } from '../core/systemModules.js';
import { tick } from '../core/scheduler.js';
import { claimDueReminders, deliverDesktopReminder, reminderAction, getRingingReminders } from '../core/reminders.js';
import crypto from 'node:crypto';
import { adapterStatus, extractDocument, mcpError, mcpResponse } from '../integrations/extendedAdapters.js';
import { embed, vectorSearch } from '../memory/vectorSearch.js';
import { searchMemory } from '../memory/memorySearch.js';
import { calendarRequest, createSession, validSession } from '../integrations/liveAdapters.js';
import { beginRun, errorRun, finishRun } from '../core/orchestrator.js';
import { transitionRun } from '../core/runEngine.js';
import { routeRequest } from '../core/router.js';
import { publicConfig, saveConfig } from '../core/config.js';
import { synthesizeSpeech, transcribeAudio, ttsStatus } from '../voice/tts.js';
import { downloadVideoJob, generateMedia, readGeneratedMedia, refreshVideoJob } from '../integrations/mediaGeneration.js';
import { composioStatus, composioToolRisk, createComposioConnectLink, listComposioAccounts, listComposioTools, validateComposioProjectKey, executeComposioTool } from '../integrations/composioAdapter.js';
import { complete as completeConfiguredProvider, providerForLogicalModel } from '../brain/providerClient.js';
import { systemMetrics } from '../core/systemMetrics.js';
import { browserManager } from '../browser/index.js';
import { listProjectStatus } from '../integrations/projectIntelligence.js';
import { discoverMcpServers } from '../integrations/mcpDiscovery.js';
import { deviceStatus, ingestDeviceEvent, pairDevice, revokeDevice } from '../integrations/deviceBridge.js';
import { planGroundedResearch } from '../integrations/researchWorkflow.js';
import { requestOriginAllowed } from '../safety/requestSecurity.js';
import { executeModelToolLoop } from '../brain/modelToolLoop.js';
import { executeModelPool } from '../brain/modelPool.js';
import { invokeToolRequest } from '../core/toolRuntime.js';
import { unattendedTool, unattendedTools } from '../safety/toolPolicy.js';
import { brainCatalog } from '../brain/brainSources.js';
import { detectedCliSources, discoverBrainModels, ollamaRuntimeStatus, testBrainSource } from '../brain/brainService.js';
import { publicProviderPresets, presetFor } from '../brain/providerPresets.js';
import { getCaelestiaTheme } from '../desktop/themeBridge.js';

import { pluginManager } from '../integrations/pluginManager.js';
import { discoverSkillsSync } from '../brain/skillsEngine.js';

let calendarCache = { events: [], fetchedAt: 0 };
async function getCachedCalendarEvents(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && calendarCache.events.length > 0 && (now - calendarCache.fetchedAt < 60_000)) {
    return calendarCache.events;
  }
  if (!process.env.COMPOSIO_API_KEY) {
    return calendarCache.events;
  }
  try {
    const timeMin = new Date().toISOString();
    const timeMax = new Date(now + 14 * 24 * 60 * 60 * 1000).toISOString();
    const result = await executeComposioTool({
      toolSlug: 'GOOGLECALENDAR_EVENTS_LIST',
      arguments: {
        calendar_id: 'primary',
        max_results: 30,
        time_min: timeMin,
        time_max: timeMax,
        single_events: true,
        order_by: 'startTime'
      }
    });
    if (result && result.successful) {
      const rawEvents = Array.isArray(result.data?.items) ? result.data.items : (Array.isArray(result.data) ? result.data : []);
      const events = rawEvents.map((e) => ({
        id: e.id || null,
        title: e.summary || e.title || '(No title)',
        start: e.start?.dateTime || e.start?.date || null,
        end: e.end?.dateTime || e.end?.date || null,
        location: e.location || null,
        link: e.htmlLink || e.link || null,
        status: e.status || 'confirmed'
      }));
      calendarCache = { events, fetchedAt: now };
      return events;
    }
  } catch (err) {
    console.warn('[calendarCache] failed to sync calendar:', err.message);
  }
  return calendarCache.events;
}

export default async function systemRoutes(req, res, url, state, ctx) {
  const { json, body, recordActivity, modelFailureReply, publicProvider, connectionStatus, authorized, uptimeSeconds, desktopErrorStatus, processSchedulerTick, lastSchedulerTick, schedulerEnabled, schedulerInterval, port } = ctx;

  if (req.method === 'GET' && url.pathname === '/api/theme/caelestia') return json(res, 200, await getCaelestiaTheme());
  if (req.method === 'GET' && url.pathname === '/api/plugins') return json(res, 200, { plugins: pluginManager.getLoadedPlugins() });
  if (req.method === 'GET' && url.pathname === '/api/skills') return json(res, 200, { skills: discoverSkillsSync() });
  if (req.method === 'POST' && url.pathname === '/api/island/hide') {
    try {
      const { exec } = await import('node:child_process');
      exec('hyprctl dispatch closewindow class:jarvis-island', () => {});
    } catch {}
    return json(res, 200, { ok: true });
  }
  if (req.method === 'GET' && url.pathname === '/api/projects') return json(res, 200, { projects: await listProjectStatus() });
    if (req.method === 'GET' && url.pathname === '/api/messaging/status') return json(res, 200, { configured: Boolean(process.env.MESSAGING_API_URL || process.env.SLACK_WEBHOOK_URL || process.env.SLACK_BOT_TOKEN), whatsappConnected: false, message: 'WhatsApp provider is not connected' });
    if (req.method === 'GET' && url.pathname === '/api/config') return json(res, 200, publicConfig());
    if (req.method === 'PATCH' && url.pathname === '/api/config') { const config = saveConfig(await body(req)); return json(res, 200, config); }
    const sourceRoute = url.pathname.match(/^\/api\/brain\/sources\/([^/]+)(?:\/(credentials|test|models))?(?:\/([^/]+))?(?:\/(test))?$/);
    if (sourceRoute) {
        const [, sourceId, action, credentialId, trailing] = sourceRoute;
        try {
          if (!action && req.method === 'PATCH') return json(res, 200, { source: brainCatalog.updateSource(sourceId, await body(req)) });
          if (!action && req.method === 'DELETE') { brainCatalog.removeSource(sourceId); await updateState((draft) => { if (draft.modelRouting?.lockedSourceId === sourceId) draft.modelRouting.lockedSourceId = null; return draft; }); return json(res, 200, { removed: true }); }
          if (action === 'credentials' && !credentialId && req.method === 'POST') return json(res, 201, { credential: brainCatalog.addCredential(sourceId, await body(req)) });
          if (action === 'credentials' && credentialId && req.method === 'PATCH') return json(res, 200, { credential: brainCatalog.updateCredential(sourceId, credentialId, await body(req)) });
          if (action === 'credentials' && credentialId && req.method === 'DELETE') { brainCatalog.removeCredential(sourceId, credentialId); return json(res, 200, { removed: true }); }
          if ((action === 'test' || action === 'credentials' && trailing === 'test') && req.method === 'POST') { const result = await testBrainSource(sourceId, action === 'credentials' ? credentialId : null, { force: true }); await updateState((draft) => { draft.modelRouting ??= {}; draft.modelRouting.providerHealth ??= {}; draft.modelRouting.providerHealth[`brain-${credentialId || sourceId}`] = { status: result.status, pricingType: result.pricingType || null, lastCheckedAt: new Date().toISOString() }; return draft; }); return json(res, 200, { result }); }
          if (action === 'models' && req.method === 'GET') return json(res, 200, await discoverBrainModels(sourceId));
        } catch (error) { if (error.code?.startsWith('BRAIN_')) return json(res, error.code.endsWith('NOT_FOUND') ? 404 : 400, { code: error.code, error: error.message }); throw error; }
      }
    if (req.method === 'GET' && url.pathname === '/api/health') return json(res, 200, { ok: true, service: 'jarvis', assistant: 'JARVIS', mode: 'local', uptimeSeconds: uptimeSeconds(), at: new Date().toISOString() });
    if (req.method === 'GET' && url.pathname === '/api/system/metrics') return json(res, 200, systemMetrics());
    if (req.method === 'GET' && url.pathname === '/api/telemetry') return json(res, 200, { uptimeSeconds: uptimeSeconds(), usage: state.runtime?.usage || { requests: 0, tokens: 0, cost: 0 }, latency: state.runtime?.latency || {}, provider: publicProvider(state.provider), modelRouting: { mode: state.modelRouting?.modelMode || 'auto', executionMode: state.modelRouting?.executionMode || 'cloud', jarvisMode: state.modelRouting?.jarvisMode || 'normal', manualModel: state.modelRouting?.manualModel || null, last: state.runtime?.lastModelRoute || null } });
    if (req.method === 'GET' && url.pathname === '/api/connections') return json(res, 200, { connections: connectionStatus(state.provider) });
    if (req.method === 'GET' && url.pathname === '/api/diagnostics') return json(res, 200, diagnostics(state));
    if (req.method === 'GET' && url.pathname === '/api/integrations') return json(res, 200, { integrations: integrationStatus(state) });
    if (req.method === 'GET' && url.pathname === '/api/permissions') return json(res, 200, { mode: 'assisted', consequential: ['command.execute', 'browser.evaluate', 'messages.send', 'calendar.create', 'gmail.send', 'mcp.call', 'composio.execute'], default: 'deny' });
    if (req.method === 'GET' && url.pathname === '/api/adapters') return json(res, 200, adapterStatus());
    if (req.method === 'GET' && url.pathname === '/api/capabilities') return json(res, 200, { assistant: 'JARVIS', capabilities: listCapabilities(), status: capabilityStatus(state, { brainSources: brainCatalog.list(), web: webAiStatus() }) });
    if (req.method === 'GET' && url.pathname === '/api/capabilities/status') return json(res, 200, { status: capabilityStatus(state, { brainSources: brainCatalog.list(), web: webAiStatus() }) });
    if (req.method === 'GET' && url.pathname === '/api/tools') return json(res, 200, { tools: listTools() });
    if (req.method === 'GET' && url.pathname === '/api/scheduler') return json(res, 200, { enabled: schedulerEnabled, intervalSeconds: schedulerInterval / 1000, lastTickAt: lastSchedulerTick });
    if (req.method === 'POST' && url.pathname === '/api/scheduler/tick') { const result = await processSchedulerTick(); return json(res, 200, { ...result, tickedAt: lastSchedulerTick }); }
    if (req.method === 'GET' && url.pathname === '/api/reminders') return json(res, 200, { reminders: state.reminders || [] });
    if (req.method === 'GET' && url.pathname === '/api/schedule/overview') {
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const calendarEvents = await getCachedCalendarEvents(forceRefresh);
      const reminders = state.reminders || [];
      const ringingReminders = reminders.filter((r) => r.status === 'due' && r.ringing);
      const tasks = (state.tasks || []).map((t) => ({ id: t.id, title: t.title, status: t.status, priority: t.priority }));
      return json(res, 200, {
        serverTime: new Date().toISOString(),
        reminders,
        ringingReminders,
        tasks,
        calendarEvents
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/schedule/reminders') {
      const input = await body(req);
      const { reminder } = reminderAction(state, 'create', input);
      await updateState((draft) => {
        draft.reminders = state.reminders;
        return draft;
      });
      return json(res, 201, { ok: true, reminder });
    }
    const scheduleReminderMatch = url.pathname.match(/^\/api\/schedule\/reminders\/([^/]+)$/);
    if (scheduleReminderMatch) {
      const reminderId = scheduleReminderMatch[1];
      if (req.method === 'PATCH') {
        const input = await body(req);
        const action = input.action || 'update';
        const { reminder } = reminderAction(state, action, { id: reminderId, ...input });
        await updateState((draft) => {
          draft.reminders = state.reminders;
          return draft;
        });
        return json(res, 200, { ok: true, reminder });
      }
      if (req.method === 'DELETE') {
        const result = reminderAction(state, 'delete', { id: reminderId });
        await updateState((draft) => {
          draft.reminders = state.reminders;
          return draft;
        });
        return json(res, 200, { ok: true, ...result });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/island/resize') {
      const input = await body(req);
      const expanded = Boolean(input.expanded);
      const width = expanded ? 500 : 460;
      const height = expanded ? 380 : 64;
      if (process.platform === 'linux' && process.env.HYPRLAND_INSTANCE_SIGNATURE) {
        const { exec } = await import('node:child_process');
        exec(`hyprctl repl 'hl.dispatch(hl.dsp.window.resize({ x = ${width}, y = ${height}, window = "class:jarvis-island" }))'`, () => {});
      }
      return json(res, 200, { ok: true, expanded, width, height });
    }
    if (req.method === 'POST' && url.pathname === '/api/tools/execute') {
        const result = await executeApiTool(state, await body(req));
        return json(res, result.status, result.body);
      }
    if (req.method === 'GET' && url.pathname === '/api/activity') return json(res, 200, { activity: state.activity || [] });

  return false;
}
