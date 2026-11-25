import { executeModelPool } from './modelPool.js';
import { invokeToolRequest } from '../core/toolRuntime.js';
import { selectRelevantTools } from '../core/toolFilter.js';
import { modelCallableTools } from '../safety/toolPolicy.js';

const modelName = (id) => id.replaceAll('.', '__');

export async function executeModelToolLoop(options, dependencies = {}) {
  const model = dependencies.model || executeModelPool;
  const invoke = dependencies.invoke || invokeToolRequest;
  const available = selectRelevantTools(options.request, modelCallableTools(options.state), options.context).tools;
  const byName = new Map(available.flatMap((tool) => [[modelName(tool.id), tool], [tool.id, tool]]));
  const toolSpecs = available.map((tool) => ({ type: 'function', function: { name: modelName(tool.id), description: tool.description, parameters: tool.inputSchema } }));
  const initialContent = options.attachments?.length
    ? [
        { type: 'text', text: options.request },
        ...options.attachments.map((att) => ({
          type: 'image_url',
          image_url: { url: att.dataUrl || `data:${att.mimeType || 'image/png'};base64,${att.base64}` }
        }))
      ]
    : options.request;
  const transcript = [...(options.context || []), { role: 'user', content: initialContent }];
  const calls = [];
  let usage = { tokens: 0, inputTokens: 0, outputTokens: 0, cost: 0 };
  const started = Date.now();
  const maxSteps = options.maxSteps || 10;
  const timeoutMs = options.timeoutMs || 120_000;
  for (let step = 0; step < maxSteps; step += 1) {
    if (Date.now() - started > timeoutMs) throw Object.assign(new Error('Model tool loop timed out'), { code: 'TOOL_TIMEOUT' });
    const result = await model({ ...options, context: [], messagesOverride: transcript, toolSpecs });
    for (const key of Object.keys(usage)) usage[key] += Number(result[key] || 0);
    if (!result.toolCalls?.length) return { ...result, ...usage, executedToolCalls: calls };
    if (result.toolCalls.length > 4) throw Object.assign(new Error('Model requested too many tools'), { code: 'TOOL_LIMIT_EXCEEDED' });
    transcript.push({ role: 'assistant', content: result.reply || null, tool_calls: result.toolCalls });
    for (const call of result.toolCalls) {
      const tool = byName.get(call.function?.name);
      let output;
      try {
        if (!tool) throw Object.assign(new Error('Tool is not available to this model run'), { code: 'TOOL_UNAVAILABLE' });
        const args = JSON.parse(call.function.arguments || '{}');
        const response = await invoke(options.state, { toolId: tool.id, input: args, runId: options.continuationState?.runId || null, stepId: call.id, idempotencyKey: call.id, resumeOnApproval: true });
        output = response.body;
        if (response.status === 202) return { ...result, ...usage, executedToolCalls: calls, approvalRequired: true, approval: output.approval };
        if (response.status !== 200) throw Object.assign(new Error(output?.error || output?.code || 'Tool execution failed'), { code: output?.code || 'TOOL_ERROR' });
        calls.push({ id: call.id, tool: tool.id, input: args, result: output, status: output.ok ? 'completed' : 'failed' });
      } catch (error) {
        output = { ok: false, code: error.code || 'TOOL_ERROR', error: error.message };
        calls.push({ id: call.id, tool: tool?.id || call.function?.name, status: 'failed', result: output });
      }
      transcript.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(output) });
    }
  }
  throw Object.assign(new Error(`Model tool loop exceeded ${maxSteps} steps`), { code: 'TOOL_LIMIT_EXCEEDED' });
}
