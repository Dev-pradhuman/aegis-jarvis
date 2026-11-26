import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { composioActionHash, composioToolRisk, executeComposioTool } from '../integrations/composioAdapter.js';
import { osPlatform } from '../platform/index.js';
import { computerCapabilities } from '../platform/capabilities.js';
import { openDesktopUrl, resolveApp } from '../platform/linux/apps.js';
import { windowError } from '../platform/linux/windows.js';
import { ensureLinuxDesktopEnv } from '../platform/linux/env.js';
import { browserManager } from '../browser/index.js';
import { playYouTubeVideo } from '../browser/youtube.js';
import { sendWhatsAppWebMessage } from '../browser/whatsapp.js';
import { playSpotifyTrack } from '../integrations/spotify.js';
import { listProjectStatus } from '../integrations/projectIntelligence.js';
import { callMcpTool, discoverMcpServers, mcpActionHash } from '../integrations/mcpDiscovery.js';
import { modelRegistry } from '../brain/modelRouting.js';
import { publicPools } from '../brain/modelPool.js';
import { calendarRequest, messageActionHash, sendMessage } from '../integrations/liveAdapters.js';
import { planGroundedResearch } from '../integrations/researchWorkflow.js';
import { getTool } from './registry.js';
import { pluginManager } from '../integrations/pluginManager.js';
import { validateToolInput, validateToolOutput } from './toolSchema.js';
import { actionFingerprint } from '../safety/idempotency.js';
import { diagnostics, researchSearch } from './systemModules.js';
import { searchMemory } from '../memory/memorySearch.js';
import { formatFact, getMemoryStore } from '../memory/memoryStore.js';
import { retrieveFacts } from '../memory/retrieval.js';
import { generateMedia } from '../integrations/mediaGeneration.js';
import { reminderAction } from './reminders.js';
import { resolveKnownSiteOrDomain } from './router.js';

import { describeScreen, locateElement, readRegion } from '../perception/screenUnderstanding.js';

import { describeCamera } from '../perception/cameraUnderstanding.js';
import { generateMorningBriefing } from '../integrations/morningBriefing.js';
import { PROJECT_ROOT } from '../paths.js';



const execFileAsync = promisify(execFile);
const workspaceRoot = PROJECT_ROOT;
const blockedRoots = new Set(['node_modules', 'dist', '.git', 'server/data']);

export function appWindowMatches(app, window) {
  const normalize = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const appId = normalize(window.appId);
  const candidates = [app.id, app.startupWMClass, app.name, String(app.id || '').split('_').at(-1), String(app.id || '').split('-').at(0)].filter(Boolean).map(normalize).filter((value) => value.length >= 2);
  
  const matchesAppId = candidates.some((candidate) =>
    appId === candidate ||
    (candidate.length >= 4 && appId.startsWith(candidate) && /[-_.]/.test(String(window.appId || '').slice(candidate.length))) ||
    (candidate.length >= 4 && appId.startsWith(candidate))
  );
  if (matchesAppId) return true;

  const rawAppId = String(window.appId || '').toLowerCase();
  const rawCandidates = [app.name, app.id, app.startupWMClass].filter(Boolean).map((c) => String(c).toLowerCase());
  if (rawCandidates.some((c) => rawAppId.startsWith(`${c}-`) || rawAppId.endsWith(`-${c}`) || rawAppId.includes(`-${c}-`))) {
    return true;
  }

  if (!appId) {
    return candidates.some((candidate) => normalize(window.title).startsWith(candidate));
  }

  const isBrowserWindow = /^(firefox|zen|chromium|chrome|brave|epiphany|edge)/i.test(window.appId || '');
  const isBrowserApp = /^(firefox|zen|chromium|chrome|brave|epiphany|edge)/i.test(app.id || app.name || '');
  if (isBrowserApp && isBrowserWindow) {
    const title = normalize(window.title);
    if (candidates.some((candidate) => candidate.length >= 4 && (appId.includes(candidate) || title.includes(candidate)))) {
      return true;
    }
  }

  return false;
}

function safePath(input = '.') {
  const candidate = path.resolve(workspaceRoot, input);
  if (candidate !== workspaceRoot && !candidate.startsWith(`${workspaceRoot}${path.sep}`)) throw new Error('Path is outside the JARVIS workspace');
  return candidate;
}

