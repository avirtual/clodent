import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { THINKING_OMITTED } from '../../src/agent/loop.js';
import { transcriptPath } from '../../src/session/paths.js';
import { readJsonl, runMain, strip, textReply } from '../helpers/run-main.js';
import { sse } from '../helpers/sse-builder.js';
import { useTempDir } from '../tools/tmp-dir.js';
import { parseRecords, startStream, STREAM_ARGV, userLine, UUID } from './harness.js';

const GUARD = { timeout: 5000 };
const CTX = 'ctx-78';
const PLAN = { type: 'thinking', thinking: 'plan the read', signature: 'sig-plan' };
const HIDDEN = { type: 'redacted_thinking', data: 'opaque-78' };
const WRAP = { type: 'thinking', thinking: 'wrap it up', signature: 'sig-wrap' };
const NEXT = { type: 'thinking', thinking: 'second turn', signature: 'sig-next' };

const reply = (blocks, stopReason = 'end_turn') => ({ body: sse({ blocks, stopReason }) });

function line(text, turnContext) {
  return turnContext === undefined ? userLine(text) : { ...userLine(text), turn_context: turnContext };
}

async function dirs(t) {
  return { home: await useTempDir(t), cwd: await useTempDir(t) };
}

async function session(t, replies, prompts, { home, cwd } = {}) {
  const where = home ? { home, cwd } : await dirs(t);
  const s = startStream([...STREAM_ARGV, '--session-id', UUID], { ...where, replies });
  for (const [i, prompt] of prompts.entries()) {
    s.send(prompt);
    await s.until('result', i + 1);
  }
  s.close();
  assert.equal(await s.done, 0, s.err.text);
  return { s, ...where, calls: s.fetch.calls.map((call) => strip(call.body.messages)) };
}

async function toolTurns(t, turnContext) {
  const where = await dirs(t);
  const file = join(where.cwd, 'a.txt');
  writeFileSync(file, 'alpha\n');
  const use = { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: file } };
  const replies = [reply([PLAN, HIDDEN, use], 'tool_use'), reply([WRAP, { type: 'text', text: 'A done' }]), reply([NEXT, { type: 'text', text: 'B' }])];
  const run = await session(t, replies, [line('topic A', turnContext), line('topic B', turnContext)], where);
  return { ...run, use };
}

const assistants = (messages) => messages.filter((message) => message.role === 'assistant').map((message) => message.content);
const thinkingOf = (messages) => assistants(messages).flat().filter((block) => block.type === 'thinking' || block.type === 'redacted_thinking');

test('a turn that sent turn_context sends its reply without the thinking blocks on the next request; the stream line keeps them', GUARD, async (t) => {
  const { s, calls, use } = await toolTurns(t, CTX);
  assert.equal(calls.length, 3);
  assert.deepEqual(assistants(calls[1]), [[use]]);
  const streamed = parseRecords(s.out.text).filter((record) => record.type === 'assistant');
  assert.deepEqual(streamed[0].message.content.slice(0, 2), [PLAN, HIDDEN]);
});

test('the next turn still omits that thinking and the thinking of the previous final reply', GUARD, async (t) => {
  const { calls, use } = await toolTurns(t, CTX);
  assert.deepEqual(assistants(calls[2]), [[use], [{ type: 'text', text: 'A done' }]]);
  assert.deepEqual(thinkingOf(calls[2]), []);
});

test('without turn_context every thinking block is replayed byte for byte and no transcript entry is flagged', GUARD, async (t) => {
  const { calls, use, home, cwd } = await toolTurns(t, undefined);
  assert.deepEqual(assistants(calls[1]), [[PLAN, HIDDEN, use]]);
  assert.equal(JSON.stringify(thinkingOf(calls[2])), JSON.stringify([PLAN, HIDDEN, WRAP]));
  const records = readJsonl(transcriptPath(home, cwd, UUID));
  assert.ok(records.every((record) => !('sentTurnContext' in record)));
});

