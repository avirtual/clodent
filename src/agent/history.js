const THINKING_TYPES = new Set(['thinking', 'redacted_thinking']);

export function isThinking(block) {
  return THINKING_TYPES.has(block.type);
}

export function thinkingAnchor(blocks) {
  return blocks.length > 0 && blocks.every(isThinking) ? blocks.at(-1) : null;
}

export function thinkingIn(history) {
  return history.flatMap((message) => message.content.filter(isThinking));
}

export function appendMessage(history, role, blocks) {
  if (blocks.length === 0) return;
  const last = history.at(-1);
  if (last?.role === role) last.content.push(...blocks);
  else history.push({ role, content: [...blocks] });
}