function protectedFile(relative) {
  return relative.split('/').some((part) => ['.git', 'node_modules', '.env'].includes(part) || /^\.env\./.test(part) && part !== '.env.example' || /\.(pem|key|p12|pfx)$/i.test(part)) || relative.startsWith('server/data/');
}

async function inspectDirectory(root, relative = '.', depth = 0) {
  if (depth > 2) return [];
  const current = safePath(relative);
  const entries = await readdir(current, { withFileTypes: true });
  const result = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || blockedRoots.has(entry.name)) continue;
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) result.push({ path: child.replaceAll('\\', '/'), type: 'directory', children: await inspectDirectory(root, child, depth + 1) });
    else result.push({ path: child.replaceAll('\\', '/'), type: 'file' });
  }
  return result;
}

export const implementedToolIds = [
  'projects.status', 'models.list', 'research.plan', 'mcp.servers', 'mcp.call',
  'messages.send', 'browser.open', 'browser.navigate', 'browser.click', 'browser.type',
  'browser.press', 'browser.read', 'browser.content', 'browser.accessibility', 'browser.snapshot', 'browser.screenshot',
  'browser.wait', 'browser.evaluate', 'browser.status', 'browser.handoff',
  'browser.resume', 'browser.close', 'apps.list', 'apps.open', 'project.inspect',
  'files.read', 'command.execute', 'composio.execute', 'tasks.list', 'tasks.manage',
  'reminders.list', 'reminders.create', 'reminders.update', 'reminders.complete', 'reminders.snooze', 'reminders.cancel',
  'memory.search', 'runtime.telemetry', 'diagnostics', 'gmail.latest', 'gmail.send', 'calendar.upcoming',
  'media.generate', 'research.search', 'calendar.create', 'composio.read', 'audio.get_volume',
  'audio.set_volume', 'audio.volume_up', 'audio.volume_down', 'audio.mute', 'audio.unmute',
  'media.status', 'media.play', 'media.pause', 'media.toggle', 'media.next', 'media.previous', 'media.play_music', 'youtube.play', 'spotify.play', 'whatsapp.send',
  'clipboard.read', 'clipboard.write', 'computer.capabilities', 'computer.keypress', 'computer.type', 'pointer.move', 'pointer.click', 'pointer.scroll',

  'screen.capture', 'screen.describe', 'screen.locate', 'screen.read_region',

  'camera.list', 'camera.capture', 'camera.describe',
  'routine.morning_briefing',


  'windows.list', 'windows.get_active', 'windows.find', 'windows.focus', 'windows.minimize', 'windows.maximize', 'windows.restore', 'windows.close',
];

function requireExactApproval(toolId, input, approval, runId = null, hash = actionFingerprint(toolId, input)) {
  if (!approval || approval.status !== 'approved' || approval.toolName !== toolId ||
      approval.actionHash !== hash || approval.consumedAt ||
      Date.parse(approval.expiresAt || 0) <= Date.now() ||
      (approval.runId || null) !== (runId || null)) {
    throw new Error(`This tool requires an approved approvalId bound to the exact ${toolId} action`);
  }
}

