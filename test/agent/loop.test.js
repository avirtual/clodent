import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { EVENT_TYPES } from '../../src/agent/events.js';
import { createAgent, INTERRUPT_MARKER } from '../../src/agent/loop.js';
import { ASK_DENIAL, hookPaths } from '../../src/agent/permission.js';
import { createHookFirer, emptyOutcome } from '../../src/hooks/fire.js';
import { createLedger } from '../../src/cost/ledger.js';
import { INTERRUPTED_RESULT } from '../../src/text.js';
import { createBash } from '../../src/tools/bash.js';
import { createTools } from '../../src/tools/index.js';
import { createFakeFetch } from '../helpers/fake-fetch.js';
import { sse, sseError, sseEvents } from '../helpers/sse-builder.js';
import { assertValidHistory } from '../helpers/valid-history.js';
import { plant, useTempDir } from '../tools/tmp-dir.js';

const MODEL = 'claude-opus-5-5';

function harness(responses, { tools = [], permission = 'yolo', budgetUsd, cwd = '/work', onEvent, sleep, history, interrupted, hooks, cacheTtl, ask, scope, now = () => 0 } = {}) {
  const events = [];
  const sleeps = [];
  const fetch = createFakeFetch(responses);
  const ledger = createLedger({ budgetUsd }, {});
  const agent = createAgent(
    { model: MODEL, system: 'You are a test.', tools, permission, history, interrupted, cacheTtl, ask },
    {
      fetch,
      env: { ANTHROPIC_API_KEY: 'sk-test' },
      cwd,
      sleep: async (ms, signal) => {
        sleeps.push(ms);
        await sleep?.(ms, signal);
      },
      random: () => 0.5,
      now,
      ledger,
      hooks,
      scope,
      emit: (e) => {
        events.push(e);
        onEvent?.(e);
      },
    },
  );
  return { agent, events, sleeps, fetch, ledger, types: () => events.map((e) => e.type), of: (type) => events.filter((e) => e.type === type) };
}

function fakeTool(name, kind, log, result = { content: `${name} ok`, isError: false }) {
  return {
    name,
    kind,
    description: `${name} tool`,
    input_schema: { type: 'object', properties: {} },
    summary: (input) => `${name}:${input.n ?? ''}`,
    run: async (input, ctx) => {
      log.push({ name, input, signal: ctx.signal });
      return result;
    },
  };
}

function strip(messages) {
  return JSON.parse(JSON.stringify(messages, (key, value) => (key === 'cache_control' ? undefined : value)));
}

const textReply = (text, extra = {}) => ({ body: sse({ blocks: [{ type: 'text', text }], ...extra }) });
const toolReply = (uses, extra = {}) => ({
  body: sse({
    blocks: [
      { type: 'thinking', thinking: 'plan', signature: 'sig-1' },
      ...uses.map((u, i) => ({ type: 'tool_use', id: `toolu_${i + 1}`, ...u })),
    ],
    stopReason: 'tool_use',
    ...extra,
  }),
});

test('EVENT_TYPES is a frozen list naming every event the loop emits', () => {
  assert.ok(Object.isFrozen(EVENT_TYPES));
  assert.deepEqual(EVENT_TYPES, [
    'session_start', 'request_start', 'text_delta', 'thinking_delta', 'assistant_message', 'message_append', 'tool_use',
    'permission_request', 'permission', 'tool_result', 'side_request', 'turn_end', 'budget_stop', 'thinking_unbound',
    'warning', 'error', 'interrupted', 'compact_start', 'compacted',
    'session_end',
  ]);
});

test('session_start names the model, cwd, tools and permission mode', () => {
  const h = harness([], { tools: [fakeTool('A', 'read', [])], permission: 'ask' });
  assert.deepEqual(h.events, [{ type: 'session_start', model: MODEL, cwd: '/work', tools: ['A'], permission: 'ask' }]);
});

test('the wire gets the tools sorted by name, marked on the last; session_start and tool dispatch keep the given order', async () => {
  const log = [];
  const tools = ['Write', 'Bash', 'Read'].map((name) => fakeTool(name, 'read', log));
  const h = harness([toolReply([{ name: 'Write', input: { n: 1 } }]), textReply('ok')], { tools, cacheTtl: '1h' });
  assert.deepEqual(h.of('session_start')[0].tools, ['Write', 'Bash', 'Read']);
  assert.deepEqual(await h.agent.runTurn('go'), { stopReason: 'end_turn', ok: true });
  assert.deepEqual(log.map((entry) => entry.name), ['Write']);
  for (const call of h.fetch.calls) {
    assert.deepEqual(call.body.tools.map((tool) => tool.name), ['Bash', 'Read', 'Write']);
    assert.deepEqual(call.body.tools.map((tool) => tool.cache_control), [undefined, undefined, { type: 'ephemeral', ttl: '1h' }]);
    assert.deepEqual(call.body.system[0].cache_control, { type: 'ephemeral', ttl: '1h' });
  }
  assert.deepEqual(tools.map((tool) => tool.name), ['Write', 'Bash', 'Read']);
});

test('a text-only turn streams deltas, records the message and ends ok', async () => {
  const h = harness([{ body: 'text-only.sse' }]);
  assert.deepEqual(await h.agent.runTurn('hi'), { stopReason: 'end_turn', ok: true });
  assert.deepEqual(h.types(), [
    'session_start', 'message_append', 'request_start', 'text_delta', 'text_delta', 'message_append', 'assistant_message', 'turn_end',
  ]);
  assert.deepEqual(h.of('text_delta').map((e) => [e.text, e.index]), [['Hello', 0], [', world!', 0]]);
  const [msg] = h.of('assistant_message');
  assert.equal(msg.message.content[0].text, 'Hello, world!');
  assert.equal(msg.priced, true);
  assert.ok(msg.usd > 0);
  assert.equal(msg.durationMs, 0);
  const [end] = h.of('turn_end');
  assert.equal(end.stopReason, 'end_turn');
  assert.deepEqual(end.turn.tokens, { in: 25, cacheRead: 0, cacheWrite: 0, out: 15 });
  assert.deepEqual(h.agent.messages(), [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Hello, world!' }] },
  ]);
});

