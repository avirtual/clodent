import { createHash } from 'node:crypto';

const MESSAGE_KEYS = new Set(['role', 'content']);
const BLOCK_KEYS = new Set(['type', 'text']);

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unknownKey(value, allowed) {
  const key = Object.keys(value).find((name) => !allowed.has(name));
  return key === undefined ? null : `unknown key ${JSON.stringify(key)}`;
}

function blockError(block) {
  if (!isObject(block)) return 'must be an object';
  if (block.type !== 'text') return `only text blocks are accepted, got ${JSON.stringify(block.type ?? null)}`;
  const extra = unknownKey(block, BLOCK_KEYS);
  if (extra) return extra;
  if (typeof block.text !== 'string') return 'text must be a string';
  return block.text.trim() === '' ? 'text must not be empty' : null;
}

function contentError(content) {
  if (typeof content === 'string') return content.trim() === '' ? 'content must not be empty' : null;
  if (!Array.isArray(content)) return 'content must be a string or an array of text blocks';
  if (content.length === 0) return 'content must not be empty';
  for (const [j, block] of content.entries()) {
    const error = blockError(block);
    if (error) return `content block ${j}: ${error}`;
  }
  return null;
}

function messageError(message, i) {
  if (!isObject(message)) return 'must be an object';
  const extra = unknownKey(message, MESSAGE_KEYS);
  if (extra) return extra;
  if (message.role !== 'user' && message.role !== 'assistant') return 'role must be user or assistant';
  const expected = i % 2 === 0 ? 'user' : 'assistant';
  if (message.role !== expected) return `role must be ${expected}`;
  return contentError(message.content);
}

export function messagesError(messages) {
  if (!Array.isArray(messages)) return 'messages must be an array';
  for (const [i, message] of messages.entries()) {
    const error = messageError(message, i);
    if (error) return `message ${i}: ${error}`;
  }
  if (messages.length % 2 === 1) return `message ${messages.length - 1}: the last message must be assistant`;
  return null;
}

export function historyOf(messages) {
  return messages.map(({ role, content }) => ({
    role,
    content: typeof content === 'string' ? [{ type: 'text', text: content }] : content.map(({ text }) => ({ type: 'text', text })),
  }));
}

export function messagesSha256(messages) {
  return createHash('sha256').update(JSON.stringify(messages), 'utf8').digest('hex');
}
