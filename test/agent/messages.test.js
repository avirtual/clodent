import { test } from 'node:test';
import assert from 'node:assert/strict';
import { historyOf, messagesError, messagesSha256 } from '../../src/agent/messages.js';

const user = (content) => ({ role: 'user', content });
const assistant = (content) => ({ role: 'assistant', content });
const text = (value) => ({ type: 'text', text: value });

test('a valid messages array has no error: empty, string content, text blocks', () => {
  assert.equal(messagesError([]), null);
  assert.equal(messagesError([user('hi'), assistant('hello')]), null);
  assert.equal(messagesError([user([text('a'), text('b')]), assistant([text('c')]), user('d'), assistant('e')]), null);
});

test('a value that is not an array is refused', () => {
  for (const value of [null, {}, 'x', 3, undefined]) assert.equal(messagesError(value), 'messages must be an array');
});

test('each message must be an object with only role and content', () => {
  assert.equal(messagesError([null, assistant('a')]), 'message 0: must be an object');
  assert.equal(messagesError([[], assistant('a')]), 'message 0: must be an object');
  assert.equal(messagesError([user('u'), { ...assistant('a'), id: 'msg_1' }]), 'message 1: unknown key "id"');
});

test('roles are user or assistant, alternate from user, and end on assistant', () => {
  assert.equal(messagesError([{ role: 'system', content: 'x' }, assistant('a')]), 'message 0: role must be user or assistant');
  assert.equal(messagesError([{ content: 'x' }]), 'message 0: role must be user or assistant');
  assert.equal(messagesError([assistant('a'), user('u')]), 'message 0: role must be user');
  assert.equal(messagesError([user('u'), assistant('a'), user('v'), user('w')]), 'message 3: role must be assistant');
  assert.equal(messagesError([user('u')]), 'message 0: the last message must be assistant');
  assert.equal(messagesError([user('u'), assistant('a'), user('v')]), 'message 2: the last message must be assistant');
});

test('content is a non-empty string or a non-empty array of text blocks', () => {
  assert.equal(messagesError([user(''), assistant('a')]), 'message 0: content must not be empty');
  assert.equal(messagesError([user(' \n\t'), assistant('a')]), 'message 0: content must not be empty');
  assert.equal(messagesError([user([]), assistant('a')]), 'message 0: content must not be empty');
  assert.equal(messagesError([user({ type: 'text', text: 'x' }), assistant('a')]), 'message 0: content must be a string or an array of text blocks');
  assert.equal(messagesError([{ role: 'user' }, assistant('a')]), 'message 0: content must be a string or an array of text blocks');
});

test('a block other than text is refused by type', () => {
  for (const type of ['tool_use', 'tool_result', 'thinking', 'image']) {
    assert.equal(messagesError([user([text('a'), { type }]), assistant('a')]), `message 0: content block 1: only text blocks are accepted, got "${type}"`);
  }
  assert.equal(messagesError([user('u'), assistant([{ text: 'x' }])]), 'message 1: content block 0: only text blocks are accepted, got null');
  assert.equal(messagesError([user(['x']), assistant('a')]), 'message 0: content block 0: must be an object');
});

test('a text block holds only type and text, and its text is a non-blank string', () => {
  assert.equal(messagesError([user([{ ...text('x'), cache_control: { type: 'ephemeral' } }]), assistant('a')]), 'message 0: content block 0: unknown key "cache_control"');
  assert.equal(messagesError([user([{ type: 'text' }]), assistant('a')]), 'message 0: content block 0: text must be a string');
  assert.equal(messagesError([user([text('ok'), text('  ')]), assistant('a')]), 'message 0: content block 1: text must not be empty');
});

test('historyOf turns string content into one text block and copies blocks', () => {
  const blocks = [text('b')];
  const history = historyOf([user('a'), assistant(blocks)]);
  assert.deepEqual(history, [user([text('a')]), assistant([text('b')])]);
  assert.notEqual(history[1].content, blocks);
  assert.notEqual(history[1].content[0], blocks[0]);
});

test('messagesSha256 is the lowercase hex SHA-256 of the UTF-8 JSON.stringify of the value', () => {
  const messages = [user('héllo'), assistant([text('hi')])];
  assert.equal(messagesSha256(messages), 'e731731b8664a3847d41a19434962a707c2c2cbf881c934f4dd23a06834befe3');
});
