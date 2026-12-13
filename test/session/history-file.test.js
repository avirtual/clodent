import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { messagesSha256 } from '../../src/agent/messages.js';
import { HISTORY_FILE_CAP } from '../../src/session/history-file.js';
import { transcriptPath } from '../../src/session/paths.js';
import { hookGroup, readJsonl, runMain, strip, textReply, writeSettings } from '../helpers/run-main.js';
import { script } from '../hooks/scripts.js';
import { startStream, STREAM_ARGV, userLine } from '../stream/harness.js';
import { useTempDir } from '../tools/tmp-dir.js';

const ID = '123e4567-e89b-42d3-a456-426614174000';
const GUARD = { timeout: 5000 };
const SEED = [
  { role: 'user', content: [{ type: 'text', text: 'What is 2+2?' }] },
  { role: 'assistant', content: [{ type: 'text', text: '4' }] },
];
const prompt = (text) => ({ role: 'user', content: [{ type: 'text', text }] });

async function setup(t, messages = SEED) {
  const [home, cwd, dir] = [await useTempDir(t), await useTempDir(t), await useTempDir(t)];
  const file = join(dir, 'history.json');
  writeFileSync(file, JSON.stringify(messages));
  return { home, cwd, dir, file };
}

test('-p --history-file sends the seed, then the prompt, and the transcript starts with the history_set record', async (t) => {
  const { home, cwd, file } = await setup(t);
  const res = await runMain(['-p', 'and 3+3?', '--session-id', ID, '--history-file', file], { home, cwd, responses: [textReply('6')] });
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(strip(res.calls[0].body.messages), [...SEED, prompt('and 3+3?')]);
  const records = readJsonl(transcriptPath(home, cwd, ID));
  const { uuid, timestamp, ...seed } = records[0];
  assert.match(uuid, /^[0-9a-f-]{36}$/);
  assert.equal(timestamp, '2026-11-04T00:00:00.000Z');
  assert.deepEqual([seed.type, seed.subtype, seed.trigger, seed.message_count, seed.sessionId, seed.parentUuid], ['system', 'history_set', 'seed', 2, ID, null]);
  assert.deepEqual(seed.messages, SEED);
  assert.equal(seed.sha256, messagesSha256(SEED));
  assert.deepEqual(records.slice(1).map((record) => record.type), ['user', 'assistant', 'system']);
});

test('a seed with string content is sent as one text block, and the record keeps it as given', async (t) => {
  const given = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }];
  const { home, cwd, file } = await setup(t, given);
  const res = await runMain(['-p', 'next', '--session-id', ID, '--history-file', file], { home, cwd, responses: [textReply('ok')] });
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(strip(res.calls[0].body.messages), [prompt('hi'), { role: 'assistant', content: [{ type: 'text', text: 'hello' }] }, prompt('next')]);
  assert.deepEqual(readJsonl(transcriptPath(home, cwd, ID))[0].messages, given);
});

test('an empty seed array is an empty history and still writes the record', async (t) => {
  const { home, cwd, file } = await setup(t, []);
  const res = await runMain(['-p', 'go', '--session-id', ID, '--history-file', file], { home, cwd, responses: [textReply('ok')] });
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(strip(res.calls[0].body.messages), [prompt('go')]);
  const [seed] = readJsonl(transcriptPath(home, cwd, ID));
  assert.deepEqual([seed.subtype, seed.message_count, seed.messages], ['history_set', 0, []]);
});

test('the seed is set before the SessionStart hooks run, and a resume sends it with the turns after it', async (t) => {
  const { home, cwd, dir, file } = await setup(t);
  const path = transcriptPath(home, cwd, ID);
  const seen = join(dir, 'seen.jsonl');
  const start = await script(dir, 'start.sh', `cat > /dev/null\ncp ${JSON.stringify(path)} ${JSON.stringify(seen)}`);
  const settings = writeSettings(dir, { hooks: { SessionStart: [hookGroup('', start)] } });
  const first = await runMain(['-p', 'and 3+3?', '--session-id', ID, '--history-file', file, '--settings', settings], { home, cwd, responses: [textReply('6')] });
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(readJsonl(seen).map((record) => record.subtype), ['history_set']);
  const second = await runMain(['-p', 'and 4+4?', '--resume', ID], { home, cwd, responses: [textReply('8')] });
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(strip(second.calls[0].body.messages), [...SEED, prompt('and 3+3?'), { role: 'assistant', content: [{ type: 'text', text: '6' }] }, prompt('and 4+4?')]);
});

test('stream-json --history-file sends the seed, then the first prompt', GUARD, async (t) => {
  const { home, cwd, file } = await setup(t);
  const s = startStream([...STREAM_ARGV, '--session-id', ID, '--history-file', file], { home, cwd, replies: [textReply('6')] });
  s.send(userLine('and 3+3?'));
  await s.until('result');
  s.close();
  assert.equal(await s.done, 0);
  assert.deepEqual(strip(s.fetch.calls[0].body.messages), [...SEED, prompt('and 3+3?')]);
  assert.equal(readJsonl(transcriptPath(home, cwd, ID))[0].trigger, 'seed');
});

test('--history-file with --resume is an argument error', async (t) => {
  const { home, cwd, file } = await setup(t);
  const res = await runMain(['-p', 'x', '--resume', ID, '--history-file', file], { home, cwd });
  assert.deepEqual([res.code, res.stderr], [2, 'clodent: --history-file cannot be used with --resume\nclodent: see --help\n']);
});

test('a missing, oversized, non-UTF-8, non-JSON or invalid history file exits 2 before any request or transcript', async (t) => {
  const { home, cwd, dir } = await setup(t);
  const at = (name, write) => {
    const path = join(dir, name);
    write?.(path);
    return path;
  };
  const cases = [
    [at('missing.json'), (path) => `cannot read ${path}: ENOENT`],
    [
      at('big.json', (path) => {
        writeFileSync(path, '');
        truncateSync(path, HISTORY_FILE_CAP + 1);
      }),
      (path) => `${path} is over 64 MiB`,
    ],
    [at('latin1.json', (path) => writeFileSync(path, Buffer.from([0x5b, 0x22, 0xe9, 0x22, 0x5d]))), (path) => `${path} is not valid UTF-8`],
    [at('object.json', (path) => writeFileSync(path, '{"messages":[]}')), () => 'messages must be an array'],
    [at('tool.json', (path) => writeFileSync(path, JSON.stringify([{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'x' }] }, SEED[1]]))), () => 'message 0: content block 0: only text blocks are accepted, got "tool_result"'],
    [at('open.json', (path) => writeFileSync(path, JSON.stringify([SEED[0]]))), () => 'message 0: the last message must be assistant'],
  ];
  for (const [path, reason] of cases) {
    const res = await runMain(['-p', 'x', '--history-file', path], { home, cwd });
    assert.deepEqual([res.code, res.stdout, res.stderr], [2, '', `clodent: --history-file: ${reason(path)}\n`], path);
    assert.equal(res.calls.length, 0);
  }
  const bad = at('bad.json', (path) => writeFileSync(path, '[{'));
  const res = await runMain(['-p', 'x', '--history-file', bad], { home, cwd });
  assert.equal(res.code, 2);
  assert.match(res.stderr, new RegExp(`^clodent: --history-file: ${bad.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is not valid JSON: .+\n$`));
  assert.equal(existsSync(join(home, 'projects')) && readdirSync(join(home, 'projects')).length > 0, false);
});
