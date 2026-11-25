import { chmod, mkdir, readFile, rename, unlink, writeFile, readdir } from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { failRun } from './runEngine.js';
import { DEFAULT_APPROVAL_POLICY } from '../safety/approvalPolicy.js';
import { expirePendingApprovals } from '../safety/approvalExpiry.js';
import { assertSafeDataWrite, DATA_DIR } from '../paths.js';

const activeRoot = () => process.env.JARVIS_DATA_DIR || DATA_DIR;
const stateFilePath = () => path.join(activeRoot(), 'state.json');
const seed = {
  runtime: { startedAt: new Date().toISOString(), usage: { requests: 0, tokens: 0, cost: 0 }, latency: { routerMs: 0, modelMs: 0, toolMs: 0, policyMs: 0, databaseMs: 0, totalMs: 0, samples: 0 } },
  provider: { id: 'local', label: 'Local model', model: 'qwen3:4b', baseUrl: 'http://127.0.0.1:11434/v1', configured: false },
  modelRouting: { jarvisMode: 'normal', modelMode: 'auto', manualModel: 'agent_brain', manualFallbackAllowed: true, routingWorkflow: 'cascade', providerHealth: {}, telemetry: [] },
  tasks: [],
  reminders: [],
  approvals: [],
  approvalPolicy: DEFAULT_APPROVAL_POLICY,
  activity: [],
  conversations: [],
  workflows: [],
  memories: [],
  documents: [],
  integrations: [],
  runs: [],
  toolExecutions: [],
  mediaJobs: [],
};

let statePromise;
let updateQueue = Promise.resolve();

export async function writeJsonAtomically(target, value) {
  assertSafeDataWrite(target);
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temporary, target);
    await chmod(target, 0o600);
  } finally {
    await unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
}

export function recoverInterruptedRuns(runs = []) {
  let recovered = 0;
  for (const run of runs) {
    if (!['queued', 'planning', 'running'].includes(run.status)) continue;
    failRun(run, new Error('JARVIS stopped before this Run completed'));
    run.errors.at(-1).code = 'SERVICE_RESTARTED';
    recovered += 1;
  }
  return recovered;
}

