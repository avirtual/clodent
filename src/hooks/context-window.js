// Operator ruling, 2026-12-22: every model reports a 1M window, with or without a [1m] suffix, because 200k sessions kept running out of context; Clodex's compact nudge reads this value.
export const CONTEXT_WINDOW = 1000000;

export function contextWindowFor() {
  return CONTEXT_WINDOW;
}
