import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { THINKING_OMITTED, THINKING_REJECTED } from '../../src/agent/loop.js';
import { prefixSha256 } from '../../src/api/request.js';
import { transcriptPath } from '../../src/session/paths.js';
import { readJsonl, runMain, textReply } from '../helpers/run-main.js';
import { sse } from '../helpers/sse-builder.js';
import { useTempDir } from '../tools/tmp-dir.js';
import { stallingReply, startStream, STREAM_ARGV, userLine, UUID } from './harness.js';

const GUARD = { timeout: 5000 };
const thinking = (n) => ({ type: 'thinking', thinking: `thought ${n}`, signature: `sig-${n}` });
const HIDDEN = { type: 'redacted_thinking', data: 'opaque-82' };
const PLACEHOLDER = { type: 'text', text: THINKING_OMITTED };
const text = (value) => ({ type: 'text', text: value });
const reply = (blocks, stopReason = 'end_turn') => ({ body: sse({ blocks, stopReason }) });
const thoughtful = (n) => reply([thinking(n), text(`answer ${n}`)]);
const REJECTION = "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block.";
const rejected = () => ({ status: 400, body: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: REJECTION } }) });

async function dirs(t) {
  return { home: await useTempDir(t), cwd: await useTempDir(t), dir: await useTempDir(t) };
}

function bare(content) {
  return content.map(({ cache_control: _mark, ...block }) => block);
}

const assistants = (call) => call.body.messages.filter((message) => message.role === 'assistant').map((message) => bare(message.content));
const thoughts = (call) => assistants(call).flat().filter((block) => block.type.endsWith('thinking'));
const records = ({ home, cwd }) => readJsonl(transcriptPath(home, cwd, UUID));
const replies = (where) => records(where).filter((record) => record.type === 'assistant');

async function printed(where, responses, extra = []) {
  const run = await runMain(['-p', 'go', ...extra], { home: where.home, cwd: where.cwd, responses });
  assert.equal(run.code, 0, run.stderr);
  return run;
}

const first = (where, responses, extra = []) => printed(where, responses, ['--session-id', UUID, ...extra]);
const resume = (where, responses, extra = []) => printed(where, responses, ['--resume', UUID, ...extra]);

async function streamed(where, answers, prompts, { argv = ['--session-id', UUID], env, before = {} } = {}) {
  const s = startStream([...STREAM_ARGV, ...argv], { home: where.home, cwd: where.cwd, replies: answers, env });
  for (const [i, prompt] of prompts.entries()) {
    before[i]?.();
    s.send(userLine(prompt));
    await s.until('result', i + 1);
  }
  s.close();
  assert.equal(await s.done, 0, s.err.text);
  return s;
}

test('each assistant entry carries the prefixSha256 of the request it answers', GUARD, async (t) => {
  const where = await dirs(t);
  const s = await streamed(where, [thoughtful(1), thoughtful(2)], ['a', '/model claude-haiku-5-5', 'b']);
  const hashes = replies(where).map((record) => record.prefixSha256);
  assert.deepEqual(hashes, s.fetch.calls.map((call) => prefixSha256(call.body)));
  assert.match(hashes[0], /^[0-9a-f]{64}$/);
  assert.notEqual(hashes[0], hashes[1]);
});

test('an interrupt partial carries prefixSha256', GUARD, async (t) => {
  const where = await dirs(t);
  const stall = stallingReply([text('part')]);
  const s = startStream([...STREAM_ARGV, '--session-id', UUID], { ...where, replies: [stall] });
  s.send(userLine('go'));
  await stall.drained;
  await new Promise((resolve) => setImmediate(resolve));
  s.send({ type: 'control_request', request_id: 'i1', request: { subtype: 'interrupt' } });
  await s.until('result');
  s.close();
  await s.done;
  const [partial] = replies(where);
  assert.equal(partial.message.stop_reason, null);
  assert.equal(partial.prefixSha256, prefixSha256(s.fetch.calls[0].body));
});

test('a resume with the same prefix sends the stored thinking byte for byte', GUARD, async (t) => {
  const where = await dirs(t);
  await first(where, [reply([thinking(1), HIDDEN, text('a')])]);
  const stored = replies(where)[0].message.content;
  const { calls } = await resume(where, [textReply('b')]);
  assert.equal(JSON.stringify(assistants(calls[0])), JSON.stringify([stored]));
  assert.deepEqual(stored, [thinking(1), HIDDEN, text('a')]);
});

test('a resume of a transcript without prefixSha256 sends no thinking, and an all-thinking reply as the placeholder', GUARD, async (t) => {
  const where = await dirs(t);
  await first(where, [reply([thinking(1), HIDDEN], 'pause_turn'), reply([thinking(2), text('a')])]);
  const path = transcriptPath(where.home, where.cwd, UUID);
  const old = records(where).map(({ prefixSha256: _hash, ...record }) => `${JSON.stringify(record)}\n`).join('');
  writeFileSync(path, old);
  const { calls } = await resume(where, [textReply('b')]);
  assert.deepEqual(assistants(calls[0]), [[PLACEHOLDER, text('a')]]);
  assert.ok(readFileSync(path, 'utf8').startsWith(old));
});