test('tool definitions go on the wire without kind, summary or run', async () => {
  const h = harness([textReply('ok')], { tools: createTools() });
  await h.agent.runTurn('hi');
  const sent = strip(h.fetch.calls[0].body.tools);
  assert.deepEqual(sent.map((t) => Object.keys(t)), sent.map(() => ['name', 'description', 'input_schema']));
  assert.deepEqual(sent.map((t) => t.name), ['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'WebFetch', 'WebSearch', 'Write']);
  assert.deepEqual(h.of('session_start')[0].tools, ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob', 'WebSearch', 'WebFetch']);
});

test('tool_use runs a real Read, then the next request carries thinking, tool_use and tool_result', async (t) => {
  const dir = await useTempDir(t);
  await plant(dir, { 'notes.md': 'alpha\nbeta\n' });
  const h = harness([toolReply([{ name: 'Read', input: { file_path: 'notes.md' } }]), textReply('done')], {
    tools: createTools(),
    cwd: dir,
  });
  assert.deepEqual(await h.agent.runTurn('read notes'), { stopReason: 'end_turn', ok: true });
  assert.equal(h.fetch.calls.length, 2);
  assert.deepEqual(strip(h.fetch.calls[1].body.messages), [
    { role: 'user', content: [{ type: 'text', text: 'read notes' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'plan', signature: 'sig-1' },
        { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'notes.md' } },
      ],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '     1\talpha\n     2\tbeta', is_error: false }],
    },
  ]);
  const [use] = h.of('tool_use');
  assert.deepEqual(use, { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'notes.md' }, summary: 'notes.md' });
  assert.deepEqual(h.of('permission'), [{ type: 'permission', id: 'toolu_1', name: 'Read', decision: 'allow' }]);
  const [result] = h.of('tool_result');
  assert.equal(result.isError, false);
  assert.equal(typeof result.durationMs, 'number');
  assert.equal(h.of('turn_end')[0].turn.requests, 2);
});

test('two tool_use blocks run in order and both results go in one user message', async () => {
  const log = [];
  const tools = [fakeTool('A', 'read', log), fakeTool('B', 'read', log, { content: 'B broke', isError: true })];
  const h = harness([toolReply([{ name: 'B', input: { n: 1 } }, { name: 'A', input: { n: 2 } }]), textReply('done')], { tools });
  await h.agent.runTurn('go');
  assert.deepEqual(log.map((l) => l.name), ['B', 'A']);
  const last = h.fetch.calls[1].body.messages.at(-1);
  assert.deepEqual(strip(last.content), [
    { type: 'tool_result', tool_use_id: 'toolu_1', content: 'B broke', is_error: true },
    { type: 'tool_result', tool_use_id: 'toolu_2', content: 'A ok', is_error: false },
  ]);
  assert.deepEqual(h.types().filter((x) => x.startsWith('tool_') || x === 'permission'), [
    'tool_use', 'permission', 'tool_result', 'tool_use', 'permission', 'tool_result',
  ]);
  assertValidHistory(h.agent.messages());
});

test('an unknown tool name gets an is_error result and the loop goes on', async () => {
  const h = harness([toolReply([{ name: 'Nope', input: {} }]), textReply('ok')]);
  assert.equal((await h.agent.runTurn('go')).ok, true);
  assert.deepEqual(strip(h.fetch.calls[1].body.messages.at(-1).content), [
    { type: 'tool_result', tool_use_id: 'toolu_1', content: 'unknown tool Nope', is_error: true },
  ]);
  assert.deepEqual(h.of('permission'), []);
});

test('an unknown short name gets a hint only when exactly one offered tool is mcp__<server>__<name>; the hinted tool never runs', async () => {
  const log = [];
  const tools = ['mcp__clodex__ticket', 'mcp__clodex__dm', 'mcp__other__dm', 'mcp____cron', 'Ticket'].map((name) => fakeTool(name, 'exec', log));
  const calls = ['ticket', 'dm', 'nope', 'cron', 'TICKET'].map((name) => ({ name, input: {} }));
  const h = harness([toolReply(calls), textReply('ok')], { tools });
  assert.equal((await h.agent.runTurn('go')).ok, true);
  assert.deepEqual(strip(h.fetch.calls[1].body.messages.at(-1).content).map((block) => [block.content, block.is_error]), [
    ['unknown tool ticket: call it as mcp__clodex__ticket', true],
    ['unknown tool dm', true],
    ['unknown tool nope', true],
    ['unknown tool cron', true],
    ['unknown tool TICKET', true],
  ]);
  assert.deepEqual(log, []);
  assert.deepEqual(h.of('permission'), []);
  assert.deepEqual(h.of('tool_result').map((e) => e.durationMs), [0, 0, 0, 0, 0]);
});

test('a tool that throws becomes an is_error result instead of a crash', async () => {
  const tool = { ...fakeTool('T', 'read', []), run: async () => { throw new Error('kaboom'); } };
  const h = harness([toolReply([{ name: 'T', input: {} }]), textReply('ok')], { tools: [tool] });
  assert.equal((await h.agent.runTurn('go')).ok, true);
  assert.equal(h.of('tool_result')[0].content, 'T failed: kaboom');
});

test('under ask, Write is denied with the reason as an is_error result and no file is written', async (t) => {
  const dir = await useTempDir(t);
  const h = harness([toolReply([{ name: 'Write', input: { file_path: 'out.txt', content: 'x' } }]), textReply('ok')], {
    tools: createTools(),
    cwd: dir,
    permission: 'ask',
  });
  await h.agent.runTurn('write');
  assert.equal(existsSync(join(dir, 'out.txt')), false);
  assert.deepEqual(h.of('permission'), [{ type: 'permission', id: 'toolu_1', name: 'Write', decision: 'deny', reason: ASK_DENIAL }]);
  assert.deepEqual(strip(h.fetch.calls[1].body.messages.at(-1).content), [
    { type: 'tool_result', tool_use_id: 'toolu_1', content: ASK_DENIAL, is_error: true },
  ]);
});

test('under accept-edits, a Write whose path resolves inside .git from the session cwd asks', async () => {
  const log = [];
  const h = harness([toolReply([{ name: 'Write', input: { file_path: 'config' } }]), textReply('ok')], {
    tools: [fakeTool('Write', 'write', log)],
    cwd: '/work/.git',
    permission: 'accept-edits',
  });
  await h.agent.runTurn('write');
  assert.deepEqual(log, []);
  assert.deepEqual(h.of('permission'), [{ type: 'permission', id: 'toolu_1', name: 'Write', decision: 'deny', reason: ASK_DENIAL }]);
});

test('under accept-edits, a Write to the script a hook command names asks once', async () => {
  const log = [];
  const asked = [];
  const settings = { hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: 'bash "$CLODENT_PROJECT_DIR/scripts/pre.sh"' }] }] } };
  const scope = { dirs: [], protect: hookPaths(settings, { cwd: '/work', home: '/home/u' }) };
  const ask = async (request) => (asked.push(request.id), { allow: false });
  const h = harness([toolReply([{ name: 'Write', input: { file_path: 'scripts/pre.sh' } }]), textReply('ok')], {
    tools: [fakeTool('Write', 'write', log)],
    permission: 'accept-edits',
    scope,
    ask,
  });
  await h.agent.runTurn('write');
  assert.deepEqual([asked, log], [['toolu_1'], []]);
});