test('a resumed session strips the same blocks: each flagged assistant entry carries sentTurnContext', GUARD, async (t) => {
  const { calls, use, home, cwd } = await toolTurns(t, CTX);
  const records = readJsonl(transcriptPath(home, cwd, UUID)).filter((record) => record.type === 'assistant' || record.type === 'user');
  assert.deepEqual(records.filter((record) => record.type === 'assistant').map((record) => record.sentTurnContext), [true, true, true]);
  assert.ok(records.filter((record) => record.type === 'user').every((record) => !('sentTurnContext' in record)));
  assert.deepEqual(records[1].message.content.slice(0, 2), [PLAN, HIDDEN]);
  const resumed = await runMain(['-p', 'again', '--resume', UUID], { home, cwd, responses: [textReply('C')] });
  assert.equal(resumed.code, 0, resumed.stderr);
  const sent = strip(resumed.calls[0].body.messages);
  assert.deepEqual(assistants(sent), [[use], [{ type: 'text', text: 'A done' }], [{ type: 'text', text: 'B' }]]);
  assert.deepEqual(sent.slice(0, 4), calls[2].slice(0, 4));
});

test('a flagged reply that was thinking only is sent as the one omitted-thinking text block', GUARD, async (t) => {
  const { calls, home, cwd } = await session(t, [reply([PLAN], 'max_tokens'), textReply('ok')], [line('go', CTX), line('again')]);
  assert.deepEqual(assistants(calls[1]), [[{ type: 'text', text: THINKING_OMITTED }]]);
  const entry = readJsonl(transcriptPath(home, cwd, UUID)).find((record) => record.type === 'assistant');
  assert.deepEqual(entry.message.content, [PLAN]);
  assert.equal(entry.sentTurnContext, true);
});

test('a pause_turn continuation that omitted turn_context does not flag its own reply', GUARD, async (t) => {
  const part = (text) => ({ type: 'text', text });
  const replies = [reply([PLAN, part('part 1')], 'pause_turn'), reply([WRAP, part('part 2')]), textReply('ok')];
  const { calls, home, cwd } = await session(t, replies, [line('go', CTX), line('again')]);
  assert.deepEqual(assistants(calls[1]), [[part('part 1')]]);
  assert.deepEqual(assistants(calls[2]), [[part('part 1'), WRAP, part('part 2')]]);
  const flags = readJsonl(transcriptPath(home, cwd, UUID)).filter((record) => record.type === 'assistant').map((record) => record.sentTurnContext);
  assert.deepEqual(flags, [true, undefined, undefined]);
});

async function pausedThinking(t) {
  const part = { type: 'text', text: 'part 2' };
  const replies = [reply([PLAN], 'pause_turn'), reply([WRAP, part]), textReply('ok')];
  return { ...(await session(t, replies, [line('go', CTX), line('again')])), part };
}

test('a flagged all-thinking pause_turn reply keeps its placeholder after the continuation merges into its message', GUARD, async (t) => {
  const { calls, part } = await pausedThinking(t);
  assert.equal(calls.length, 3);
  const placeholder = { type: 'text', text: THINKING_OMITTED };
  assert.deepEqual(assistants(calls[1]), [[placeholder]]);
  assert.deepEqual(assistants(calls[2])[0], [placeholder, WRAP, part]);
  assert.ok(JSON.stringify(assistants(calls[2])[0]).startsWith(JSON.stringify(assistants(calls[1])[0]).slice(0, -1)));
});

test('a resumed session sends the paused all-thinking reply with the same placeholder', GUARD, async (t) => {
  const { calls, home, cwd } = await pausedThinking(t);
  const resumed = await runMain(['-p', 'more', '--resume', UUID], { home, cwd, responses: [textReply('C')] });
  assert.equal(resumed.code, 0, resumed.stderr);
  const sent = strip(resumed.calls[0].body.messages);
  assert.deepEqual(sent.slice(0, calls[2].length), calls[2]);
});