test('a resume after the appended prompt file changed strips the earlier thinking and keeps the thinking produced since', GUARD, async (t) => {
  const where = await dirs(t);
  const file = join(where.dir, 'append.md');
  const flag = ['--append-system-prompt-file', file];
  writeFileSync(file, 'one');
  await first(where, [thoughtful(1)], flag);
  writeFileSync(file, 'two');
  const s = await streamed(where, [thoughtful(2), thoughtful(3)], ['b', 'c'], { argv: ['--resume', UUID, ...flag] });
  assert.match(s.fetch.calls[0].body.system[0].text, /two/);
  assert.deepEqual(assistants(s.fetch.calls[0]), [[text('answer 1')]]);
  assert.deepEqual(assistants(s.fetch.calls[1]), [[text('answer 1')], [thinking(2), text('answer 2')]]);
  const { calls } = await resume(where, [textReply('d')], flag);
  assert.deepEqual(thoughts(calls[0]), [thinking(2), thinking(3)]);
});

test('/model strips the earlier thinking from the next request and from the /compact request', GUARD, async (t) => {
  const where = await dirs(t);
  const answers = [thoughtful(1), thoughtful(2), textReply('summary')];
  const s = await streamed(where, answers, ['a', '/model claude-haiku-5-5', 'b', '/compact']);
  const [, second, compact] = s.fetch.calls;
  assert.deepEqual(assistants(second), [[text('answer 1')]]);
  assert.deepEqual(assistants(compact), [[text('answer 1')], [thinking(2), text('answer 2')]]);
});

test('/compact right after /model sends no thinking of the old model', GUARD, async (t) => {
  const s = await streamed(await dirs(t), [thoughtful(1), textReply('summary')], ['a', '/model claude-haiku-5-5', '/compact']);
  assert.deepEqual(assistants(s.fetch.calls[1]), [[text('answer 1')]]);
});

test('a changed Clodex tool description strips the earlier thinking on the very next request', GUARD, async (t) => {
  const where = await dirs(t);
  const env = { CLODEX_INTENT_SOCK: join(where.dir, 'intent.sock'), CLODEX_INTENT_CRED: 'c0ffee' };
  const write = (rev, description) => writeFileSync(join(where.dir, 'mcp-tools.json'), JSON.stringify({ v: 1, rev, tools: [{ name: 'dm', description, inputSchema: { type: 'object' } }] }));
  write('r1', 'Send a dm.');
  const s = await streamed(where, [thoughtful(1), thoughtful(2), thoughtful(3)], ['a', 'b', 'c'], { env, before: { 2: () => write('r2', 'Send one dm.') } });
  assert.deepEqual(s.fetch.calls.map(thoughts), [[], [thinking(1)], []]);
});

test('a signature 400 is retried once without the earlier thinking, warned about and recorded; a resume strips the same blocks', GUARD, async (t) => {
  const where = await dirs(t);
  const s = await streamed(where, [reply([thinking(1)], 'max_tokens'), thoughtful(2), rejected(), thoughtful(3), thoughtful(4)], ['a', 'b', 'c', 'd']);
  const { calls } = s.fetch;
  assert.equal(calls.length, 5);
  assert.deepEqual(thoughts(calls[2]), [thinking(1), thinking(2)]);
  assert.deepEqual(assistants(calls[3]), [[PLACEHOLDER], [text('answer 2')]]);
  assert.deepEqual(thoughts(calls[4]), [thinking(3)]);
  assert.equal(s.err.text.split(`clodent: ${THINKING_REJECTED}\n`).length, 2);
  const kinds = records(where).map((record) => (record.type === 'system' ? record.subtype : record.type));
  assert.equal(kinds.filter((kind) => kind === 'thinking_unbound').length, 1);
  assert.equal(kinds[kinds.indexOf('thinking_unbound') + 1], 'assistant');
  assert.equal(records(where).find((record) => record.subtype === 'thinking_unbound').type, 'system');
  const resumed = await resume(where, [textReply('e')]);
  assert.deepEqual(assistants(resumed.calls[0]), [[PLACEHOLDER], [text('answer 2')], [thinking(3), text('answer 3')], [thinking(4), text('answer 4')]]);
});

test('a second signature 400, on the retry, is the turn error and is not retried again', GUARD, async (t) => {
  const where = await dirs(t);
  await first(where, [thoughtful(1)]);
  const run = await runMain(['-p', 'go', '--resume', UUID], { ...where, responses: [rejected(), rejected(), textReply('never')] });
  assert.equal(run.code, 1);
  assert.equal(run.calls.length, 2);
  assert.ok(run.stderr.includes(REJECTION) || run.stdout.includes(REJECTION));
  assert.equal(records(where).filter((record) => record.subtype === 'thinking_unbound').length, 1);
});

test('/compact retries a signature 400 once too', GUARD, async (t) => {
  const where = await dirs(t);
  const s = await streamed(where, [thoughtful(1), rejected(), textReply('summary')], ['a', '/compact']);
  assert.deepEqual(s.fetch.calls.map(thoughts), [[], [thinking(1)], []]);
  assert.ok(records(where).some((record) => record.subtype === 'compact_boundary'));
});
