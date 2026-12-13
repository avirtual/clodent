import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, constants, openSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { INTERRUPT_MARKER } from '../../src/agent/loop.js';
import { messagesSha256 } from '../../src/agent/messages.js';
import { transcriptPath } from '../../src/session/paths.js';
import { hookGroup, readJsonl, runMain, strip, textReply, writeSettings } from '../helpers/run-main.js';
import { hookOutput, script } from '../hooks/scripts.js';
import { useTempDir } from '../tools/tmp-dir.js';
import { parseRecords, startStream, STREAM_ARGV, userLine, UUID } from './harness.js';

const GUARD = { timeout: 5000 };
const OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SET = [
  { role: 'user', content: 'topic B, question 1' },
  { role: 'assistant', content: [{ type: 'text', text: 'answer B1' }] },
];
const TOO_LONG = { status: 400, body: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 300000 tokens > 200000 maximum' } }) };
const text = (value) => [{ type: 'text', text: value }];
const prompt = (value) => ({ role: 'user', content: text(value) });
const reply = (value) => ({ role: 'assistant', content: text(value) });
const SENT = [prompt('topic B, question 1'), reply('answer B1')];

async function dirs(t) {
  return { home: await useTempDir(t), cwd: await useTempDir(t), dir: await useTempDir(t) };
}

function setMessages(id, messages, extra = {}) {
  return { type: 'control_request', request_id: id, request: { subtype: 'set_messages', messages, ...extra } };
}

function responseTo(s, id) {
  return s.out.wait((records) => records.some((record) => record.response?.request_id === id), id).then((records) => records.find((record) => record.response?.request_id === id).response);
}

function historySets(home, cwd, id = UUID) {
  return readJsonl(transcriptPath(home, cwd, id)).filter((record) => record.subtype === 'history_set');
}

test('an idle set_messages replies with the count, the next request sends it, and held SessionStart context stays held', GUARD, async (t) => {
  const { home, cwd, dir } = await dirs(t);
  const start = await script(dir, 'start.sh', `cat > /dev/null\n${hookOutput({ hookEventName: 'SessionStart', additionalContext: 'held' })}`);
  const settings = writeSettings(dir, { hooks: { SessionStart: [hookGroup('', start)] } });
  const s = startStream([...STREAM_ARGV, '--session-id', UUID, '--settings', settings], { home, cwd, replies: [textReply('B2')] });
  await s.until('system/init');
  s.send(setMessages('sm-1', SET));
  assert.deepEqual(await responseTo(s, 'sm-1'), { subtype: 'success', request_id: 'sm-1', response: { message_count: 2 } });
  s.send(userLine('question 2'));
  await s.until('result');
  s.close();
  assert.equal(await s.done, 0);
  const messages = strip(s.fetch.calls[0].body.messages);
  assert.deepEqual(messages.slice(0, 2), SENT);
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[2].content[0], { type: 'text', text: 'question 2' });
  assert.match(JSON.stringify(messages[2].content.slice(1)), /held/);
  const [record] = historySets(home, cwd);
  assert.deepEqual([record.type, record.trigger, record.message_count, record.messages, record.sha256], ['system', 'set_messages', 2, SET, messagesSha256(SET)]);
});

test('set_messages after a turn replaces the history; --resume and --fork-session start from it', GUARD, async (t) => {
  const { home, cwd } = await dirs(t);
  const s = startStream([...STREAM_ARGV, '--session-id', UUID], { home, cwd, replies: [textReply('A1'), textReply('B2')] });
  s.send(userLine('topic A'));
  await s.until('result');
  s.send(setMessages('sm-1', SET));
  assert.equal((await responseTo(s, 'sm-1')).subtype, 'success');
  s.send(userLine('question 2'));
  await s.until('result', 2);
  s.close();
  assert.equal(await s.done, 0);
  assert.deepEqual(strip(s.fetch.calls[1].body.messages), [...SENT, prompt('question 2')]);
  const expected = [...SENT, prompt('question 2'), reply('B2'), prompt('question 3')];
  const forked = await runMain(['-p', 'question 3', '--resume', UUID, '--fork-session', '--session-id', OTHER], { home, cwd, responses: [textReply('B3')] });
  assert.equal(forked.code, 0, forked.stderr);
  assert.deepEqual(strip(forked.calls[0].body.messages), expected);
  const resumed = await runMain(['-p', 'question 3', '--resume', UUID], { home, cwd, responses: [textReply('B3')] });
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.deepEqual(strip(resumed.calls[0].body.messages), expected);
  assert.deepEqual(historySets(home, cwd, OTHER).map((record) => record.messages), [SET]);
});