async function load() {
  const root = activeRoot();
  const file = stateFilePath();
  assertSafeDataWrite(root);
  await mkdir(root, { recursive: true });
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    await chmod(file, 0o600);
    const interrupted = recoverInterruptedRuns(parsed.runs);
    const expiredApprovals = expirePendingApprovals(parsed);
    let removedDemoSeed = false;
    if (!parsed.demoSeedRemoved) {
      const demoTasks = new Map([['task-1', 'Research quantum computing'], ['task-2', 'Message Arjun'], ['task-3', 'Review system architecture'], ['task-4', 'Prepare meeting agenda']]);
      const demoApprovals = new Map([['approval-1', 'Access external API'], ['approval-2', 'Install dependencies'], ['approval-3', 'Execute shell command'], ['approval-4', 'Send email to team']]);
      const demoWorkflows = new Map([['workflow-1', 'Morning intelligence brief'], ['workflow-2', 'Repository health scan'], ['workflow-3', 'Meeting preparation']]);
      parsed.tasks = (parsed.tasks || []).filter((item) => demoTasks.get(item.id) !== item.title);
      parsed.approvals = (parsed.approvals || []).filter((item) => demoApprovals.get(item.id) !== item.title);
      parsed.workflows = (parsed.workflows || []).filter((item) => demoWorkflows.get(item.id) !== item.name);
      parsed.demoSeedRemoved = true;
      removedDemoSeed = true;
    }
    
    let migratedModels = false;
    const aliases = {
      'muse-spark-1.2': 'agent_brain',
      'nemotron-3-nano-omni': 'perception',
      'glm-5.2': 'fallback'
    };
    let needsMigration = false;
    if (parsed.modelRouting?.manualModel && aliases[parsed.modelRouting.manualModel]) needsMigration = true;
    if (parsed.runs?.some(run => run.logicalModel && aliases[run.logicalModel])) needsMigration = true;

    if (needsMigration) {
      const rawContent = await readFile(file, 'utf8');
      const backupFile = path.join(root, `state.backup-${Date.now()}.json`);
      await writeJsonAtomically(backupFile, JSON.parse(rawContent));
      try {
        const files = await readdir(root);
        const backups = files.filter(f => f.startsWith('state.backup-')).sort();
        while (backups.length > 5) await unlink(path.join(root, backups.shift())).catch(() => {});
      } catch (err) {}

      if (parsed.modelRouting?.manualModel && aliases[parsed.modelRouting.manualModel]) {
        parsed.modelRouting.manualModel = aliases[parsed.modelRouting.manualModel];
      }
      if (parsed.runs) {
        for (const run of parsed.runs) {
          if (run.logicalModel && aliases[run.logicalModel]) {
            run.logicalModel = aliases[run.logicalModel];
          }
        }
      }
      migratedModels = true;
    }
    pruneState(parsed);
    if (interrupted || removedDemoSeed || expiredApprovals.length || migratedModels) await writeJsonAtomically(file, parsed);

    return { ...structuredClone(seed), ...parsed, approvalPolicy: { ...DEFAULT_APPROVAL_POLICY, ...(parsed.approvalPolicy || {}) }, reminders: parsed.reminders || [], runtime: { ...seed.runtime, ...(parsed.runtime || {}), usage: { ...seed.runtime.usage, ...(parsed.runtime?.usage || {}) }, latency: { ...seed.runtime.latency, ...(parsed.runtime?.latency || {}) } }, provider: { ...seed.provider, ...(parsed.provider || {}) }, modelRouting: { ...seed.modelRouting, ...(parsed.modelRouting || {}), providerHealth: parsed.modelRouting?.providerHealth || {}, telemetry: parsed.modelRouting?.telemetry || [] }, conversations: parsed.conversations || [], workflows: parsed.workflows || structuredClone(seed.workflows), runs: parsed.runs || [], toolExecutions: parsed.toolExecutions || [], mediaJobs: parsed.mediaJobs || [] };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await writeJsonAtomically(file, seed);
    return structuredClone(seed);
  }
}

export function pruneState(state) {
  if (!state || typeof state !== 'object') return state;
  if (Array.isArray(state.conversations) && state.conversations.length > 100) {
    state.conversations = state.conversations.slice(-100);
  }
  if (Array.isArray(state.runs) && state.runs.length > 100) {
    state.runs = state.runs.slice(-100);
  }
  if (Array.isArray(state.approvals) && state.approvals.length > 100) {
    const pending = state.approvals.filter((item) => item.status === 'pending');
    const others = state.approvals.filter((item) => item.status !== 'pending');
    const allowedOthers = Math.max(0, 100 - pending.length);
    state.approvals = [...others.slice(-allowedOthers), ...pending];
  }
  if (Array.isArray(state.activity) && state.activity.length > 200) {
    state.activity = state.activity.slice(-200);
  }
  if (Array.isArray(state.auditLog) && state.auditLog.length > 200) {
    state.auditLog = state.auditLog.slice(-200);
  }
  if (Array.isArray(state.toolExecutions) && state.toolExecutions.length > 100) {
    state.toolExecutions = state.toolExecutions.slice(-100);
  }
  if (state.modelRouting && Array.isArray(state.modelRouting.telemetry) && state.modelRouting.telemetry.length > 100) {
    state.modelRouting.telemetry = state.modelRouting.telemetry.slice(-100);
  }
  return state;
}

export function resetStateCache() {
  statePromise = null;
}

export async function getState() {
  statePromise ??= load();
  return statePromise;
}

export async function updateState(mutator) {
  const operation = updateQueue.then(async () => {
    const current = await getState();
    const next = await mutator(current) || current;
    pruneState(next);
    await writeJsonAtomically(stateFilePath(), next);
    statePromise = Promise.resolve(next);
    return next;
  });
  updateQueue = operation.catch(() => undefined);
  return operation;
}

export function activityEntry(type, message, meta = {}) {
  return { id: `activity-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, type, message, meta, at: new Date().toISOString() };
}
