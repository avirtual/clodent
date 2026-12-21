import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TURN_CONTEXT_OMITTED } from '../../src/agent/loop.js';
import { transcriptPath } from '../../src/session/paths.js';
import { TURN_CONTEXT_ON_COMMAND, TURN_CONTEXT_SHAPE } from '../../src/stream/input.js';
import { EMPTY_PROMPT } from '../../src/stream/output.js';
import { hookGroup, readJsonl, runMain, textReply, toolsReply, writeSettings } from '../helpers/run-main.js';
import { sse } from '../helpers/sse-builder.js';
import { script } from '../hooks/scripts.js';
import { useTempDir } from '../tools/tmp-dir.js';
import { parseRecords, startStream, STREAM_ARGV, userLine, UUID } from './harness.js';

const GUARD = { timeout: 5000 };
const CTX = 'ctx é ✓ secret-77';

async function dirs(t) {
  return { home: await useTempDir(t), cwd: await useTempDir(t), dir: await useTempDir(t) };
}

function withContext(content, turnContext) {
  return { ...userLine(content), turn_context: turnContext };
}

function digest(text) {
  return { bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') };
}

function results(s) {
  return parseRecords(s.out.text).filter((record) => record.type === 'result');
}

function normalised(messages, cwd) {
  return JSON.parse(JSON.stringify(messages).replaceAll(cwd, '<cwd>'));
}

function dropLastBlock(messages) {
  const copy = structuredClone(messages);
  copy.at(-1).content.pop();
  return copy;
}

async function twoTurns(t, turnContext) {
  const { home, cwd } = await dirs(t);
  writeFileSync(join(cwd, 'a.txt'), 'alpha\n');
  const replies = [textReply('A1'), toolsReply([['Read', { file_path: join(cwd, 'a.txt') }]]), textReply('done')];
  const s = startStream([...STREAM_ARGV, '--session-id', UUID], { home, cwd, replies });
  s.send(userLine('topic A'));
  await s.until('result');
  s.send(turnContext === undefined ? userLine('question 2') : withContext('question 2', turnContext));
  await s.until('result', 2);
  s.close();
  assert.equal(await s.done, 0);
  return { s, cwd };
}

test('a turn with a tool round sends the context as the last block of both requests, after the tail breakpoint, with no cache_control and the same pin', GUARD, async (t) => {
  const { s, cwd } = await twoTurns(t, CTX);
  const { s: plain, cwd: plainCwd } = await twoTurns(t, undefined);
  assert.equal(s.fetch.calls.length, 3);
  assert.deepEqual(s.fetch.calls[0].body.messages, plain.fetch.calls[0].body.messages);
  for (const i of [1, 2]) {
    const { messages } = s.fetch.calls[i].body;
    const last = messages.at(-1);
    assert.equal(last.role, 'user');
    assert.deepEqual(last.content.at(-1), { type: 'text', text: CTX });
    assert.ok(last.content.at(-2).cache_control, `request ${i}: the tail breakpoint sits before the context`);
    assert.deepEqual(normalised(dropLastBlock(messages), cwd), normalised(plain.fetch.calls[i].body.messages, plainCwd), `request ${i}`);
  }
  assert.equal(s.fetch.calls[2].body.messages.at(-1).content[0].type, 'tool_result');
  assert.ok(s.fetch.calls[2].body.messages.at(-3).content.at(-1).cache_control, 'the settled pin is on the prompt, not moved by the context');
});

test('the context is never stored: not in the history, the transcript, stdout or hook payloads; the prompt record carries its bytes and sha256; resume ignores it', GUARD, async (t) => {
  const { home, cwd, dir } = await dirs(t);
  writeFileSync(join(cwd, 'a.txt'), 'alpha\n');
  const log = join(dir, 'hooks.log');
  const dump = await script(dir, 'dump.sh', `cat >> ${JSON.stringify(log)}\necho >> ${JSON.stringify(log)}`);
  const hooks = Object.fromEntries(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'].map((event) => [event, [hookGroup('', dump)]]));
  const settings = writeSettings(dir, { hooks });
  const replies = [toolsReply([['Read', { file_path: join(cwd, 'a.txt') }]]), textReply('done'), textReply('B')];
  const s = startStream([...STREAM_ARGV, '--session-id', UUID, '--settings', settings], { home, cwd, replies });
  const blocks = [{ type: 'text', text: 'ctx é ✓' }, { type: 'text', text: 'secret-77' }];
  const joined = 'ctx é ✓\n\nsecret-77';
  s.send(withContext('question', blocks));
  await s.until('result');
  s.send(userLine('next'));
  await s.until('result', 2);
  s.close();
  assert.equal(await s.done, 0);
  assert.deepEqual(s.fetch.calls[1].body.messages.at(-1).content.at(-1), { type: 'text', text: joined });
  assert.ok(!JSON.stringify(s.fetch.calls[2].body).includes('secret-77'), 'the next turn sends no context');
  assert.ok(!s.out.text.includes('secret-77'));
  const hookLog = readFileSync(log, 'utf8');
  assert.match(hookLog, /"prompt":"question"/);
  assert.match(hookLog, /"hook_event_name":"Stop"/);
  assert.ok(!hookLog.includes('secret-77'));
  const path = transcriptPath(home, cwd, UUID);
  assert.ok(!readFileSync(path, 'utf8').includes('secret-77'));
  const users = readJsonl(path).filter((record) => record.type === 'user');
  assert.deepEqual(users.map((record) => record.turnContext ?? null), [digest(joined), null, null]);
  assert.equal(users[0].message.content[0].text, 'question');
  const resumed = await runMain(['-p', 'again', '--resume', UUID], { home, cwd, responses: [textReply('C')] });
  assert.equal(resumed.code, 0);
  assert.ok(!JSON.stringify(resumed.calls[0].body).includes('secret-77'));
  assert.equal(resumed.calls[0].body.messages.length, 7);
});

test('a prompt folded into a turn joins its context after the first one; the record that carries it has the joined digest', GUARD, async (t) => {
  const { home, cwd } = await dirs(t);
  writeFileSync(join(cwd, 'a.txt'), 'alpha\n');
  const s = startStream([...STREAM_ARGV, '--session-id', UUID], { home, cwd });
  s.send(withContext('start', 'C1'));
  await s.fetch.called(1);
  s.send(withContext('also B', [{ type: 'text', text: 'C2' }]));
  s.fetch.push(toolsReply([['Read', { file_path: join(cwd, 'a.txt') }]]));
  await s.fetch.called(2);
  s.fetch.push(textReply('done'));
  await s.until('result');
  s.close();
  assert.equal(await s.done, 0);
  assert.equal(results(s).length, 1);
  assert.deepEqual(s.fetch.calls[0].body.messages.at(-1).content.at(-1), { type: 'text', text: 'C1' });
  const last = s.fetch.calls[1].body.messages.at(-1).content;
  assert.deepEqual(last.slice(-2).map(({ type, text }) => ({ type, text })), [{ type: 'text', text: 'also B' }, { type: 'text', text: 'C1\n\nC2' }]);
  const users = readJsonl(transcriptPath(home, cwd, UUID)).filter((record) => record.type === 'user');
  assert.deepEqual(users.map((record) => record.turnContext ?? null), [digest('C1'), digest('C1\n\nC2')]);
});

test('a malformed turn_context, or one on a command, gets an is_error result and sends nothing; an empty prompt keeps its result', GUARD, async (t) => {
  const { home, cwd } = await dirs(t);
  const s = startStream([...STREAM_ARGV, '--session-id', UUID], { home, cwd, replies: [textReply('ok')] });
  const shapes = [null, '', ' \n', 42, {}, [], ['x'], [{ type: 'text' }], [{ type: 'text', text: 7 }], [{ type: 'image', source: {} }], [{ type: 'text', text: ' ' }]];
  for (const shape of shapes) s.send(withContext('hi', shape));
  s.send(withContext('/cost', 'x'));
  s.send(withContext('/quit', 'x'));
  s.send(withContext('   ', 42));
  s.send(userLine('real'));
  const expected = shapes.length + 4;
  await s.until('result', expected);
  s.close();
  assert.equal(await s.done, 0);
  const all = results(s);
  assert.deepEqual(
    all.map((record) => [record.is_error, record.result, record.num_turns, record.stop_reason, record.subtype]),
    [
      ...shapes.map(() => [true, TURN_CONTEXT_SHAPE, 0, null, 'error_during_execution']),
      [true, TURN_CONTEXT_ON_COMMAND, 0, null, 'error_during_execution'],
      [true, TURN_CONTEXT_ON_COMMAND, 0, null, 'error_during_execution'],
      [true, EMPTY_PROMPT, 0, null, 'error_during_execution'],
      [false, 'ok', 1, 'end_turn', 'success'],
    ],
  );
  assert.equal(s.fetch.calls.length, 1);
});

test('a refused line sent during a turn never joins it: it gets its result after the turn', GUARD, async (t) => {
  const { home, cwd } = await dirs(t);
  writeFileSync(join(cwd, 'a.txt'), 'alpha\n');
  const s = startStream([...STREAM_ARGV, '--session-id', UUID], { home, cwd });
  s.send(userLine('start'));
  await s.fetch.called(1);
  s.send(withContext('sneaky', 42));
  s.fetch.push(toolsReply([['Read', { file_path: join(cwd, 'a.txt') }]]));
  await s.fetch.called(2);
  s.fetch.push(textReply('done'));
  await s.until('result', 2);
  s.close();
  assert.equal(await s.done, 0);
  assert.ok(!JSON.stringify(s.fetch.calls[1].body).includes('sneaky'));
  assert.deepEqual(results(s).map((record) => record.result), ['done', TURN_CONTEXT_SHAPE]);
});

test('an idle interrupt in the same chunk as a refused line is not held for a later prompt', GUARD, async (t) => {
  const { home, cwd } = await dirs(t);
  const s = startStream([...STREAM_ARGV, '--session-id', UUID], { home, cwd, replies: [textReply('ok')] });
  const interrupt = { type: 'control_request', request_id: 'clodex-interrupt-1', request: { subtype: 'interrupt' } };
  s.stdin.type(`${JSON.stringify(withContext('hi', 42))}\n${JSON.stringify(interrupt)}\n`);
  await s.until('result');
  s.send(userLine('next'));
  await s.until('result', 2);
  s.close();
  assert.equal(await s.done, 0);
  assert.deepEqual(results(s).map((record) => [record.result, record.stop_reason]), [[TURN_CONTEXT_SHAPE, null], ['ok', 'end_turn']]);
  assert.equal(s.fetch.calls.length, 1);
});

test('a web sub-request and the /compact summary request carry no context', GUARD, async (t) => {
  const { home, cwd } = await dirs(t);
  const use = { body: sse({ blocks: [{ type: 'tool_use', id: 'toolu_1', name: 'WebSearch', input: { query: 'node 22' } }], stopReason: 'tool_use' }) };
  const replies = [use, { body: 'web-search.sse', headers: { 'request-id': 'req_web' } }, textReply('done'), textReply('summary')];
  const s = startStream([...STREAM_ARGV, '--session-id', UUID, '--yolo'], { home, cwd, replies });
  s.send(withContext('look it up', CTX));
  await s.until('result');
  s.send(userLine('/compact'));
  await s.until('result', 2);
  s.close();
  assert.equal(await s.done, 0);
  assert.equal(s.fetch.calls.length, 4);
  assert.equal(s.fetch.calls[1].body.model, 'claude-sonnet-5-5');
  for (const i of [0, 2]) assert.deepEqual(s.fetch.calls[i].body.messages.at(-1).content.at(-1), { type: 'text', text: CTX });
  for (const i of [1, 3]) assert.ok(!JSON.stringify(s.fetch.calls[i].body).includes('secret-77'), `request ${i}`);
  assert.deepEqual(results(s).map((record) => record.is_error), [false, false]);
});

test('a pause_turn continuation omits the context and the turn warns once', GUARD, async (t) => {
  const { home, cwd } = await dirs(t);
  const pause = (text) => ({ body: sse({ blocks: [{ type: 'text', text }], stopReason: 'pause_turn' }) });
  const s = startStream([...STREAM_ARGV, '--session-id', UUID], { home, cwd, replies: [pause('part 1'), pause('part 2'), textReply('end')] });
  s.send(withContext('go', CTX));
  await s.until('result');
  s.close();
  assert.equal(await s.done, 0);
  assert.equal(s.fetch.calls.length, 3);
  assert.deepEqual(s.fetch.calls[0].body.messages.at(-1).content.at(-1), { type: 'text', text: CTX });
  for (const i of [1, 2]) {
    assert.equal(s.fetch.calls[i].body.messages.at(-1).role, 'assistant');
    assert.ok(!JSON.stringify(s.fetch.calls[i].body).includes('secret-77'), `request ${i}`);
  }
  assert.equal(s.err.text.split('\n').filter((line) => line === `clodent: ${TURN_CONTEXT_OMITTED}`).length, 1);
  assert.equal(results(s)[0].num_turns, 3);
});