test('under yolo, Write creates the file', async (t) => {
  const dir = await useTempDir(t);
  const h = harness([toolReply([{ name: 'Write', input: { file_path: 'out.txt', content: 'x' } }]), textReply('ok')], {
    tools: createTools(),
    cwd: dir,
    permission: 'yolo',
  });
  await h.agent.runTurn('write');
  assert.equal(existsSync(join(dir, 'out.txt')), true);
  assert.equal(h.of('permission')[0].decision, 'allow');
});

test('under read-only, a Bash command that is not read-only is denied and never spawned', async () => {
  const spawned = [];
  const tools = createTools({ spawn: (...args) => spawned.push(args) });
  const h = harness([toolReply([{ name: 'Bash', input: { command: 'touch x' } }]), textReply('ok')], { tools, permission: 'read-only' });
  await h.agent.runTurn('touch');
  assert.deepEqual(spawned, []);
  assert.deepEqual(h.of('tool_result').map((e) => [e.content, e.isError]), [['--read-only: Bash command is not read-only (touch is not a read-only command)', true]]);
});

test('an interrupt that lands during PreToolUse stops the call before it runs', async () => {
  const controller = new AbortController();
  const log = [];
  const hooks = {
    fire: async (event) => {
      if (event === 'PreToolUse') controller.abort();
      return emptyOutcome();
    },
  };
  const h = harness([toolReply([{ name: 'W', input: {} }]), textReply('never')], { tools: [fakeTool('W', 'write', log)], hooks });
  await h.agent.runTurn('go', { signal: controller.signal });
  assert.deepEqual(log, []);
  assert.deepEqual(h.of('tool_result').map((e) => [e.id, e.content, e.isError]), [['toolu_1', INTERRUPTED_RESULT, true]]);
});

test('a PreToolUse ask on a read tool asks like a settings ask rule: in the ask and accept-edits modes, refused with ASK_DENIAL without an ask answer or under read-only, run under yolo', async () => {
  const hooks = { fire: async (event) => ({ ...emptyOutcome(), ...(event === 'PreToolUse' ? { decision: 'ask', reason: 'hook asks' } : {}) }) };
  const cases = [
    ['ask', true, 'allow', 1],
    ['accept-edits', true, 'allow', 1],
    ['ask', false, 'deny', 0],
    ['read-only', true, 'deny', 0],
    ['yolo', true, 'allow', 0],
  ];
  for (const [permission, answers, decision, asks] of cases) {
    const log = [];
    const asked = [];
    const ask = answers ? async (request) => (asked.push(request.id), { allow: true }) : undefined;
    const h = harness([toolReply([{ name: 'R', input: { n: 1 } }]), textReply('done')], { tools: [fakeTool('R', 'read', log)], permission, hooks, ask });
    await h.agent.runTurn('go');
    const label = `${permission} ${answers ? 'with' : 'without'} an ask answer`;
    assert.deepEqual([h.of('permission')[0].decision, asked.length, log.length], [decision, asks, decision === 'allow' ? 1 : 0], label);
    if (decision === 'deny') assert.equal(h.of('permission')[0].reason, ASK_DENIAL, label);
  }
});

test('Stop context is dropped: the next turn of the same agent does not carry it', async () => {
  const context = { Stop: ['stop context'], UserPromptSubmit: ['submit context'] };
  const hooks = { fire: async (event) => ({ ...emptyOutcome(), additionalContext: context[event] ?? [] }) };
  const h = harness([textReply('one'), textReply('two')], { hooks });
  await h.agent.runTurn('first');
  await h.agent.runTurn('second');
  const sent = JSON.stringify(h.fetch.calls[1].body.messages);
  assert.equal(sent.includes('submit context'), true);
  assert.equal(sent.includes('stop context'), false);
});

test('a budget below the first request cost stops before the second request', async () => {
  const log = [];
  const h = harness([toolReply([{ name: 'A', input: {} }]), textReply('never')], {
    tools: [fakeTool('A', 'read', log)],
    budgetUsd: 0.0001,
  });
  assert.deepEqual(await h.agent.runTurn('go'), { stopReason: 'budget', ok: false });
  assert.equal(h.fetch.calls.length, 1);
  const [stop] = h.of('budget_stop');
  assert.equal(stop.result.ok, false);
  assert.equal(stop.result.budgetUsd, 0.0001);
  assert.equal(h.of('turn_end')[0].stopReason, 'budget');
  assertValidHistory(h.agent.messages());
});

test('pause_turn re-sends with no new user content', async () => {
  const h = harness([textReply('part one', { stopReason: 'pause_turn' }), textReply('part two')]);
  assert.deepEqual(await h.agent.runTurn('go'), { stopReason: 'end_turn', ok: true });
  assert.equal(h.fetch.calls.length, 2);
  assert.deepEqual(strip(h.fetch.calls[1].body.messages), [
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'part one' }] },
  ]);
  assertValidHistory(h.agent.messages());
});

test('max_tokens warns and ends not ok; refusal ends not ok without a warning', async () => {
  const h = harness([textReply('cut', { stopReason: 'max_tokens' })]);
  assert.deepEqual(await h.agent.runTurn('go'), { stopReason: 'max_tokens', ok: false });
  assert.deepEqual(h.of('warning'), [{ type: 'warning', message: 'response hit max_tokens' }]);
  const r = harness([textReply('no', { stopReason: 'refusal' })]);
  assert.deepEqual(await r.agent.runTurn('go'), { stopReason: 'refusal', ok: false });
  assert.deepEqual(r.of('warning'), []);
});

test('a pre-stream 529 or network retry warns with the status and the wait, marked as an http retry', async () => {
  const overloaded = { status: 529, headers: { 'retry-after': '3' }, body: JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }) };
  const h = harness([overloaded, { status: 503, body: 'upstream down' }, { error: new TypeError('fetch failed') }, { body: 'text-only.sse' }]);
  assert.deepEqual(await h.agent.runTurn('go'), { stopReason: 'end_turn', ok: true });
  assert.deepEqual(h.sleeps, [3000, 2000, 4000]);
  assert.deepEqual(h.of('warning'), [
    { type: 'warning', message: '529 Overloaded; retrying in 3 s', retry: 'http' },
    { type: 'warning', message: 'HTTP 503; retrying in 2 s', retry: 'http' },
    { type: 'warning', message: 'fetch failed; retrying in 4 s', retry: 'http' },
  ]);
  assert.deepEqual(h.of('request_start').map((e) => e.attempt), [1]);
});