test('set_messages after an interrupted turn drops the interrupt marker, live and on --resume', GUARD, async (t) => {
  const { home, cwd } = await dirs(t);
  const s = startStream([...STREAM_ARGV, '--session-id', UUID], { home, cwd });
  s.send(userLine('topic A'));
  await s.fetch.called(1);
  s.send({ type: 'control_request', request_id: 'i-1', request: { subtype: 'interrupt' } });
  await s.until('result');
  s.send(setMessages('sm-1', SET));
  assert.equal((await responseTo(s, 'sm-1')).subtype, 'success');
  s.send(userLine('question 2'));
  await s.fetch.called(2);
  s.fetch.push(textReply('B2'));
  await s.until('result', 2);
  s.send(userLine('question 3'));
  await s.fetch.called(3);
  s.send({ type: 'control_request', request_id: 'i-2', request: { subtype: 'interrupt' } });
  await s.until('result', 3);
  s.send(setMessages('sm-2', SET));
  assert.equal((await responseTo(s, 'sm-2')).subtype, 'success');
  s.close();
  assert.equal(await s.done, 0);
  assert.deepEqual(strip(s.fetch.calls[1].body.messages), [...SENT, prompt('question 2')]);
  const resumed = await runMain(['-p', 'question 4', '--resume', UUID], { home, cwd, responses: [textReply('B4')] });
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.deepEqual(strip(resumed.calls[0].body.messages), [...SENT, prompt('question 4')]);
  assert.doesNotMatch(JSON.stringify(resumed.calls[0].body.messages), new RegExp(INTERRUPT_MARKER.replace(/[[\]]/g, '\\$&')));
});

test('set_messages after a prompt-too-long 400 lets the next /compact summarise the new history', GUARD, async (t) => {
  const { home, cwd } = await dirs(t);
  const s = startStream([...STREAM_ARGV, '--session-id', UUID], { home, cwd, replies: [TOO_LONG, textReply('summary of B')] });
  s.send(userLine('huge'));
  await s.until('result');
  s.send(setMessages('sm-1', SET));
  assert.equal((await responseTo(s, 'sm-1')).subtype, 'success');
  s.send(userLine('/compact'));
  await s.until('result', 2);
  s.close();
  assert.equal(await s.done, 0);
  const [, compact] = parseRecords(s.out.text).filter((record) => record.type === 'result');
  assert.equal(compact.is_error, false, compact.result);
  assert.deepEqual(strip(s.fetch.calls[1].body.messages).slice(0, 2), SENT);
});

test('set_messages while a turn runs is refused and the history is unchanged', GUARD, async (t) => {
  const { home, cwd } = await dirs(t);
  const s = startStream([...STREAM_ARGV, '--session-id', UUID], { home, cwd });
  s.send(userLine('topic A'));
  await s.fetch.called(1);
  s.send(setMessages('sm-1', SET));
  assert.deepEqual(await responseTo(s, 'sm-1'), { subtype: 'error', request_id: 'sm-1', error: 'set_messages: a turn or command is running' });
  s.fetch.push(textReply('A1'));
  await s.until('result');
  s.send(userLine('more A'));
  s.send(setMessages('sm-2', SET));
  assert.equal((await responseTo(s, 'sm-2')).error, 'set_messages: a turn or command is running');
  await s.fetch.called(2);
  s.fetch.push(textReply('A2'));
  await s.until('result', 2);
  s.close();
  assert.equal(await s.done, 0);
  assert.deepEqual(strip(s.fetch.calls[1].body.messages), [prompt('topic A'), reply('A1'), prompt('more A')]);
  assert.deepEqual(historySets(home, cwd), []);
});

