import { messagesError } from '../agent/messages.js';

export const HISTORY_FILE_CAP = 64 * 1024 * 1024;

function unreadable(path, err) {
  return { error: `cannot read ${path}: ${err.code ?? err.message}` };
}

export function readHistoryFile(path, { statSync, readFileSync }) {
  let size;
  try {
    size = statSync(path).size;
  } catch (err) {
    return unreadable(path, err);
  }
  if (size > HISTORY_FILE_CAP) return { error: `${path} is over 64 MiB` };
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    return unreadable(path, err);
  }
  if (bytes.length > HISTORY_FILE_CAP) return { error: `${path} is over 64 MiB` };
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { error: `${path} is not valid UTF-8` };
  }
  let messages;
  try {
    messages = JSON.parse(text);
  } catch (err) {
    return { error: `${path} is not valid JSON: ${err.message}` };
  }
  const error = messagesError(messages);
  return error ? { error } : { messages };
}