test('stop_sequence ends ok; an unknown stop_reason warns and ends not ok', async () => {
  const s = harness([textReply('x', { stopReason: 'stop_sequence' })]);
  assert.deepEqual(await s.agent.runTurn('go'), { stopReason: 'stop_sequence', ok: true });
  const u = harness([textReply('x', { stopReason: 'model_context_window_exceeded' })]);
  assert.deepEqual(await u.agent.runTurn('go'), { stopReason: 'model_context_window_exceeded', ok: false });
  assert.deepEqual(u.of('warning'), [{ type: 'warning', message: 'unexpected stop_reason model_context_window_exceeded' }]);
});

test('a mid-stream overloaded error re-sends the same request after 2 s', async () => {
  const h = harness([{ body: 'error-mid-stream.sse' }, { body: 'text-only.sse' }]);
  assert.deepEqual(await h.agent.runTurn('go'), { stopReason: 'end_turn', ok: true });
  assert.deepEqual(h.sleeps, [2000]);
  assert.deepEqual(h.fetch.calls[0].body, h.fetch.calls[1].body);
  assert.deepEqual(h.of('request_start').map((e) => e.attempt), [1, 2]);
  assert.deepEqual(h.of('warning'), [{ type: 'warning', message: 'Overloaded; retrying in 2 s', retry: 'stream' }]);
  assert.deepEqual(h.agent.messages()[1], { role: 'assistant', content: [{ type: 'text', text: 'Hello, world!' }] });
});

test('an abort during the mid-stream retry wait discards the partial of the failed attempt', async () => {
  const controller = new AbortController();
  const head = sseEvents({ blocks: [{ type: 'text', text: 'Completed.' }] }).slice(0, 4).join('');
  const h = harness([{ body: head + sseError('overloaded_error', 'Overloaded') }], {
    sleep: async (ms, signal) => {
      controller.abort();
      signal.throwIfAborted();
    },
  });
  assert.deepEqual(await h.agent.runTurn('go', { signal: controller.signal }), { stopReason: 'interrupted', ok: false });
  assert.deepEqual(h.sleeps, [2000]);
  assert.deepEqual(h.agent.messages(), [{ role: 'user', content: [{ type: 'text', text: 'go' }] }]);
  assert.deepEqual(h.of('message_append').map((e) => e.kind), ['prompt']);
});

const failedAfterDelta = sseEvents({ blocks: [{ type: 'text', text: 'lost' }], usage: { input_tokens: 40, cache_read_input_tokens: 6, cache_creation_input_tokens: 3, output_tokens: 7 } }).slice(0, -1).join('') + sseError('overloaded_error', 'Overloaded');

test('a mid-stream error after message_start charges that attempt, and the turn line adds the retry that succeeded', async () => {
  const h = harness([{ body: failedAfterDelta }, textReply('ok')]);
  assert.deepEqual(await h.agent.runTurn('go'), { stopReason: 'end_turn', ok: true });
  const [{ turn }] = h.of('turn_end');
  assert.deepEqual([turn.requests, turn.tokens], [2, { in: 140, cacheRead: 6, cacheWrite: 3, out: 27 }]);
  assert.deepEqual(h.ledger.session(), turn);
  assert.equal(h.of('assistant_message')[0].usd, (100 * 4 + 20 * 20) / 1e6);
});

test('an interrupt after message_start charges the partial usage, output 0 before any message_delta', async () => {
  const controller = new AbortController();
  const h = harness([{ body: sse({ blocks: [{ type: 'text', text: ['a', 'b'] }], usage: { input_tokens: 50, cache_read_input_tokens: 8 } }) }], {
    onEvent: (e) => {
      if (e.type === 'text_delta') controller.abort();
    },
  });
  assert.deepEqual(await h.agent.runTurn('go', { signal: controller.signal }), { stopReason: 'interrupted', ok: false });
  const [{ turn }] = h.of('turn_end');
  assert.deepEqual([turn.requests, turn.tokens], [1, { in: 50, cacheRead: 8, cacheWrite: 0, out: 0 }]);
  assert.equal(h.ledger.session().requests, 1);
});

test('a mid-stream retry the budget no longer covers is refused before it is announced or sent', async () => {
  const h = harness([{ body: 'error-mid-stream.sse' }, textReply('never')], { budgetUsd: 0.00015 });
  assert.deepEqual(await h.agent.runTurn('go'), { stopReason: 'budget', ok: false });
  assert.equal(h.fetch.calls.length, 1);
  assert.deepEqual(h.sleeps, []);
  assert.deepEqual(h.of('warning'), []);
  assert.deepEqual(h.of('budget_stop')[0].result, { ok: false, spentUsd: 0.0001, nextEstimateUsd: 0.0001, budgetUsd: 0.00015 });
  assert.deepEqual(h.of('turn_end').map((e) => [e.stopReason, e.turn.requests, e.turn.tokens.in]), [['budget', 1, 25]]);
});

test('three mid-stream overloaded errors in a row emit the API message and end not ok', async () => {
  const h = harness([{ body: 'error-mid-stream.sse' }, { body: 'error-mid-stream.sse' }, { body: 'error-mid-stream.sse' }]);
  assert.deepEqual(await h.agent.runTurn('go'), { stopReason: 'error', ok: false });
  assert.deepEqual(h.sleeps, [2000, 4000]);
  assert.deepEqual(h.of('error'), [{ type: 'error', message: 'Overloaded', errorType: 'overloaded_error', status: null, apiError: { status: null, type: 'overloaded_error', message: 'Overloaded', request_id: null }, contextWindowExceeded: false }]);
  assert.equal(h.of('turn_end').length, 1);
});

test('a mid-stream api_error retries; other mid-stream and HTTP errors do not', async () => {
  const head = sseEvents({ blocks: [{ type: 'text', text: 'x' }] }).slice(0, 3).join('');
  const api = harness([{ body: head + sseError('api_error', 'Internal') }, textReply('ok')]);
  assert.equal((await api.agent.runTurn('go')).ok, true);
  const bad = harness([{ body: head + sseError('invalid_request_error', 'bad thing') }]);
  assert.equal((await bad.agent.runTurn('go')).ok, false);
  assert.deepEqual(bad.sleeps, []);
  assert.deepEqual(bad.of('error')[0], { type: 'error', message: 'bad thing', errorType: 'invalid_request_error', status: null, apiError: { status: null, type: 'invalid_request_error', message: 'bad thing', request_id: null }, contextWindowExceeded: false });
  const http = harness([{ status: 400, body: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'credit balance is too low' } }) }]);
  assert.equal((await http.agent.runTurn('go')).ok, false);
  assert.deepEqual(http.of('error')[0], { type: 'error', message: 'credit balance is too low', errorType: 'invalid_request_error', status: 400, apiError: { status: 400, type: 'invalid_request_error', message: 'credit balance is too low', request_id: null }, contextWindowExceeded: false });
  assert.deepEqual(http.agent.messages(), [{ role: 'user', content: [{ type: 'text', text: 'go' }] }]);
});