async function runTool(toolId, input = {}, context = {}) {
  if (toolId.startsWith('reminders.')) return { ok: true, toolId, data: reminderAction(context.state || {}, toolId.split('.')[1], input) };

  if (toolId === 'pointer.move') return { ok: true, toolId, data: await osPlatform.input.pointerMove(input.x, input.y) };
  if (toolId === 'pointer.click') return { ok: true, toolId, data: await osPlatform.input.pointerClick(input.button) };
  if (toolId === 'pointer.scroll') return { ok: true, toolId, data: await osPlatform.input.pointerScroll(input.dx, input.dy) };
  if (toolId === 'screen.describe') return { ok: true, toolId, data: await describeScreen({ ...input, consent: input.consent ?? true, executionMode: context.state?.modelRouting?.executionMode }) };
  if (toolId === 'screen.locate') return { ok: true, toolId, data: await locateElement(input) };
  if (toolId === 'screen.read_region') return { ok: true, toolId, data: await readRegion(input) };
  if (toolId === 'camera.list') return { ok: true, toolId, data: { devices: await osPlatform.camera.list() } };
  if (toolId === 'camera.capture') return { ok: true, toolId, data: await osPlatform.camera.capture(input.devicePath) };
  if (toolId === 'camera.describe') return { ok: true, toolId, data: await describeCamera({ ...input, consent: input.consent ?? true, executionMode: context.state?.modelRouting?.executionMode }) };
  if (toolId === 'routine.morning_briefing') return { ok: true, toolId, data: { briefing: await generateMorningBriefing(context.state || {}) } };
  if (toolId === 'tasks.list') return { ok: true, toolId, data: { tasks: context.state?.tasks || [] } };
  if (toolId === 'tasks.manage') {
    if (!context.state) throw new Error('Task state is unavailable');
    const tasks = context.state.tasks ||= [];
    if (input.id) {
      const task = tasks.find((item) => item.id === input.id);
      if (!task) throw new Error('Task not found');
      if (input.title !== undefined) task.title = input.title;
      if (input.status !== undefined) task.status = input.status;
      task.updatedAt = new Date().toISOString();
      return { ok: true, toolId, data: { task } };
    }
    if (!input.title) throw new Error('Task title is required');
    const task = { id: `task-${crypto.randomUUID()}`, title: input.title, status: input.status || 'pending', createdAt: new Date().toISOString() };
    tasks.unshift(task);
    return { ok: true, toolId, data: { task } };
  }
  if (toolId === 'memory.search') {
    if (process.env.JARVIS_TEST === '1' && !process.env.JARVIS_DATA_DIR && context.state?.memories) {
      return { ok: true, toolId, data: { results: searchMemory(context.state.memories, input.query) } };
    }
    try {
      const store = getMemoryStore();
      if (context.state?.memories?.length) store.importLegacyMemories(context.state.memories);
      const results = await retrieveFacts({ store, query: input.query, limit: 10, touchAccessed: true });
      return { ok: true, toolId, data: { results: results.map((entry) => ({ ...formatFact(entry.fact), score: entry.score })) } };
    } catch {
      return { ok: true, toolId, data: { results: searchMemory(context.state?.memories || [], input.query) } };
    }
  }
  if (toolId === 'runtime.telemetry') return { ok: true, toolId, data: { telemetry: context.state?.telemetry || {}, runtime: context.state?.runtime || {} } };
  if (toolId === 'diagnostics') return { ok: true, toolId, data: diagnostics(context.state || {}) };
  if (toolId === 'gmail.latest') {
    const result = await executeComposioTool({ toolSlug: 'GMAIL_FETCH_EMAILS', arguments: { user_id: 'me', max_results: input.limit || 10, verbose: false, include_payload: false, label_ids: ['INBOX'] } }, context.fetchImpl || fetch);
    if (!result.successful) throw new Error(result.error || 'Gmail request failed');
    return { ok: true, toolId, data: result.data };
  }
  if (toolId === 'calendar.upcoming') {
    const daysAhead = Number(input.daysAhead || 7);
    const maxResults = Number(input.maxResults || input.limit || 10);
    const timeMin = input.timeMin || new Date().toISOString();
    const timeMax = input.timeMax || new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000).toISOString();
    const args = {
      calendar_id: 'primary',
      max_results: maxResults,
      time_min: timeMin,
      time_max: timeMax,
      single_events: true,
      order_by: 'startTime',
    };
    const result = await executeComposioTool({ toolSlug: 'GOOGLECALENDAR_EVENTS_LIST', arguments: args }, context.fetchImpl || fetch);
    if (!result.successful) throw new Error(result.error || 'Calendar request failed');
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
    return { ok: true, toolId, data: { ...result.data, items: rawEvents, events } };
  }
  if (toolId === 'composio.read') {
    if (composioToolRisk(input.toolSlug) !== 'READ_ONLY') {
      throw new Error(`Tool ${input.toolSlug} has potential side-effects and is not permitted via composio.read; use composio.execute instead`);
    }
    const result = await executeComposioTool(input, context.fetchImpl || fetch);
    if (!result.successful) throw new Error(result.error || 'Composio read failed');
    return { ok: true, toolId, data: result.data, meta: { toolSlug: result.toolSlug, logId: result.logId } };
  }
  if (toolId === 'calendar.create') {
    requireExactApproval(toolId, input, context.approval, context.runId);
    if (process.env.COMPOSIO_API_KEY) {
      const summary = input.summary || input.payload?.summary || input.title || 'New Event';
      const startTime = input.startTime || input.payload?.startTime || input.start || new Date().toISOString();
      const endTime = input.endTime || input.payload?.endTime || input.end || new Date(Date.now() + 3600000).toISOString();
      const description = input.description || input.payload?.description || '';
      const args = {
        calendar_id: 'primary',
        summary,
        description,
        start: { dateTime: startTime },
        end: { dateTime: endTime }
      };
      const result = await executeComposioTool({ toolSlug: 'GOOGLECALENDAR_CREATE_EVENT', arguments: args }, context.fetchImpl || fetch);
      if (!result.successful) throw new Error(result.error || 'Calendar event creation failed');
      return { ok: true, toolId, data: result.data };
    }
    const data = await calendarRequest('POST', input.payload || input);
    return { ok: Boolean(data.configured), toolId, data };
  }
  if (toolId === 'gmail.send') {
    requireExactApproval(toolId, input, context.approval, context.runId);
    const recipient = input.to || input.recipient;
    const subject = input.subject || '(No subject)';
    const body = input.body || input.content || '';
    const args = {
      user_id: 'me',
      recipient_email: recipient,
      subject,
      body
    };
    const result = await executeComposioTool({ toolSlug: 'GMAIL_SEND_EMAIL', arguments: args }, context.fetchImpl || fetch);
    if (!result.successful) throw new Error(result.error || 'Gmail send failed');
    return { ok: true, toolId, data: result.data };
  }
  if (toolId === 'media.generate') return { ok: true, toolId, data: await generateMedia(input.kind, input.prompt, context.fetchImpl || fetch) };
  if (toolId === 'research.search') return { ok: true, toolId, data: await researchSearch(input.query) };
  if (toolId === 'audio.get_volume') return { ok: true, toolId, data: await osPlatform.audio.getVolume() };
  if (toolId === 'audio.set_volume') return { ok: true, toolId, data: await osPlatform.audio.setVolume(input.volume) };
  if (toolId === 'audio.volume_up') return { ok: true, toolId, data: await osPlatform.audio.volumeUp(input.step || 5) };
  if (toolId === 'audio.volume_down') return { ok: true, toolId, data: await osPlatform.audio.volumeDown(input.step || 5) };
  if (toolId === 'audio.mute') return { ok: true, toolId, data: await osPlatform.audio.setMuted(true) };
  if (toolId === 'audio.unmute') return { ok: true, toolId, data: await osPlatform.audio.setMuted(false) };
  if (toolId === 'clipboard.read') return { ok: true, toolId, data: await osPlatform.clipboard.read() };
  if (toolId === 'clipboard.write') return { ok: true, toolId, data: await osPlatform.clipboard.write(input.text) };
  if (toolId === 'computer.capabilities') return { ok: true, toolId, data: await computerCapabilities() };
  if (toolId.startsWith('windows.')) {
    ensureLinuxDesktopEnv();
    const windows = context.platform?.windows || osPlatform.windows;
    if (!windows?.supported) throw windowError('WINDOW_OPERATION_UNSUPPORTED', 'Window control is unavailable on this desktop');
    if (toolId === 'windows.list') return { ok: true, toolId, data: { windows: await windows.list() } };
    if (toolId === 'windows.get_active') return { ok: true, toolId, data: { window: await windows.getActive() } };
    if (toolId === 'windows.find') return { ok: true, toolId, data: { window: await windows.find(input.target) } };
    if (toolId === 'windows.close') requireExactApproval(toolId, input, context.approval, context.runId);
    const action = toolId.split('.')[1];
    return { ok: true, toolId, data: { window: await windows[action](input.target) } };
  }
  if (toolId === 'computer.keypress' || toolId === 'computer.type') {
    if (!getTool(toolId)?.enabled) throw new Error('Desktop input requires JARVIS_DESKTOP_INPUT=1 and JARVIS_AUTH_TOKEN');
    requireExactApproval(toolId, input, context.approval, context.runId);
    const platform = context.platform || osPlatform;
    if (!input.target?.windowId) throw windowError('WINDOW_NOT_FOUND', 'Desktop input requires an exact approved window');
    await platform.input.startSession();
    const active = await platform.windows.getActive();
    if (active?.windowId !== input.target.windowId || active.appId !== input.target.appId || input.target.processId && active.processId !== input.target.processId) throw windowError('TARGET_FOCUS_CHANGED', 'Desktop focus changed after approval; no input was sent');
    const data = toolId === 'computer.keypress' ? await platform.input.keypress(input.keys) : await platform.input.type(input.text);
    return { ok: data.sent > 0, toolId, data };
  }
  if (toolId === 'screen.capture') return { ok: true, toolId, data: await osPlatform.screen.capture(input) };
  if (toolId === 'media.status') return { ok: true, toolId, data: await osPlatform.media.status(input.player) };
  if (toolId === 'media.play_music') {
    const rawQuery = String(input.query || input.song || input.title || input.search || '').trim();
    if (!rawQuery) throw new Error('A search query is required for media.play_music');
    const data = await osPlatform.media.playMusic(rawQuery, input);
    return { ok: Boolean(data.status === 'playing'), toolId, data };
  }
  if (toolId.startsWith('media.') && toolId !== 'media.generate') {
    const action = toolId.split('.')[1];
    const data = await osPlatform.media[action](input.player);
    return { ok: data.verified === true, toolId, data };
  }
  if (toolId === 'youtube.play') {
    const rawQuery = String(input.query || input.song || input.title || input.search || '').trim();
    if (!rawQuery) throw new Error('A search query is required for youtube.play');
    const data = await playYouTubeVideo(rawQuery, {
      browserManager: context.browserManager || browserManager,
      openDesktopUrl: context.openDesktopUrl || openDesktopUrl,
      ...(input.directWatch !== undefined ? { directWatch: input.directWatch } : (context.directWatch !== undefined ? { directWatch: context.directWatch } : {}))
    });
    return { ok: true, toolId, data };
  }
  if (toolId === 'spotify.play') {
    const rawQuery = String(input.query || input.song || input.track || input.search || '').trim();
    if (!rawQuery) throw new Error('A search query is required for spotify.play');
    const data = await playSpotifyTrack(rawQuery, {
      runExec: context.runExec,
      fetchImpl: context.fetchImpl,
      waitMs: context.waitMs
    });
    return { ok: true, toolId, data };
  }
  if (toolId === 'projects.status') return { ok: true, toolId, data: { projects: await listProjectStatus() } };
  if (toolId === 'models.list') return { ok: true, toolId, data: { models: modelRegistry(), providerPools: publicPools() } };
  if (toolId === 'research.plan') { const data = await planGroundedResearch(input); return { ok: data.status === 'sources_collected', toolId, data }; }
  if (toolId === 'mcp.servers') return { ok: true, toolId, data: { servers: await discoverMcpServers() } };
  if (toolId === 'mcp.call') {
    requireExactApproval(toolId, input, context.approval, context.runId, mcpActionHash(input));
    const data = await callMcpTool(input, { fetchImpl: context.fetchImpl || fetch });
    return { ok: !data.isError, toolId, data };
  }
  if (toolId === 'whatsapp.send') {
    const recipient = input.recipient || input.to || input.contact || '';
    const message = input.message || input.text || input.body || '';
    const data = await sendWhatsAppWebMessage(recipient, message, { browserManager: context.browserManager || browserManager });
    return { ok: Boolean(data.delivered), toolId, data };
  }
  if (toolId === 'messages.send') {
    if (String(input.channel || '').toLowerCase() === 'whatsapp' || String(input.provider || '').toLowerCase() === 'whatsapp') {
      const recipient = input.recipient || input.to || input.contact || '';
      const message = input.message || input.text || input.body || '';
      const data = await sendWhatsAppWebMessage(recipient, message, { browserManager: context.browserManager || browserManager });
      return { ok: Boolean(data.delivered), toolId, data };
    }
    requireExactApproval(toolId, input, context.approval, context.runId, messageActionHash(input));
    const data = await sendMessage(input);
    return { ok: Boolean(data.delivered), toolId, data };
  }
  if (toolId.startsWith('browser.')) {
    if (toolId === 'browser.status') return { ok: true, toolId, data: browserManager.getStatus() };
    if (toolId === 'browser.press' || toolId === 'browser.evaluate') requireExactApproval(toolId, input, context.approval, context.runId);
    if (toolId === 'browser.open') {
      const url = String(input.url || '').trim();
      if (!url) throw new Error('A valid URL is required for browser.open');
      const data = await openDesktopUrl(url);
      const windows = context.platform?.windows || osPlatform.windows;
      let window = null;
      if (windows?.supported) {
        try {
          const all = await windows.list();
          const browserWindow = all.find((w) => /zen|firefox|chromium|chrome|brave/i.test(w.appId || w.title || ''));
          if (browserWindow) {
            window = await windows.focus({ windowId: browserWindow.windowId }).catch(() => null);
          }
        } catch {}
      }
      return { ok: true, toolId, data: { status: 'opened', url, window, platform: osPlatform.os } };
    }
    const actions = {
      'browser.open': () => openDesktopUrl(input.url),
      'browser.navigate': () => browserManager.navigate(input.url, { mode: input.mode }),
      'browser.click': () => browserManager.click(input.selector, { mode: input.mode }),
      'browser.type': () => browserManager.type(input.selector, input.text, { mode: input.mode }),
      'browser.press': () => browserManager.press(input.key, input.selector, { mode: input.mode }),
      'browser.read': () => browserManager.read(),
      'browser.content': () => browserManager.getPageContent(),
      'browser.accessibility': () => browserManager.getAccessibilityTree(),
      'browser.snapshot': () => browserManager.snapshot(),
      'browser.screenshot': () => browserManager.screenshot(),
      'browser.wait': () => browserManager.waitFor(input.selector, input.timeout),
      'browser.evaluate': () => browserManager.evaluate(input.code),
      'browser.handoff': () => browserManager.handoff(input.url),
      'browser.resume': () => browserManager.resume(),
      'browser.close': () => browserManager.close(),
    };
    if (actions[toolId]) { const data = await actions[toolId](); return { ok: !data.humanActionRequired, toolId, data }; }
  }
  if (toolId === 'apps.list') return { ok: true, toolId, data: { apps: await osPlatform.apps.list(), platform: osPlatform.os } };
  if (toolId === 'apps.open') {
    const name = String(input.name || '').trim();
    if (!name || name.length > 120) throw new Error('Application name must contain 1 to 120 characters');
    const targetUrl = typeof input.url === 'string' && input.url.trim() ? input.url.trim() : (Array.isArray(input.args) && input.args[0] ? String(input.args[0]) : null);
    const extraArgs = targetUrl ? [targetUrl] : (Array.isArray(input.args) ? input.args : []);
    ensureLinuxDesktopEnv();
    const windows = context.platform?.windows || osPlatform.windows;
    if (windows?.supported) {
      const apps = context.platform?.apps || osPlatform.apps;
      let resolution = resolveApp(name, await apps.list());
      if (resolution.status !== 'resolved') {
        const site = resolveKnownSiteOrDomain(name);
        if (site) {
          const opener = context.openDesktopUrl || openDesktopUrl;
          const browserData = await opener(site.url);
          return { ok: true, toolId, data: { ...browserData, status: 'opened_in_browser', url: site.url, verified: true } };
        }
        if (resolution.status === 'not_found') {
          try {
            const binaryLaunch = await apps.open(name, targetUrl || extraArgs);
            if (binaryLaunch.status === 'launched') {
              resolution = { status: 'resolved', app: binaryLaunch.app, match: binaryLaunch.match };
            }
          } catch {}
        }
      }
      if (resolution.status !== 'resolved') {
        return { ok: false, toolId, data: resolution };
      }
      const app = resolution.app;
      const findMatches = async () => {
        const all = await windows.list();
        return all.filter((window) => appWindowMatches(app, window));
      };
      let matches = await findMatches();
      if (matches.length >= 1 && !targetUrl && extraArgs.length === 0) {
        const targetWindow = matches.find((m) => m.active) || matches[0];
        return { ok: true, toolId, data: { status: 'focused', app, window: await windows.focus({ windowId: targetWindow.windowId }), verified: true } };
      }
      let launched;
      try { launched = await apps.open(name, targetUrl || extraArgs); }
      catch (error) { throw windowError('APP_LAUNCH_FAILED', `${app.name} could not be launched: ${error.message}`); }
      if (launched.status !== 'launched') return { ok: false, toolId, data: launched };
      for (let attempt = 0; attempt < 16; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        matches = await findMatches();
        if (matches.length >= 1) {
          const targetWindow = matches.find((m) => m.active) || matches[0];
          return { ok: true, toolId, data: { status: 'launched', app, window: await windows.focus({ windowId: targetWindow.windowId }), verified: true } };
        }
      }
      throw windowError('WINDOW_NOT_FOUND', `${app.name} launched but no matching window appeared`);
    }
    const result = await osPlatform.apps.open(name, targetUrl || extraArgs);
    if (result.status !== 'launched') {
      const site = resolveKnownSiteOrDomain(name);
      if (site) {
        const browserData = await browserManager.handoff(site.url);
        return { ok: true, toolId, data: { ...browserData, status: 'opened_in_browser', url: site.url, verified: true } };
      }
    }
    return { ok: result.status === 'launched', toolId, data: result };
  }
  if (toolId === 'project.inspect') return { ok: true, toolId, data: { root: workspaceRoot, entries: await inspectDirectory(workspaceRoot) } };
  if (toolId === 'files.read') {
    const file = safePath(input.path);
    if (protectedFile(path.relative(workspaceRoot, file).replaceAll('\\', '/'))) throw new Error('Requested file is protected');
    const actual = await realpath(file);
    if (actual !== workspaceRoot && !actual.startsWith(`${workspaceRoot}${path.sep}`)) throw new Error('Path is outside the JARVIS workspace');
    const relative = path.relative(workspaceRoot, actual).replaceAll('\\', '/');
    if (protectedFile(relative)) throw new Error('Requested file is protected');
    const info = await stat(file);
    if (!info.isFile()) throw new Error('Requested path is not a file');
    if (info.size > 1_000_000) throw new Error('File exceeds the 1 MB read limit');
    return { ok: true, toolId, data: { path: relative, content: await readFile(actual, 'utf8'), bytes: info.size } };
  }
  if (toolId === 'command.execute') {
    const command = String(input.command || '').trim();
    if (!command || /[;&|`<>]/.test(command)) throw new Error('Only a single executable command without shell operators is allowed');
    requireExactApproval(toolId, input, context.approval, context.runId);
    const [executable, ...args] = command.split(/\s+/);
    const result = await execFileAsync(executable, args, { cwd: workspaceRoot, timeout: 30_000, windowsHide: true, maxBuffer: 1_000_000 });
    return { ok: true, toolId, data: { stdout: result.stdout, stderr: result.stderr, code: 0 } };
  }
  if (toolId === 'composio.execute') {
    if (composioToolRisk(input.toolSlug) !== 'READ_ONLY') {
      requireExactApproval(toolId, input, context.approval, context.runId, composioActionHash(input));
    }
    const result = await executeComposioTool(input, context.fetchImpl || fetch);
    if (!result.successful) throw new Error(result.error || 'Composio tool execution failed');
    return { ok: true, toolId, data: result.data, meta: { toolSlug: result.toolSlug, logId: result.logId } };
  }
  throw new Error(`Unknown or unavailable tool: ${toolId}`);
}

export async function executeTool(toolId, input = {}, context = {}) {
  const tool = getTool(toolId);
  const isPluginTool = pluginManager.hasToolHandler(toolId);
  if (!tool || (!implementedToolIds.includes(toolId) && !isPluginTool)) {
    throw new Error(`Unknown or unavailable tool: ${toolId}`);
  }
  validateToolInput(tool.inputSchema, input);

  const startTime = Date.now();
  await pluginManager.triggerHook('preToolCall', {
    toolId,
    input,
    context,
    timestamp: startTime,
  });

  let result;
  let executionError = null;
  try {
    if (isPluginTool) {
      const handler = pluginManager.getToolHandler(toolId);
      const res = await handler(input, context);
      result = (res && typeof res === 'object' && 'ok' in res)
        ? res
        : { ok: true, toolId, data: res };
    } else {
      result = await runTool(toolId, input, context);
    }
  } catch (err) {
    executionError = err;
    throw err;
  } finally {
    const durationMs = Date.now() - startTime;
    await pluginManager.triggerHook('postToolCall', {
      toolId,
      input,
      result,
      error: executionError,
      durationMs,
      context,
      timestamp: Date.now(),
    }).catch((hookErr) => {
      if (!executionError) console.warn('[PluginManager] postToolCall error:', hookErr.message);
    });
  }

  return validateToolOutput(tool.outputSchema, result);
}

export function emergencyStop() {
  try {
    browserManager.close().catch(() => {});
  } catch (e) {}
}

export { playYouTubeVideo };
