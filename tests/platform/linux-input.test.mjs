import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createLinuxInput, parseKeypress } from '../../server/platform/linux/input.js';
import { getTool } from '../../server/core/registry.js';
import { invokeToolRequest } from '../../server/core/toolRuntime.js';
import { routeRequest } from '../../server/core/router.js';

test('desktop key parser accepts bounded combinations and rejects modifier-only input', () => {
  assert.deepEqual(parseKeypress('Ctrl + Alt + J'), [0xffe3, 0xffe9, 106]);
  assert.deepEqual(parseKeypress('Enter'), [0xff0d]);
  assert.deepEqual(parseKeypress('F12'), [0xffc9]);
  assert.throws(() => parseKeypress('Ctrl+Alt'));
  assert.throws(() => parseKeypress('Ctrl+Ctrl+J'));
  assert.throws(() => parseKeypress('Ctrl+J+K'));
});

test('unambiguous dictation and key commands route without a model', () => {
  assert.deepEqual(routeRequest('type: how to make a Jarvis from beginning').args, { text: 'how to make a Jarvis from beginning' });
  assert.equal(routeRequest('press Ctrl+L').capability, 'computer.keypress');
  assert.equal(routeRequest('press Enter').args.keys, 'Enter');
  assert.equal(routeRequest('what type of computer is this').route, 'MODEL');
});

test('desktop input provider reuses a single helper and cleans up', async () => {
  let launches = 0;
  let killed = 0;
  const requests = [];
  const spawnImpl = (_program, _args, options) => {
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore']);
    launches++;
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.kill = () => { killed++; child.emit('exit', 0); };
    child.stdin.on('data', (chunk) => {
      const request = JSON.parse(chunk.toString());
      requests.push(request);
      child.stdout.write(`${JSON.stringify({ id: request.id, ok: true, devices: 1, sent: request.action === 'type' ? request.text.length : request.action === 'keypress' ? request.symbols.length : 0 })}\n`);
    });
    return child;
  };
  const input = createLinuxInput({ spawnImpl, idleTimeoutMs: 1000 });
  assert.equal((await input.startSession()).devices, 1);
  assert.equal((await input.keypress('Ctrl+J')).sent, 2);
  assert.equal((await input.type('hello')).sent, 5);
  assert.throws(() => input.type('hello\n'), /Use computer.keypress/);
  assert.equal(launches, 1);
  assert.deepEqual(requests.map((request) => request.action), ['start', 'keypress', 'type']);
  input.close();
  assert.equal(killed, 1);
});

test('desktop input remains disabled by default and requires exact one-use approval', async () => {
  const previous = {
    flag: process.env.JARVIS_DESKTOP_INPUT,
    token: process.env.JARVIS_AUTH_TOKEN,
    desktop: process.env.XDG_CURRENT_DESKTOP,
    session: process.env.XDG_SESSION_TYPE,
    hyprland: process.env.HYPRLAND_INSTANCE_SIGNATURE
  };
  try {
    delete process.env.JARVIS_DESKTOP_INPUT;
    delete process.env.JARVIS_AUTH_TOKEN;
    delete process.env.HYPRLAND_INSTANCE_SIGNATURE;
    delete process.env.XDG_CURRENT_DESKTOP;
    delete process.env.XDG_SESSION_TYPE;
    assert.equal(getTool('computer.type').enabled, false);

    // Test KDE desktop input activation
    process.env.XDG_CURRENT_DESKTOP = 'KDE';
    process.env.XDG_SESSION_TYPE = 'wayland';
    delete process.env.HYPRLAND_INSTANCE_SIGNATURE;
    process.env.JARVIS_DESKTOP_INPUT = '1';
    process.env.JARVIS_AUTH_TOKEN = 'test-token';
    assert.equal(getTool('computer.type').enabled, true);

    // Test Hyprland desktop input activation
    process.env.XDG_CURRENT_DESKTOP = 'Hyprland';
    process.env.HYPRLAND_INSTANCE_SIGNATURE = 'hypr-123';
    assert.equal(getTool('computer.type').enabled, true);

    const state = { approvals: [], activity: [], toolExecutions: [] };
    const persist = async (mutate) => mutate(state);
    const execute = async (toolId, input) => ({ ok: true, toolId, data: { sent: input.text.length } });
    const window = { windowId: 'test-window', appId: 'test-app', processId: 42 };
    const platform = { windows: { supported: true, getActive: async () => window, find: async () => window } };
    const dependencies = { persist, execute, platform };
    const missingKey = await invokeToolRequest(state, { toolId: 'computer.type', input: { text: 'hello' } }, dependencies);
    assert.equal(missingKey.body.code, 'IDEMPOTENCY_KEY_REQUIRED');
    const pending = await invokeToolRequest(state, { toolId: 'computer.type', input: { text: 'hello' }, idempotencyKey: 'input-1' }, dependencies);
    assert.equal(pending.status, 202);
    assert.match(pending.body.approval.sub, /hello/);
    pending.body.approval.status = 'approved';
    const wrong = await invokeToolRequest(state, { toolId: 'computer.type', input: { text: 'other' }, idempotencyKey: 'input-2', approvalId: pending.body.approval.id }, dependencies);
    assert.equal(wrong.status, 403);
    const correct = await invokeToolRequest(state, { toolId: 'computer.type', input: { text: 'hello' }, idempotencyKey: 'input-1', approvalId: pending.body.approval.id }, dependencies);
    assert.equal(correct.status, 200);
    assert.equal(state.approvals[0].status, 'consumed');
    const chatPending = await invokeToolRequest(state, { toolId: 'computer.keypress', input: { keys: 'Enter' }, runId: 'run-chat', idempotencyKey: 'input-chat', resumeOnApproval: true }, dependencies);
    assert.deepEqual(chatPending.body.approval.pendingRequest, { toolId: 'computer.keypress', input: { keys: 'Enter', target: window }, runId: 'run-chat', idempotencyKey: 'input-chat' });
  } finally {
    if (previous.flag === undefined) delete process.env.JARVIS_DESKTOP_INPUT; else process.env.JARVIS_DESKTOP_INPUT = previous.flag;
    if (previous.token === undefined) delete process.env.JARVIS_AUTH_TOKEN; else process.env.JARVIS_AUTH_TOKEN = previous.token;
    if (previous.desktop === undefined) delete process.env.XDG_CURRENT_DESKTOP; else process.env.XDG_CURRENT_DESKTOP = previous.desktop;
    if (previous.session === undefined) delete process.env.XDG_SESSION_TYPE; else process.env.XDG_SESSION_TYPE = previous.session;
    if (previous.hyprland === undefined) delete process.env.HYPRLAND_INSTANCE_SIGNATURE; else process.env.HYPRLAND_INSTANCE_SIGNATURE = previous.hyprland;
  }
});