test('an interrupt mid-stream keeps completed text, and the next request alternates and carries the marker', async () => {
  const controller = new AbortController();
  const body = sse({ blocks: [{ type: 'text', text: 'Kept.' }, { type: 'text', text: ['Cut ', 'off'] }, { type: 'tool_use', id: 't', name: 'A', input: {} }] });
  const h = harness([{ body }, textReply('fresh')], {
    onEvent: (e) => {
      if (e.type === 'text_delta' && e.index === 1) controller.abort();
    },
  });
  assert.deepEqual(await h.agent.runTurn('first', { signal: controller.signal }), { stopReason: 'interrupted', ok: false });
  assert.deepEqual(h.types().slice(-2), ['interrupted', 'turn_end']);
  assert.deepEqual(h.of('assistant_message'), []);
  assert.deepEqual(h.agent.messages()[1], { role: 'assistant', content: [{ type: 'text', text: 'Kept.' }] });
  assert.deepEqual(await h.agent.runTurn('second'), { stopReason: 'end_turn', ok: true });
  const sent = strip(h.fetch.calls[1].body.messages);
  assertValidHistory(sent);
  assert.deepEqual(sent.at(-1), {
    role: 'user',
    content: [{ type: 'text', text: 'second' }, { type: 'text', text: INTERRUPT_MARKER }],
  });
});

test('an interrupt with nothing kept merges the next prompt into the same user message', async () => {
  const controller = new AbortController();
  const h = harness([{ body: sse({ blocks: [{ type: 'text', text: ['a', 'b'] }] }) }, textReply('ok')], {
    onEvent: (e) => e.type === 'text_delta' && controller.abort(),
  });
  await h.agent.runTurn('first', { signal: controller.signal });
  await h.agent.runTurn('second');
  const sent = strip(h.fetch.calls[1].body.messages);
  assertValidHistory(sent);
  assert.deepEqual(sent, [
    { role: 'user', content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }, { type: 'text', text: INTERRUPT_MARKER }] },
  ]);
});

test('an interrupt during a tool run passes the signal, keeps that result and synthesizes the rest', async () => {
  const controller = new AbortController();
  const seen = [];
  const slow = {
    ...fakeTool('Slow', 'read', []),
    run: (input, ctx) =>
      new Promise((resolve) => {
        seen.push(ctx.signal);
        ctx.signal.addEventListener('abort', () => resolve({ content: 'stopped early', isError: true }), { once: true });
      }),
  };
  const log = [];
  const h = harness([toolReply([{ name: 'Slow', input: {} }, { name: 'A', input: {} }]), textReply('after')], {
    tools: [slow, fakeTool('A', 'read', log)],
    onEvent: (e) => e.type === 'tool_use' && e.name === 'Slow' && queueMicrotask(() => controller.abort()),
  });
  assert.deepEqual(await h.agent.runTurn('go', { signal: controller.signal }), { stopReason: 'interrupted', ok: false });
  assert.equal(seen[0], controller.signal);
  assert.deepEqual(log, []);
  assert.deepEqual(h.of('tool_result').map((e) => [e.id, e.content]), [['toolu_1', 'stopped early'], ['toolu_2', INTERRUPTED_RESULT]]);
  assert.equal(h.fetch.calls.length, 1);
  await h.agent.runTurn('next');
  const sent = strip(h.fetch.calls[1].body.messages);
  assertValidHistory(sent);
  assert.deepEqual(sent.at(-1).content, [
    { type: 'tool_result', tool_use_id: 'toolu_1', content: 'stopped early', is_error: true },
    { type: 'tool_result', tool_use_id: 'toolu_2', content: INTERRUPTED_RESULT, is_error: true },
    { type: 'text', text: 'next' },
    { type: 'text', text: INTERRUPT_MARKER },
  ]);
});

test('endSession emits session_end with the session aggregate', async () => {
  const h = harness([{ body: 'text-only.sse' }, { body: 'text-only.sse' }]);
  await h.agent.runTurn('a');
  await h.agent.runTurn('b');
  const session = h.agent.endSession();
  assert.equal(session.requests, 2);
  assert.deepEqual(h.events.at(-1), { type: 'session_end', session });
  assert.deepEqual(h.of('turn_end').map((e) => e.turn.requests), [1, 1]);
});

test('every emitted event type is in EVENT_TYPES', async () => {
  const h = harness([toolReply([{ name: 'Nope', input: {} }]), { body: 'error-mid-stream.sse' }, { body: 'thinking-text.sse' }]);
  await h.agent.runTurn('go');
  h.agent.endSession();
  for (const type of h.types()) assert.ok(EVENT_TYPES.includes(type), type);
});

test('every append emits message_append with the blocks just appended, its kind and meta', async () => {
  const h = harness([toolReply([{ name: 'A', input: { n: 1 } }]), textReply('done')], { tools: [fakeTool('A', 'read', [])] });
  await h.agent.runTurn('go');
  const appends = h.of('message_append');
  assert.deepEqual(appends.map((e) => [e.role, e.kind]), [['user', 'prompt'], ['assistant', 'assistant'], ['user', 'tool_results'], ['assistant', 'assistant']]);
  assert.deepEqual(appends[0], { type: 'message_append', role: 'user', content: [{ type: 'text', text: 'go' }], kind: 'prompt', meta: {} });
  assert.deepEqual(appends[2].content, [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'A ok', is_error: false }]);
  assert.deepEqual(appends[2].meta, {});
  const [first] = h.of('assistant_message');
  assert.deepEqual(appends[1].content, first.message.content);
  assert.deepEqual(appends[1].meta, { message: first.message, requestId: first.requestId, durationMs: first.durationMs, usd: first.usd, prefixSha256: appends[1].meta.prefixSha256 });
  assert.match(appends[1].meta.prefixSha256, /^[0-9a-f]{64}$/);
  const types = h.types();
  assert.equal(types[types.indexOf('assistant_message') - 1], 'message_append');
});

