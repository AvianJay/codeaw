import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import YAML from 'yaml';
import { afterEach, expect, it, vi } from 'vitest';
import { ResponsesClient } from '../src/companion/llm.js';
import { TaskStore } from '../src/companion/tasks.js';
import { newFakeSession, startTestBridge, TestClient, type TestBridge } from './helpers.js';

let tb: TestBridge, c: TestClient;
const calls: any[] = [];
const route = '_codeaw/companion/';
const request = (name: string, p = {}) => c.request(route + name, p);
const make = () => ({ id: randomUUID(), label: 'Test', prompt: 'echo hello', trigger: { kind: 'manual' }, delivery: 'silent' });
const run = (id: string, requestId = randomUUID()) => request('tasks/run', { id, requestId });
async function setup(workers = false) {
  calls.length = 0;
  tb = await startTestBridge({ modelSettings: true, runtime: { allowBackgroundDelegation: workers }, autoAccept: { default: 'all' },
    companion: { apiKey: 'private-key', baseUrl: 'https://gateway.test', protocol: 'chat', importClaudeMcp: false,
      briefing: { enabled: false }, checkins: { enabled: false } },
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/models')) return Response.json({ data: [] });
      expect(String(url)).toBe('https://gateway.test/v1/chat/completions');
      calls.push(JSON.parse(String(init?.body)));
      return Response.json({ choices: [{ message: { content: 'done' }, finish_reason: 'stop' }], usage: { total_tokens: 12 } });
    } });
  fs.writeFileSync(tb.loaded.file, YAML.stringify(tb.loaded.config));
  c = await TestClient.connect(tb.url, tb.tokenFor('phone'));
}
afterEach(async () => { c?.close(); await tb?.stop(); });

it('monitors changes before inference, delivers once, chains completion and records distinct scheduled runs', async () => {
  await setup();
  const task = { ...make(), memory: 'demo' };
  const child = { ...make(), trigger: { kind: 'after', taskId: task.id } };
  await request('memory/write', { name: 'demo', body: '1', description: 'demo', type: 'user' });
  await request('tasks/create', { task });
  await request('tasks/create', { task });
  await request('tasks/create', { task: child });
  expect((await run(task.id)).status).toBe('unchanged');
  expect(calls).toHaveLength(0);
  const ids = new Set();
  for (const body of ['2','3']) {
    await request('memory/write', { name: 'demo', body, description: 'demo', type: 'user' });
    const key = randomUUID();
    const a = await run(task.id, key);
    expect((await run(task.id, key)).runId).toBe(a.runId);
    await vi.waitFor(async () => {
      const { tasks } = await request('tasks/list');
      expect(tasks).toHaveLength(2);
      expect(tasks[1].history[0]).toMatchObject({ status: 'completed', originRunId: a.runId });
    });
    const { runs } = await c.request('_codeaw/runs/list', { sessionId: a.sessionId });
    expect(runs[1]).toMatchObject({ runId: a.runId, taskId: task.id, delivery: 'silent', state: 'completed', kind: 'scheduled' });
    ids.add(a.runId);
  }
  expect(c.received.filter(m => m.method === '_codeaw/activity' && m.params.silent && m.params.state === 'idle')).toHaveLength(4);
  expect(ids.size).toBe(2);
  expect(calls).toHaveLength(4);
  expect(calls.every(body => body.messages.length === 2 && !body.tools.some((t:any) => t.type !== 'function'))).toBe(true);
  await request('configure', { settings: { paused: true } });
  await expect(run(task.id)).rejects.toThrow(/paused/);
  await request('configure', { settings: { paused: false } });
  expect((await run(task.id)).status).toBe('unchanged');
  await request('tasks/state', { id: task.id, state: 'archived' });
  await expect(request('tasks/state', { id: task.id, state: 'active' })).rejects.toThrow(/Archived/);
  const exported = await request('profile/export');
  expect(exported.protocol).toBe('chat');
  expect(JSON.stringify(exported)).not.toMatch(/private-key|gateway.test|echo hello/);
});

it('binds opted-in worker sessions and rejects changed settings without home inference', async () => {
  await setup(true);
  const { sessionId } = await newFakeSession(c, tb.home);
  const { workers } = await request('tasks/list');
  expect(workers[0].sessionId).toBe(sessionId);
  const task = { ...make(), worker: { sessionId, fingerprint: workers[0].fingerprint } };
  await request('tasks/create', { task });
  const a = await run(task.id);
  expect(a.sessionId).toBe(sessionId);
  await vi.waitFor(async () => expect((await request('tasks/list')).tasks[0].history[0].status).toBe('completed'));
  expect((await c.request('_codeaw/runs/list',{ sessionId })).runs[0]).toMatchObject({ taskId: task.id, state: 'completed', delivery: 'silent' });
  await c.request('session/set_config_option', { sessionId, configId:'reasoning_effort', value:'high' });
  await expect(run(task.id)).rejects.toThrow(/Worker/);
  expect(calls).toHaveLength(0);
});

it('claims interval before dispatch, recovers uncertain outcomes without replay, rejects unauthorized workers', async () => {
  await setup();
  const { sessionId } = await newFakeSession(c, tb.home);
  await expect(request('tasks/create', { task: { ...make(), worker: { sessionId, fingerprint: 'a'.repeat(64) } } })).rejects.toThrow(/Worker/);
  const dispatch = vi.fn(async () => ({ sessionId, runId: randomUUID(), done: new Promise<'completed'>(() => {}) }));
  const host = { dispatch, verify: vi.fn(), ready: () => true, snapshot: () => 'x' };
  const store = new TaskStore(tb.home,host);
  const task = { ...make(), trigger: { kind: 'interval', everyMinutes: 5 } };
  store.create(task);
  const due = store.list()[0].next!;
  await Promise.all([store.tick(due),store.tick(due)]);
  const reopened = new TaskStore(tb.home,host);
  await reopened.tick(due);
  expect(reopened.list()[0].history[0].status).toBe('interrupted');
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('normalizes fragmented chat tool calls and usage, never dispatches a truncated batch', async () => {
  const frames = [{ choices: [{ delta: { tool_calls: [{ index: 0, id:'x', function:{ name:'now', arguments:'{' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] }, finish_reason:'tool_calls' }] },
    { choices: [], usage: { total_tokens: 42 } }];
  const client = new ResponsesClient({ protocol:'chat', baseUrl:'https://example.com', apiKey:'test', fetchImpl: async (_,init) => {
    const body = JSON.parse(String(init?.body));
    expect(body.messages.map((m:any) => m.role)).toEqual(['assistant','tool','tool']);
    expect(body.messages[0].tool_calls).toHaveLength(2);
    return new Response(frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join(''), {headers:{'content-type':'text/event-stream'}});
  } });
  const stream = () => client.stream({ model:'m', input:[...['a','b'].map(call_id => ({ type:'function_call' as const, name:'now', arguments:'{}', call_id })),
    ...['a','b'].map(call_id => ({ type:'function_call_output' as const, call_id, output:'ok' }))] });
  expect(await stream()).toMatchObject({ calls:[{ name:'now', callId:'x', arguments:'{}' }],usage:{totalTokens:42} });
  frames.splice(1);
  await expect(stream()).rejects.toThrow(/before completion/);
});
