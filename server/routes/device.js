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
import { claimDueReminders, deliverDesktopReminder } from '../core/reminders.js';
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
import { composioStatus, composioToolRisk, createComposioConnectLink, listComposioAccounts, listComposioTools, validateComposioProjectKey } from '../integrations/composioAdapter.js';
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
import { isCameraActive, engageKillSwitch, resetKillSwitch } from '../perception/cameraUnderstanding.js';
import {
  getVisionSettings,
  updateVisionSettings,
  getLastVisualCapture,
  clearLastVisualCapture,
  isLooking,
  isWatching,
  grantScreenConsent,
  grantCameraConsent,
  grantCloudConsent,
} from '../perception/visionState.js';

export default async function deviceRoutes(req, res, url, state, ctx) {
  const { json, body, recordActivity, modelFailureReply, publicProvider, connectionStatus, authorized, uptimeSeconds, desktopErrorStatus, processSchedulerTick, lastSchedulerTick, schedulerEnabled, schedulerInterval, port } = ctx;

  if (req.method === 'GET' && url.pathname === '/api/device/status') return json(res, 200, deviceStatus(state));
  if (req.method === 'GET' && url.pathname === '/api/camera/status') return json(res, 200, { active: isCameraActive() });
  if (req.method === 'POST' && url.pathname === '/api/camera/kill') {
      const input = await body(req);
      if (input.action === 'engage') engageKillSwitch();
      else if (input.action === 'reset') resetKillSwitch();
      return json(res, 200, { ok: true });
  }
  if (req.method === 'GET' && url.pathname === '/api/vision/status') {
    const settings = getVisionSettings();
    return json(res, 200, {
      enabled: settings.enabled,
      looking: isLooking(),
      watching: isWatching() || isCameraActive(),
      lastCapture: getLastVisualCapture(),
      settings,
    });
  }
  if (req.method === 'GET' && url.pathname === '/api/vision/settings') {
    return json(res, 200, getVisionSettings());
  }
  if (req.method === 'POST' && url.pathname === '/api/vision/settings') {
    const input = await body(req);
    const updated = updateVisionSettings(input);
    return json(res, 200, updated);
  }
  if (req.method === 'POST' && url.pathname === '/api/vision/consent') {
    const input = await body(req);
    const target = String(input.target || '').toLowerCase();
    if (target === 'screen') {
      const result = grantScreenConsent(Boolean(input.rememberSession));
      return json(res, 200, { ok: true, target: 'screen', ...result });
    }
    if (target === 'camera') {
      const result = grantCameraConsent();
      return json(res, 200, { ok: true, target: 'camera', ...result });
    }
    if (target === 'cloud') {
      const result = grantCloudConsent();
      return json(res, 200, { ok: true, target: 'cloud', ...result });
    }
    return json(res, 400, { error: 'Invalid consent target. Expected "screen", "camera", or "cloud".' });
  }
  if (req.method === 'POST' && url.pathname === '/api/vision/clear') {
    clearLastVisualCapture();
    return json(res, 200, { ok: true });
  }
    if (req.method === 'GET' && url.pathname === '/api/media/jobs') return json(res, 200, { jobs: (state.mediaJobs || []).map(({ operationName, credentialSlot, downloadUri, ...job }) => ({ ...job, downloadUri: downloadUri ? `/api/media/jobs/${job.id}/download` : null })), configured: Boolean(process.env.GEMINI_API_KEY) });
    if (req.method === 'POST' && url.pathname === '/api/device/pair') {
        const input = await body(req); let result;
        try { await updateState((draft) => { result = pairDevice(draft, input); return draft; }); }
        catch (error) { return json(res, 403, { error: error.message, code: error.code || 'DEVICE_PAIRING_DENIED' }); }
        return json(res, 201, result);
      }
    if (req.method === 'POST' && url.pathname === '/api/device/revoke') {
        const input = await body(req); let revoked = false;
        await updateState((draft) => { revoked = revokeDevice(draft, String(input.deviceId || '')); return draft; });
        return revoked ? json(res, 200, { revoked: true }) : json(res, 404, { error: 'Device not found' });
      }
    if (req.method === 'GET' && url.pathname.startsWith('/api/generated/')) { const fileName = url.pathname.split('/').pop(); const media = await readGeneratedMedia(fileName); res.writeHead(200, { 'content-type': media.contentType, 'content-length': media.content.length, 'cache-control': 'private, max-age=3600' }); return res.end(media.content); }
    if (req.method === 'GET' && url.pathname.match(/^\/api\/media\/jobs\/[^/]+\/download$/)) { const id = url.pathname.split('/')[4]; const job = (state.mediaJobs || []).find((item) => item.id === id); if (!job) return json(res, 404, { error: 'Media job not found' }); const media = await downloadVideoJob(job); res.writeHead(200, { 'content-type': media.contentType, 'content-length': media.content.length, 'cache-control': 'private, max-age=3600' }); return res.end(media.content); }
    if (req.method === 'GET' && url.pathname.startsWith('/api/media/jobs/')) { const id = url.pathname.split('/').pop(); const existing = (state.mediaJobs || []).find((job) => job.id === id); if (!existing) return json(res, 404, { error: 'Media job not found' }); const job = await refreshVideoJob(existing); await updateState((draft) => { const index = (draft.mediaJobs || []).findIndex((item) => item.id === id); if (index >= 0) draft.mediaJobs[index] = job; return draft; }); return json(res, 200, { job: { ...job, operationName: undefined, credentialSlot: undefined, downloadUri: job.downloadUri ? `/api/media/jobs/${job.id}/download` : null } }); }
    if (req.method === 'GET' && url.pathname === '/api/voice/status') return json(res, 200, { enabled: process.env.JARVIS_VOICE === '1', wakeword: process.env.JARVIS_WAKEWORD_MODEL || 'hey_jarvis', stt: process.env.JARVIS_STT_MODEL || 'whisper-small', tts: process.env.JARVIS_TTS || 'piper' });
    if (req.method === 'GET' && url.pathname === '/api/voice/tts') return json(res, 200, ttsStatus());
    if (req.method === 'POST' && url.pathname === '/api/voice/tts') {
        const result = await synthesizeSpeech(await body(req));
        if (result.textOnly || !result.audio) {
          return json(res, 200, { textOnly: true, language: result.language, message: 'Text only: speech cascade completed without audio.' });
        }
        res.writeHead(200, { 'content-type': result.contentType || 'audio/mpeg', 'content-length': result.audio.length, 'cache-control': 'no-store', 'x-tts-provider': result.provider || '', 'x-tts-language': result.language || '' });
        return res.end(result.audio);
      }
    if (req.method === 'POST' && url.pathname === '/api/voice/transcribe') return json(res, 200, await transcribeAudio(await body(req)));
    if (req.method === 'GET' && url.pathname === '/api/browser/status') return json(res, 200, browserManager.getStatus());
    if (req.method === 'POST' && url.pathname === '/api/browser/resume') {
      try {
        const result = await browserManager.resume();
        if (result?.code === 'HUMAN_ACTION_REQUIRED') {
          return json(res, 409, {
            ok: false,
            code: 'HUMAN_ACTION_REQUIRED',
            error: 'Verification is still pending in the browser.',
            status: browserManager.getStatus(),
          });
        }
        let page = null;
        try { page = await browserManager.read(); } catch {}
        return json(res, 200, { ok: true, result, page, status: browserManager.getStatus() });
      } catch (error) {
        return json(res, error.code === 'HUMAN_ACTION_REQUIRED' ? 409 : 500, {
          ok: false,
          code: error.code || 'BROWSER_RESUME_FAILED',
          error: error.message,
          status: browserManager.getStatus(),
        });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/messages/send') {
        const input = await body(req);
        const { approvalId, idempotencyKey, runId, ...toolInput } = input;
        const result = await invokeToolRequest(state, { toolId: 'messages.send', input: toolInput, approvalId, idempotencyKey, runId });
        return json(res, result.status, result.status === 200 ? result.body.data : result.body);
      }
    if (req.method === 'POST' && url.pathname === '/api/hardware/command') return json(res, 501, { code: 'HARDWARE_CAPABILITY_UNAVAILABLE', error: 'Hardware commands need a paired capability-scoped device provider.' });

  return false;
}