test('an interrupt emits message_append of kind partial for the kept text', async () => {
  const controller = new AbortController();
  const body = sse({ blocks: [{ type: 'text', text: 'Kept.' }, { type: 'text', text: ['Cut ', 'off'] }] });
  const h = harness([{ body }], { onEvent: (e) => e.type === 'text_delta' && e.index === 1 && controller.abort() });
  await h.agent.runTurn('go', { signal: controller.signal });
  const appends = h.of('message_append');
  assert.deepEqual(appends.at(-1), { type: 'message_append', role: 'assistant', content: [{ type: 'text', text: 'Kept.' }], kind: 'partial', meta: { prefixSha256: appends.at(-1).meta.prefixSha256 } });
  assert.match(appends.at(-1).meta.prefixSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(h.types().slice(-3), ['message_append', 'interrupted', 'turn_end']);
});

test('an empty assistant message emits message_append but adds nothing to the history', async () => {
  const h = harness([{ body: sse({ blocks: [] }) }]);
  assert.deepEqual(await h.agent.runTurn('go'), { stopReason: 'end_turn', ok: true });
  assert.deepEqual(h.of('message_append').map((e) => [e.kind, e.content]), [['prompt', [{ type: 'text', text: 'go' }]], ['assistant', []]]);
  assert.deepEqual(h.agent.messages(), [{ role: 'user', content: [{ type: 'text', text: 'go' }] }]);
});

test('max_tokens with a complete tool_use synthesizes interrupted results, so the next request is valid', async () => {
  const log = [];
  const h = harness([toolReply([{ name: 'A', input: { n: 1 } }], { stopReason: 'max_tokens' }), textReply('ok')], {
    tools: [fakeTool('A', 'read', log)],
  });
  assert.deepEqual(await h.agent.runTurn('go'), { stopReason: 'max_tokens', ok: false });
  assert.deepEqual(log, []);
  assert.deepEqual(h.of('tool_result').map((e) => [e.id, e.content, e.isError]), [['toolu_1', INTERRUPTED_RESULT, true]]);
  assert.deepEqual(await h.agent.runTurn('again'), { stopReason: 'end_turn', ok: true });
  const sent = strip(h.fetch.calls[1].body.messages);
  assertValidHistory(sent);
  assert.deepEqual(sent.at(-1).content, [
    { type: 'tool_result', tool_use_id: 'toolu_1', content: INTERRUPTED_RESULT, is_error: true },
    { type: 'text', text: 'again' },
  ]);
});

test('a call that never ran gets its tool_use event before its interrupted tool_result', async () => {
  const controller = new AbortController();
  const tools = [fakeTool('A', 'read', []), fakeTool('B', 'read', [])];
  const h = harness([toolReply([{ name: 'A', input: { n: 1 } }, { name: 'B', input: { n: 2 } }])], {
    tools,
    onEvent: (e) => e.type === 'tool_result' && e.id === 'toolu_1' && controller.abort(),
  });
  await h.agent.runTurn('go', { signal: controller.signal });
  const calls = h.events.filter((e) => e.type === 'tool_use' || e.type === 'tool_result').map((e) => [e.type, e.id]);
  assert.deepEqual(calls, [['tool_use', 'toolu_1'], ['tool_result', 'toolu_1'], ['tool_use', 'toolu_2'], ['tool_result', 'toolu_2']]);
  assert.deepEqual(h.of('tool_use')[1], { type: 'tool_use', id: 'toolu_2', name: 'B', input: { n: 2 }, summary: 'B:2' });
});

test('createAgent starts from a given history and interrupted flag without mutating them', async () => {
  const history = [
    { role: 'user', content: [{ type: 'text', text: 'first' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'partial' }] },
    { role: 'user', content: [{ type: 'text', text: 'before' }] },
  ];
  const frozen = structuredClone(history);
  const h = harness([textReply('ok')], { history, interrupted: true });
  await h.agent.runTurn('next');
  assert.deepEqual(history, frozen);
  assert.deepEqual(strip(h.fetch.calls[0].body.messages), [
    ...frozen.slice(0, 2),
    { role: 'user', content: [{ type: 'text', text: 'before' }, { type: 'text', text: 'next' }, { type: 'text', text: INTERRUPT_MARKER }] },
  ]);
});

test('a second SessionStart before a prompt replaces the held context instead of adding to it', async () => {
  const contexts = [['first start'], ['second start']];
  const hooks = { fire: async (event) => ({ ...emptyOutcome(), additionalContext: event === 'SessionStart' ? contexts.shift() : [] }) };
  const h = harness([textReply('ok')], { hooks });
  await h.agent.fireSessionStart('startup');
  await h.agent.fireSessionStart('compact');
  await h.agent.runTurn('hi');
  assert.deepEqual(h.fetch.calls[0].body.messages[0].content.map((block) => block.text), [
    'hi',
    '<hook-context event="SessionStart">\nsecond start\n</hook-context>',
  ]);
});

test('a tool\'s structured result rides on the tool_result event and in tool_response; the tool_result block keeps only the text', async () => {
  const fired = [];
  const hooks = { fire: async (event, extra) => (fired.push([event, extra]), emptyOutcome()) };
  const structured = { stdout: 'out', stderr: 'err', interrupted: false };
  const results = { B: { content: 'out\n[exit 2]', isError: true, structured, exitCode: 2 }, C: { content: 'plain failure', isError: true }, D: { content: 'fine', isError: false, structured: { numFiles: 1 } } };
  const tools = Object.entries(results).map(([name, result]) => fakeTool(name, 'read', [], result));
  const h = harness([toolReply(Object.keys(results).map((name) => ({ name, input: {} }))), textReply('ok')], { tools, hooks });
  await h.agent.runTurn('go');
  assert.deepEqual(h.of('tool_result').map((e) => e.structured), [structured, undefined, { numFiles: 1 }]);
  const post = fired.filter(([event]) => event.startsWith('PostToolUse')).map(([event, extra]) => [event, extra.tool_response, extra.error]);
  assert.deepEqual(post, [
    ['PostToolUseFailure', { ...structured, content: 'out\n[exit 2]', isError: true }, 'Exit code 2\nout\n[exit 2]'],
    ['PostToolUseFailure', { content: 'plain failure', isError: true }, 'plain failure'],
    ['PostToolUse', { numFiles: 1, content: 'fine', isError: false }, undefined],
  ]);
  assert.deepEqual(h.fetch.calls[1].body.messages[2].content.map(({ content, is_error }) => [content, is_error]), [['out\n[exit 2]', true], ['plain failure', true], ['fine', false]]);
});

test('PostToolUseFailure carries is_interrupt false and is_timeout, true only for a call that timed out; PostToolUse carries neither', async () => {
  const fired = [];
  const hooks = { fire: async (event, extra) => (fired.push([event, extra]), emptyOutcome()) };
  const results = {
    T: { content: '[timed out after 300 ms]', isError: true, structured: { stdout: '', stderr: '', interrupted: false }, exitCode: null, timedOut: true },
    F: { content: '[exit 1]', isError: true, exitCode: 1 },
    S: { content: 'fine', isError: false },
  };
  const tools = Object.entries(results).map(([name, result]) => fakeTool(name, 'read', [], result));
  const h = harness([toolReply(Object.keys(results).map((name) => ({ name, input: {} }))), textReply('ok')], { tools, hooks });
  await h.agent.runTurn('go');
  const post = fired.filter(([event]) => event.startsWith('PostToolUse')).map(([event, extra]) => [event, extra.tool_name, extra.is_interrupt, extra.is_timeout]);
  assert.deepEqual(post, [
    ['PostToolUseFailure', 'T', false, true],
    ['PostToolUseFailure', 'F', false, false],
    ['PostToolUse', 'S', undefined, undefined],
  ]);
  assert.deepEqual(h.fetch.calls[1].body.messages[2].content.map(({ cache_control, ...block }) => block), [
    { type: 'tool_result', tool_use_id: 'toolu_1', content: '[timed out after 300 ms]', is_error: true },
    { type: 'tool_result', tool_use_id: 'toolu_2', content: '[exit 1]', is_error: true },
    { type: 'tool_result', tool_use_id: 'toolu_3', content: 'fine', is_error: false },
  ]);
});

test('PostToolUse and PostToolUseFailure carry duration_ms, the span of the tool run in whole milliseconds', async () => {
  let clock = 0;
  const fired = [];
  const hooks = { fire: async (event, extra) => (fired.push([event, extra]), emptyOutcome()) };
  const timed = (name, ms, result) => ({ ...fakeTool(name, 'read', [], result), run: async () => ((clock += ms), result) });
  const tools = [timed('S', 1234.4, { content: 'fine', isError: false }), timed('F', 56.6, { content: '[exit 1]', isError: true, exitCode: 1 })];
  const h = harness([toolReply([{ name: 'S', input: {} }, { name: 'F', input: {} }]), textReply('ok')], { tools, hooks, now: () => clock });
  await h.agent.runTurn('go');
  const post = fired.filter(([event]) => event.startsWith('PostToolUse')).map(([event, extra]) => [event, extra.tool_name, extra.duration_ms]);
  assert.deepEqual(post, [
    ['PostToolUse', 'S', 1234],
    ['PostToolUseFailure', 'F', 57],
  ]);
});

function fakeProcesses(onSpawn) {
  const children = [];
  const kills = [];
  const pipe = () => Object.assign(new EventEmitter(), { destroy() {} });
  const spawn = (file, args) => {
    const child = Object.assign(new EventEmitter(), { pid: 4000 + children.length, command: args[1], stdin: new PassThrough(), stdout: pipe(), stderr: pipe() });
    children.push(child);
    queueMicrotask(() => onSpawn(child));
    return child;
  };
  const kill = (pid, signal) => {
    kills.push([pid, signal]);
    const child = children.find((one) => -one.pid === pid);
    if (!child || child.gone) return;
    child.gone = true;
    child.emit('exit', null, signal);
    child.emit('close', null, signal);
  };
  return { spawn, kill, children, kills };
}

const KILLED = 'partial\n[killed by SIGTERM]';

test('a Bash call interrupted while it runs fires PostToolUseFailure once, under the stop signal, with is_interrupt true and its partial output as error', async () => {
  const controller = new AbortController();
  const stop = new AbortController();
  const fired = [];
  const hooks = { fire: async (event, extra, signal) => (fired.push([event, extra, signal]), emptyOutcome()) };
  const procs = fakeProcesses((child) => {
    child.stdout.emit('data', Buffer.from('partial\n'));
    controller.abort();
  });
  const bash = createBash({ spawn: procs.spawn, kill: procs.kill });
  const h = harness([toolReply([{ name: 'Bash', input: { command: 'long-job' } }]), textReply('never')], { tools: [bash], hooks });
  const result = await h.agent.runTurn('go', { signal: controller.signal, stopSignal: stop.signal });
  assert.deepEqual(procs.kills[0], [-4000, 'SIGTERM']);
  const post = fired.filter(([event]) => event.startsWith('PostToolUse'));
  assert.equal(post.length, 1);
  const [[event, extra, signal]] = post;
  assert.equal(event, 'PostToolUseFailure');
  assert.deepEqual([extra.is_interrupt, extra.is_timeout, extra.error], [true, false, KILLED]);
  assert.deepEqual(extra.tool_response, { stdout: 'partial\n', stderr: '', interrupted: true, content: KILLED, isError: true });
  assert.deepEqual(h.of('tool_result').map((e) => [e.content, e.isError]), [[KILLED, true]]);
  assert.equal(result.stopReason, 'interrupted');
  assert.equal(signal.aborted, false);
  stop.abort();
  assert.equal(signal.aborted, true);
});

test('a second abort kills the PostToolUseFailure hook of an interrupted call, and the turn still ends', async () => {
  const controller = new AbortController();
  const stop = new AbortController();
  const procs = fakeProcesses((child) => (child.command === 'long-job' ? controller : stop).abort());
  const settings = { hooks: { PostToolUseFailure: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'post-hook' }] }] } };
  const hooks = createHookFirer({ settings, env: {}, cwd: '/work', sessionId: 's-1', transcriptPath: '/t.jsonl', permission: 'yolo' }, { spawn: procs.spawn, kill: procs.kill });
  const bash = createBash({ spawn: procs.spawn, kill: procs.kill });
  const h = harness([toolReply([{ name: 'Bash', input: { command: 'long-job' } }]), textReply('never')], { tools: [bash], hooks });
  const result = await h.agent.runTurn('go', { signal: controller.signal, stopSignal: stop.signal });
  assert.deepEqual(procs.children.map((child) => child.command), ['long-job', 'post-hook']);
  assert.deepEqual(procs.kills.slice(0, 2), [[-4000, 'SIGTERM'], [-4001, 'SIGTERM']]);
  assert.deepEqual(result, { stopReason: 'interrupted', ok: false });
  assert.deepEqual(h.types().slice(-2), ['interrupted', 'turn_end']);
});