test('set_messages during the Stop hooks after a result is accepted', GUARD, async (t) => {
  const { home, cwd, dir } = await dirs(t);
  const gate = join(dir, 'gate.fifo');
  execFileSync('mkfifo', [gate]);
  t.after(() => {
    try {
      closeSync(openSync(gate, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {}
  });
  const stop = await script(dir, 'stop.sh', `cat > /dev/null\nread -r _ < ${JSON.stringify(gate)}`);
  const settings = writeSettings(dir, { hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: stop, timeout: 4 }] }] } });
  const s = startStream([...STREAM_ARGV, '--session-id', UUID, '--settings', settings], { home, cwd, replies: [textReply('A1'), textReply('B2')] });
  s.send(userLine('topic A'));
  await s.until('result');
  s.send(setMessages('sm-1', SET));
  assert.equal((await responseTo(s, 'sm-1')).subtype, 'success');
  await writeFile(gate, 'go\n');
  s.send(userLine('question 2'));
  await s.until('result', 2);
  await writeFile(gate, 'go\n');
  s.close();
  assert.equal(await s.done, 0);
  assert.deepEqual(strip(s.fetch.calls[1].body.messages), [...SENT, prompt('question 2')]);
});

test('set_messages during the Stop hooks after a result is refused while a prompt waits, and the history is unchanged', GUARD, async (t) => {
  const { home, cwd, dir } = await dirs(t);
  const gate = join(dir, 'gate.fifo');
  execFileSync('mkfifo', [gate]);
  t.after(() => {
    try {
      closeSync(openSync(gate, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {}
  });
  const stop = await script(dir, 'stop.sh', `cat > /dev/null\nread -r _ < ${JSON.stringify(gate)}`);
  const settings = writeSettings(dir, { hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: stop, timeout: 4 }] }] } });
  const s = startStream([...STREAM_ARGV, '--session-id', UUID, '--settings', settings], { home, cwd, replies: [textReply('A1'), textReply('A2')] });
  s.send(userLine('topic A'));
  await s.until('result');
  s.send(userLine('more A'));
  s.send(setMessages('sm-1', SET));
  assert.deepEqual(await responseTo(s, 'sm-1'), { subtype: 'error', request_id: 'sm-1', error: 'set_messages: a turn or command is running' });
  await writeFile(gate, 'go\n');
  await s.until('result', 2);
  await writeFile(gate, 'go\n');
  s.close();
  assert.equal(await s.done, 0);
  assert.deepEqual(strip(s.fetch.calls[1].body.messages), [prompt('topic A'), reply('A1'), prompt('more A')]);
  assert.deepEqual(historySets(home, cwd), []);
});

test('a set_messages without an array, with a bad message or with another key is refused and the history is unchanged', GUARD, async (t) => {
  const { home, cwd } = await dirs(t);
  const s = startStream([...STREAM_ARGV, '--session-id', UUID], { home, cwd, replies: [textReply('ok')] });
  await s.until('system/init');
  const cases = [
    [setMessages('b-1', { role: 'user' }), 'set_messages: messages must be an array'],
    [{ type: 'control_request', request_id: 'b-2', request: { subtype: 'set_messages' } }, 'set_messages: messages must be an array'],
    [setMessages('b-3', [SET[0], { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }] }]), 'set_messages: message 1: content block 0: only text blocks are accepted, got "tool_use"'],
    [setMessages('b-4', [SET[0]]), 'set_messages: message 0: the last message must be assistant'],
    [setMessages('b-5', SET, { system: 'other prompt' }), 'set_messages: unknown key "system"'],
  ];
  for (const [line, error] of cases) {
    s.send(line);
    assert.deepEqual(await responseTo(s, line.request_id), { subtype: 'error', request_id: line.request_id, error });
  }
  s.send(userLine('go'));
  await s.until('result');
  s.close();
  assert.equal(await s.done, 0);
  assert.deepEqual(strip(s.fetch.calls[0].body.messages), [prompt('go')]);
  assert.deepEqual(historySets(home, cwd), []);
});

test('a resume reads a history_set record whose messages are invalid as a corrupt transcript', async (t) => {
  const { home, cwd } = await dirs(t);
  const first = await runMain(['-p', 'go', '--session-id', UUID], { home, cwd, responses: [textReply('ok')] });
  assert.equal(first.code, 0, first.stderr);
  const path = transcriptPath(home, cwd, UUID);
  const records = readJsonl(path);
  writeFileSync(path, [...records, { type: 'system', subtype: 'history_set', messages: [SET[0]] }].map((record) => `${JSON.stringify(record)}\n`).join(''));
  const res = await runMain(['-p', 'next', '--resume', UUID], { home, cwd });
  assert.equal(res.code, 2);
  assert.equal(res.stderr, `clodent: ${path}: line ${records.length + 1} has invalid history_set messages: message 0: the last message must be assistant\n`);
  assert.equal(res.calls.length, 0);
});