test('Hyprland wtype backend executes keypress and type commands', async () => {
  const spawned = [];
  const spawnImpl = (cmd, args) => {
    spawned.push({ cmd, args });
    const proc = new EventEmitter();
    process.nextTick(() => proc.emit('exit', 0));
    return proc;
  };
  const input = createLinuxInput({ isHyprland: true, spawnImpl });
  const keyResult = await input.keypress('Ctrl+Alt+J');
  assert.equal(keyResult.backend, 'wtype');
  assert.equal(spawned[0].cmd, 'wtype');
  assert.deepEqual(spawned[0].args, ['-M', 'ctrl', '-M', 'alt', '-k', 'j', '-m', 'alt', '-m', 'ctrl']);

  const typeResult = await input.type('hello hyprland');
  assert.equal(typeResult.backend, 'wtype');
  assert.equal(spawned[1].cmd, 'wtype');
  assert.deepEqual(spawned[1].args, ['--', 'hello hyprland']);
});

test('Hyprland wtype backend reports clean error when wtype binary is missing', async () => {
  const spawnImpl = () => {
    const proc = new EventEmitter();
    process.nextTick(() => proc.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' })));
    return proc;
  };
  const input = createLinuxInput({ isHyprland: true, spawnImpl });
  await assert.rejects(async () => {
    await input.type('test');
  }, (err) => {
    assert.equal(err.code, 'INPUT_TOOL_MISSING');
    assert.match(err.message, /pacman -S wtype/);
    return true;
  });
});

test('Hyprland pointerMove backend dispatches movecursor with integer coordinates', async () => {
  const spawned = [];
  const spawnImpl = (cmd, args) => {
    spawned.push({ cmd, args });
    const proc = new EventEmitter();
    process.nextTick(() => proc.emit('exit', 0));
    return proc;
  };
  const input = createLinuxInput({ isHyprland: true, spawnImpl });
  const result = await input.pointerMove(512.4, 768.8);
  assert.equal(result.sent, 1);
  assert.equal(result.backend, 'hyprctl');
  assert.equal(spawned[0].cmd, 'hyprctl');
  assert.deepEqual(spawned[0].args, ['dispatch', 'movecursor', '512', '769']);

  await assert.rejects(async () => {
    await input.pointerMove('abc', NaN);
  }, (err) => {
    assert.equal(err.code, 'INPUT_INVALID');
    return true;
  });
});

test('Hyprland pointerMove reports clean error when hyprctl binary is missing', async () => {
  const spawnImpl = () => {
    const proc = new EventEmitter();
    process.nextTick(() => proc.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' })));
    return proc;
  };
  const input = createLinuxInput({ isHyprland: true, spawnImpl });
  await assert.rejects(async () => {
    await input.pointerMove(100, 200);
  }, (err) => {
    assert.equal(err.code, 'INPUT_TOOL_MISSING');
    assert.match(err.message, /requires "hyprctl"/);
    return true;
  });
});