test('a call the interrupt stops in PreToolUse, and the call after it, fire neither PostToolUse nor PostToolUseFailure', async () => {
  const controller = new AbortController();
  const fired = [];
  const hooks = {
    fire: async (event) => {
      fired.push(event);
      if (event === 'PreToolUse') controller.abort();
      return emptyOutcome();
    },
  };
  const log = [];
  const tools = [fakeTool('A', 'read', log), fakeTool('B', 'read', log)];
  const h = harness([toolReply([{ name: 'A', input: {} }, { name: 'B', input: {} }]), textReply('never')], { tools, hooks });
  const result = await h.agent.runTurn('go', { signal: controller.signal, stopSignal: new AbortController().signal });
  assert.deepEqual(fired, ['UserPromptSubmit', 'PreToolUse', 'Stop']);
  assert.deepEqual(log, []);
  assert.deepEqual(h.of('tool_result').map((e) => [e.name, e.content]), [['A', INTERRUPTED_RESULT], ['B', INTERRUPTED_RESULT]]);
  assert.equal(result.stopReason, 'interrupted');
});

test('a call that returns a result that is not an error after the interrupt fires PostToolUse under the stop signal', async () => {
  const controller = new AbortController();
  const stop = new AbortController();
  const fired = [];
  const hooks = { fire: async (event, extra, signal) => (fired.push([event, signal]), emptyOutcome()) };
  const tool = { ...fakeTool('A', 'read', []), run: async () => (controller.abort(), { content: 'done', isError: false }) };
  const h = harness([toolReply([{ name: 'A', input: {} }]), textReply('never')], { tools: [tool], hooks });
  await h.agent.runTurn('go', { signal: controller.signal, stopSignal: stop.signal });
  const post = fired.filter(([event]) => event.startsWith('PostToolUse'));
  assert.deepEqual(post.map(([event, signal]) => [event, signal.aborted]), [['PostToolUse', false]]);
  stop.abort();
  assert.equal(post[0][1].aborted, true);
});

