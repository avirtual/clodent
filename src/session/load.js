import { basename } from 'node:path';
import { appendMessage, isThinking, thinkingAnchor, thinkingIn } from '../agent/history.js';
import { historyOf, messagesError } from '../agent/messages.js';
import { INTERRUPT_TEXT } from './transcript.js';

function isInterrupt(record) {
  const content = record.message?.content;
  return record.isVisibleInTranscriptOnly === true && content?.length === 1 && content[0].type === 'text' && content[0].text === INTERRUPT_TEXT;
}

function parseLine(line, number, path) {
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    throw new Error(`${path}: line ${number} is not valid JSON`);
  }
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    throw new Error(`${path}: line ${number} is not a record`);
  }
  return record;
}

export function loadTranscript(path, { readFileSync }) {
  const text = readFileSync(path, 'utf8');
  const end = text.lastIndexOf('\n') + 1;
  const truncated = end < text.length;
  const warnings = truncated ? [`${path}: ignoring a truncated last line`] : [];
  const lines = text.slice(0, end).split('\n').slice(0, -1);
  const records = [];
  const history = [];
  const omittedThinking = [];
  const thinkingAnchors = [];
  const thinkingPrefixes = [];
  let lastUuid = null;
  let interruptedLast = false;
  lines.forEach((line, i) => {
    const record = parseLine(line, i + 1, path);
    records.push(record);
    lastUuid = record.uuid ?? lastUuid;
    if (record.type === 'system' && record.subtype === 'compact_boundary') {
      history.length = 0;
      omittedThinking.length = 0;
      thinkingAnchors.length = 0;
      thinkingPrefixes.length = 0;
      interruptedLast = false;
      return;
    }
    if (record.type === 'system' && record.subtype === 'history_set') {
      const error = messagesError(record.messages);
      if (error) throw new Error(`${path}: line ${i + 1} has invalid history_set messages: ${error}`);
      history.length = 0;
      omittedThinking.length = 0;
      thinkingAnchors.length = 0;
      thinkingPrefixes.length = 0;
      for (const message of historyOf(record.messages)) history.push(message);
      interruptedLast = false;
      return;
    }
    if (record.type === 'system' && record.subtype === 'thinking_unbound') {
      omittedThinking.push(...thinkingIn(history));
      return;
    }
    if (record.type !== 'user' && record.type !== 'assistant') return;
    if (record.type === 'user') interruptedLast = isInterrupt(record);
    const summary = record.type === 'user' && record.isCompactSummary === true;
    if (!summary && (record.isMeta === true || record.isVisibleInTranscriptOnly === true)) return;
    if (!Array.isArray(record.message?.content)) throw new Error(`${path}: line ${i + 1} has no message content`);
    appendMessage(history, record.type, record.message.content);
    if (record.type === 'assistant') {
      const thinking = record.message.content.filter(isThinking);
      if (record.sentTurnContext === true) omittedThinking.push(...thinking);
      if (typeof record.prefixSha256 === 'string') thinkingPrefixes.push(...thinking.map((block) => [block, record.prefixSha256]));
      const anchor = thinkingAnchor(record.message.content);
      if (anchor) thinkingAnchors.push(anchor);
    }
  });
  return {
    history,
    omittedThinking,
    thinkingAnchors,
    thinkingPrefixes,
    records,
    lastUuid,
    interruptedLast,
    warnings,
    truncated,
    validBytes: Buffer.byteLength(text.slice(0, end)),
    sessionId: basename(path, '.jsonl'),
  };
}