test('an interrupted call\'s PostToolUseFailure context goes after its tool_result in that user message, which the next prompt joins', async () => {
  const controller = new AbortController();
  const hooks = { fire: async (event) => ({ ...emptyOutcome(), additionalContext: event === 'PostToolUseFailure' ? ['console row'] : [] }) };
  const bash = {
    ...fakeTool('B', 'exec', []),
    run: async () => {
      controller.abort();
      return { content: KILLED, isError: true, structured: { stdout: 'partial\n', stderr: '', interrupted: true }, exitCode: null };
    },
  };
  const h = harness([toolReply([{ name: 'B', input: {} }]), textReply('ok')], { tools: [bash], hooks });
  await h.agent.runTurn('go', { signal: controller.signal, stopSignal: new AbortController().signal });
  const result = { type: 'tool_result', tool_use_id: 'toolu_1', content: KILLED, is_error: true };
  const context = { type: 'text', text: '<hook-context event="PostToolUseFailure">\nconsole row\n</hook-context>' };
  assert.deepEqual(h.events.filter((e) => e.type === 'message_append' && e.kind === 'tool_results').map((e) => e.content), [[result, context]]);
  await h.agent.runTurn('next');
  assert.deepEqual(strip(h.fetch.calls[1].body.messages).at(-1), { role: 'user', content: [result, context, { type: 'text', text: 'next' }, { type: 'text', text: INTERRUPT_MARKER }] });
});

test('a Bash call that times out sends is_interrupt false and is_timeout true, with no Exit code line', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fired = [];
  const hooks = { fire: async (event, extra) => (fired.push([event, extra]), emptyOutcome()) };
  const procs = fakeProcesses((child) => {
    child.stdout.emit('data', Buffer.from('started\n'));
    t.mock.timers.tick(300);
  });
  const bash = createBash({ spawn: procs.spawn, kill: procs.kill });
  const h = harness([toolReply([{ name: 'Bash', input: { command: 'long-job', timeout: 300 } }]), textReply('ok')], { tools: [bash], hooks });
  const result = await h.agent.runTurn('go');
  const post = fired.filter(([event]) => event.startsWith('PostToolUse')).map(([event, extra]) => [event, extra.is_interrupt, extra.is_timeout, extra.error]);
  assert.deepEqual(post, [['PostToolUseFailure', false, true, 'started\n[timed out after 300 ms]']]);
  assert.equal(result.stopReason, 'end_turn');
});

test('a prompt record leads with the prompt text, then the interrupt marker, SessionStart and UserPromptSubmit context', async () => {
  const context = { SessionStart: ['held start'], UserPromptSubmit: ['submitted'] };
  const hooks = { fire: async (event) => ({ ...emptyOutcome(), additionalContext: context[event] ?? [] }) };
  const h = harness([textReply('ok')], { hooks, interrupted: true });
  await h.agent.fireSessionStart('resume');
  await h.agent.runTurn('hi');
  const expected = ['hi', INTERRUPT_MARKER, '<hook-context event="SessionStart">\nheld start\n</hook-context>', '<hook-context event="UserPromptSubmit">\nsubmitted\n</hook-context>'];
  assert.deepEqual(h.fetch.calls[0].body.messages[0].content.map((block) => block.text), expected);
  const prompt = h.events.find((e) => e.type === 'message_append' && e.kind === 'prompt');
  assert.deepEqual(prompt.content.map((block) => block.text), expected);
});

test('each hook context cut is a warning event carrying hookContext, after the hook warnings', async () => {
  const cut = { message: 'hook UserPromptSubmit: context of 300000 bytes truncated to 262144', event: 'UserPromptSubmit', scope: 'event', bytes: 300000, limit: 262144 };
  const hooks = { fire: async (event) => ({ ...emptyOutcome(), ...(event === 'UserPromptSubmit' ? { warnings: ['plain'], truncations: [cut] } : {}) }) };
  const h = harness([textReply('ok')], { hooks });
  await h.agent.runTurn('hi');
  const { message, ...hookContext } = cut;
  assert.deepEqual(h.of('warning'), [
    { type: 'warning', message: 'plain' },
    { type: 'warning', message, hookContext },
  ]);
});

test('killRunningHooks is false before an interrupted turn\'s post hook fires, and true while Stop runs, aborting only Stop\'s signal', async () => {
  const controller = new AbortController();
  const stop = new AbortController();
  const kills = [];
  const signals = {};
  const hooks = {
    fire: async (event, extra, signal) => {
      signals[event] = signal;
      if (event === 'Stop') kills.push(['Stop', h.agent.killRunningHooks(), signal.aborted]);
      return emptyOutcome();
    },
  };
  const tool = { ...fakeTool('A', 'read', []), run: async () => (controller.abort(), kills.push(['run', h.agent.killRunningHooks()]), { content: 'done', isError: false }) };
  const h = harness([toolReply([{ name: 'A', input: {} }]), textReply('never')], { tools: [tool], hooks });
  const result = await h.agent.runTurn('go', { signal: controller.signal, stopSignal: stop.signal });
  assert.equal(result.stopReason, 'interrupted');
  assert.deepEqual(kills, [['run', false], ['Stop', true, true]]);
  assert.deepEqual([signals.PostToolUse.aborted, stop.signal.aborted], [false, false]);
  assert.equal(h.agent.killRunningHooks(), false);
});
