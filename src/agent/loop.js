import { createHash } from 'node:crypto';
import { ApiError, apiErrorFields, isPromptTooLong, isThinkingUnbound, RETRYABLE_STATUSES } from '../api/errors.js';
import { apiWire, buildRequest, prefixSha256, requestPrefix } from '../api/request.js';
import { streamMessage } from '../api/stream.js';
import { formatBudgetStop } from '../cost/format.js';
import { emptyOutcome, hookContextBlock, NO_HOOKS } from '../hooks/fire.js';
import { denialReason, OPEN_GUARD } from '../permissions/guard.js';
import { INTERRUPTED_RESULT } from '../text.js';
import { acceptedPart, COMPACT_TOOL_CHOICE, compactMessages, compactTokens, historyMark, NOTHING_TO_COMPACT, RELOAD_BUDGET_BYTES, reloadBlock, reloadPaths, summaryMessage, summaryOf } from './compact.js';
import { appendMessage, isThinking, thinkingAnchor, thinkingIn } from './history.js';
import { historyOf } from './messages.js';
import { ASK_DENIAL, asksInMode, decide } from './permission.js';

export const INTERRUPT_MARKER = '[clodent: previous turn interrupted by the user]';
export const USER_DENIAL = 'denied by the user';
export const TURN_CONTEXT_OMITTED = 'turn_context: not sent on a pause_turn continuation';
export const THINKING_OMITTED = '[clodent: thinking omitted]';
export const THINKING_REJECTED = 'thinking signatures rejected; retrying without earlier thinking';
export const MID_STREAM_DELAYS_MS = Object.freeze([2000, 4000]);
const MID_STREAM_RETRYABLE = new Set(['overloaded_error', 'api_error']);
const ALLOWED = Object.freeze({ allow: true });
const RELOAD_SKIPS = Object.freeze({ deny: 'denied', ask: 'ask' });
const RELOAD_HOOK_SKIP = 'hook';
const RELOAD_USE_ID = 'compact-reload-';
const MCP_PREFIX = 'mcp__';

class BudgetStop extends Error {
  constructor(result) {
    super(formatBudgetStop(result));
    this.result = result;
  }
}

function isMidStreamRetryable(err) {
  return err instanceof ApiError && err.status === null && MID_STREAM_RETRYABLE.has(err.type);
}

function seconds(ms) {
  return Math.round(ms / 100) / 10;
}

function retryLabel(err) {
  if (err?.status === null || err?.status === undefined) return err?.message ?? String(err);
  return err.type === 'http_error' ? `HTTP ${err.status}` : `${err.status} ${err.message}`;
}

function failureFields(err) {
  const apiError = apiErrorFields(err);
  if (!apiError) return {};
  return isPromptTooLong(err) ? { apiError, contextWindowExceeded: true } : { apiError };
}

function contextDigest(parts) {
  const text = parts.join('\n\n');
  return { turnContext: { bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') } };
}

function definition({ name, description, input_schema }) {
  return { name, description, input_schema };
}

function failureText({ content, exitCode }) {
  return typeof exitCode === 'number' ? `Exit code ${exitCode}\n${content}` : content;
}

function resultBlock({ id, content, isError }) {
  return { type: 'tool_result', tool_use_id: id, content, is_error: isError };
}

function responseMeta({ sent, prefix }) {
  return { ...(sent ? { sentTurnContext: true } : {}), prefixSha256: prefix };
}

export function createAgent(config, deps) {
  const { effort, permission, baseUrl, sessionId, cacheTtl, messageCacheTtl } = config;
  let { model, system } = config;
  const builtins = config.tools ?? [];
  const toolset = config.toolset ?? null;
  const { emit, ledger, now } = deps;
  const hooks = deps.hooks ?? NO_HOOKS;
  const guard = deps.guard ?? OPEN_GUARD;
  const byName = new Map(builtins.map((tool) => [tool.name, tool]));
  const reloadCount = byName.has('Read') ? (config.compactReloadFiles ?? 0) : 0;
  let tools = builtins;
  let definitions = tools.map(definition);
  const restored = structuredClone({
    history: config.history ?? [],
    omittedThinking: config.omittedThinking ?? [],
    thinkingAnchors: config.thinkingAnchors ?? [],
    thinkingPrefixes: config.thinkingPrefixes ?? [],
  });
  const history = restored.history;
  const omitted = new WeakSet(restored.omittedThinking);
  const anchors = new WeakSet(restored.thinkingAnchors);
  const prefixes = new WeakMap(restored.thinkingPrefixes);
  let interruptedBefore = config.interrupted ?? false;
  let heldContext = [];
  let accepted = historyMark(history);
  let overflowed = false;
  let stopFiring = null;

  function syncTools() {
    if (!toolset) return [];
    const { tools: more, warnings, changed } = toolset.refresh();
    if (changed) {
      for (const tool of more) byName.set(tool.name, tool);
      tools = [...builtins, ...more];
      definitions = tools.map(definition);
    }
    return warnings;
  }

  const startWarnings = syncTools();
  emit({ type: 'session_start', model, cwd: deps.cwd, tools: tools.map((tool) => tool.name), permission });
  for (const message of startWarnings) emit({ type: 'warning', message });

  function append(role, blocks, kind, meta = {}) {
    appendMessage(history, role, blocks);
    emit({ type: 'message_append', role, content: blocks, kind, meta });
  }

  function bindThinking(blocks, { sent, prefix }) {
    for (const block of blocks.filter(isThinking)) {
      prefixes.set(block, prefix);
      if (sent) omitted.add(block);
    }
    const anchor = thinkingAnchor(blocks);
    if (anchor) anchors.add(anchor);
  }

  function unbind(messages, prefix) {
    const unbound = (block) => isThinking(block) && (omitted.has(block) || prefixes.get(block) !== prefix);
    return messages.map((message) => {
      if (message.role !== 'assistant' || !message.content.some(unbound)) return message;
      const content = message.content.flatMap((block) => {
        if (!unbound(block)) return [block];
        return anchors.has(block) ? [{ type: 'text', text: THINKING_OMITTED }] : [];
      });
      return { ...message, content };
    });
  }

  function accept() {
    accepted = historyMark(history);
    overflowed = false;
  }

  async function fireHook(event, extra, signal) {
    if (signal?.aborted) return emptyOutcome();
    const outcome = await hooks.fire(event, extra, signal);
    for (const message of outcome.warnings) emit({ type: 'warning', message });
    for (const { message, ...hookContext } of outcome.truncations ?? []) emit({ type: 'warning', message, hookContext });
    return outcome;
  }

  async function fireStopHook(event, extra, stopSignal) {
    const firing = new AbortController();
    stopFiring = firing;
    try {
      return await fireHook(event, extra, stopSignal ? AbortSignal.any([stopSignal, firing.signal]) : firing.signal);
    } finally {
      if (stopFiring === firing) stopFiring = null;
    }
  }

  function addUserText(text, submitContext, meta) {
    const blocks = [{ type: 'text', text }];
    if (interruptedBefore) blocks.push({ type: 'text', text: INTERRUPT_MARKER });
    interruptedBefore = false;
    const held = hookContextBlock('SessionStart', heldContext);
    heldContext = [];
    if (held) blocks.push(held);
    const submitted = hookContextBlock('UserPromptSubmit', submitContext);
    if (submitted) blocks.push(submitted);
    append('user', blocks, 'prompt', meta);
  }

  async function finish(stopReason, ok, stopSignal) {
    emit({ type: 'turn_end', stopReason, turn: ledger.endTurn() });
    await fireStopHook('Stop', { stop_hook_active: false }, stopSignal);
    return { stopReason, ok };
  }

  async function interrupt(partial, stopSignal, meta = {}) {
    if (partial.length > 0) {
      append('assistant', partial.map((block) => ({ ...block })), 'partial', meta);
      accept();
    }
    interruptedBefore = true;
    emit({ type: 'interrupted' });
    return finish('interrupted', false, stopSignal);
  }

  function admit() {
    const check = ledger.check();
    if (!check.ok) throw new BudgetStop(check);
  }

  async function send(req, sentModel, signal, { handlers = {}, partial = [], announce = true } = {}) {
    const streamDeps = { fetch: deps.fetch, sleep: deps.sleep, random: deps.random, now, signal };
    let reported = null;
    const watched = {
      ...handlers,
      onUsage: (usage) => {
        reported = usage;
      },
      onRetry: (err, wait) => {
        emit({ type: 'warning', message: `${retryLabel(err)}; retrying in ${seconds(wait)} s`, retry: 'http' });
      },
    };
    admit();
    for (let attempt = 1; ; attempt++) {
      partial.length = 0;
      reported = null;
      if (announce) emit({ type: 'request_start', attempt });
      try {
        const result = await streamMessage(req, streamDeps, watched);
        return { ...result, cost: ledger.record(sentModel, result.message.usage) };
      } catch (err) {
        if (reported) ledger.record(sentModel, reported);
        const wait = MID_STREAM_DELAYS_MS[attempt - 1];
        if (signal?.aborted || !isMidStreamRetryable(err) || wait === undefined) throw err;
        admit();
        partial.length = 0;
        emit({ type: 'warning', message: `${err.message}; retrying in ${seconds(wait)} s`, retry: 'stream' });
        await deps.sleep(wait, signal);
      }
    }
  }

  async function request(signal, partial, { source = history, prepare = (messages) => messages, toolChoice, quiet = false, context } = {}) {
    const sentModel = model;
    for (const message of syncTools()) emit({ type: 'warning', message });
    const turnContext = context?.parts.length > 0 ? context.parts.join('\n\n') : undefined;
    const bound = { model, system, tools: definitions, cacheTtl };
    const prefix = prefixSha256(requestPrefix(bound));
    const build = () => buildRequest({ ...bound, messages: prepare(unbind(source, prefix)), effort, baseUrl, toolChoice, sessionId, messageCacheTtl, turnContext }, { env: deps.env });
    const { turnContextOmitted, ...req } = build();
    if (context) {
      context.sent = turnContext !== undefined && !turnContextOmitted;
      context.prefix = prefix;
    }
    if (turnContextOmitted && !context.warned) {
      context.warned = true;
      emit({ type: 'warning', message: TURN_CONTEXT_OMITTED });
    }
    const stream = quiet ? () => {} : emit;
    const handlers = {
      onText: (text, index) => stream({ type: 'text_delta', text, index }),
      onThinking: (text, index) => stream({ type: 'thinking_delta', text, index }),
      onBlockStop: (block) => {
        if (block.type === 'text' && block.text) partial.push(block);
      },
    };
    try {
      return await send(req, sentModel, signal, { handlers, partial });
    } catch (err) {
      if (signal?.aborted || !isThinkingUnbound(err)) throw err;
    }
    for (const block of thinkingIn(history)) omitted.add(block);
    emit({ type: 'thinking_unbound' });
    emit({ type: 'warning', message: THINKING_REJECTED });
    const { turnContextOmitted: _same, ...retry } = build();
    return send(retry, sentModel, signal, { handlers, partial });
  }

  async function sideRequest(toolUseId, { subtype, body }, signal) {
    const req = { ...apiWire(baseUrl, deps.env), body: { ...body, stream: true } };
    const { message, requestId, durationMs, cost } = await send(req, body.model, signal, { announce: false });
    emit({ type: 'side_request', subtype, toolUseId, model: body.model, requestId, usage: message.usage, usd: cost.usd, durationMs });
    return { message, requestId, durationMs, usd: cost.usd, priced: cost.priced };
  }

  function verdictFor(tool, input, pre, ruled) {
    if (pre.decision === 'deny') return { allow: false, reason: pre.reason };
    if (ruled?.decision === 'deny') {
      const reason = denialReason(ruled.rule, ruled.uncertain);
      return { allow: false, reason: ruled.reason ? `${reason} (${ruled.reason})` : reason };
    }
    if ((ruled?.decision === 'ask' || pre.decision === 'ask') && permission !== 'yolo') return { allow: false, ask: asksInMode(permission), reason: ASK_DENIAL };
    if (pre.decision === 'allow' && asksInMode(permission)) return ALLOWED;
    if (ruled?.decision === 'allow' && asksInMode(permission)) return ALLOWED;
    return decide(tool, input, permission, deps.cwd, deps.scope);
  }

  async function askUser(tool, use, input, signal) {
    const request = { id: use.id, name: use.name, input, summary: tool.summary?.(input) ?? '' };
    emit({ type: 'permission_request', ...request });
    const notice = {
      notification_type: 'permission_prompt',
      title: 'Permission needed',
      message: `clodent needs your permission to use ${use.name}`,
      tool: use.name,
      id: use.id,
    };
    const [answer] = await Promise.all([config.ask(request, signal), fireHook('Notification', notice, signal)]);
    if (signal?.aborted) return { allow: false, reason: INTERRUPTED_RESULT };
    return answer?.allow ? ALLOWED : { allow: false, reason: answer?.reason ?? USER_DENIAL };
  }

  async function execute(tool, use, input, pre, signal) {
    let ruled = null;
    let hidden = null;
    let approved = null;
    if (guard.active) {
      ({ ruled, hidden, approved } = await guard.screen(tool.name, input, deps.cwd, permission));
      if (signal?.aborted) return { content: INTERRUPTED_RESULT, isError: true, ran: false };
    }
    let verdict = verdictFor(tool, input, pre, ruled);
    if (verdict.ask && config.ask) {
      verdict = await askUser(tool, use, input, signal);
      if (verdict.allow) hidden = approved;
    }
    emit({
      type: 'permission',
      id: use.id,
      name: use.name,
      decision: verdict.allow ? 'allow' : 'deny',
      ...(verdict.allow ? {} : { reason: verdict.reason }),
    });
    if (!verdict.allow) return { content: verdict.reason, isError: true, ran: false };
    try {
      const sideRequestFor = (params, requestSignal = signal) => sideRequest(use.id, params, requestSignal);
      const outcome = await tool.run(input, { cwd: deps.cwd, env: deps.env, signal, hidden, sideRequest: sideRequestFor });
      return { content: outcome.content, isError: outcome.isError, ran: true, structured: outcome.structured, exitCode: outcome.exitCode, timedOut: outcome.timedOut === true };
    } catch (err) {
      return { content: `${use.name} failed: ${err?.message ?? err}`, isError: true, ran: true };
    }
  }

  function announce(use, input = use.input) {
    const tool = byName.get(use.name);
    emit({ type: 'tool_use', id: use.id, name: use.name, input, summary: tool?.summary?.(input) ?? '' });
  }

  function toolResult(use, outcome, durationMs) {
    const result = { id: use.id, name: use.name, content: outcome.content, isError: outcome.isError, durationMs };
    emit({ type: 'tool_result', ...result, ...(outcome.structured ? { structured: outcome.structured } : {}) });
    return result;
  }

  function unknownTool(name) {
    const suffix = `__${name}`;
    const named = tools.filter((tool) => tool.name.startsWith(MCP_PREFIX) && tool.name.endsWith(suffix) && tool.name.length > MCP_PREFIX.length + suffix.length);
    return named.length === 1 ? `unknown tool ${name}: call it as ${named[0].name}` : `unknown tool ${name}`;
  }

  async function runTool(use, { signal, stopSignal }, post) {
    const tool = byName.get(use.name);
    if (!tool) {
      announce(use);
      return toolResult(use, { content: unknownTool(use.name), isError: true }, 0);
    }
    const fields = { tool_name: use.name, tool_input: use.input, tool_use_id: use.id };
    const pre = await fireHook('PreToolUse', fields, signal);
    const input = pre.updatedInput ?? use.input;
    announce(use, input);
    if (signal?.aborted) return toolResult(use, { content: INTERRUPTED_RESULT, isError: true }, 0);
    const started = now();
    const outcome = await execute(tool, use, input, pre, signal);
    const result = toolResult(use, outcome, now() - started);
    if (outcome.ran) {
      const interrupted = signal?.aborted === true;
      const event = outcome.isError ? 'PostToolUseFailure' : 'PostToolUse';
      const tool_response = { ...outcome.structured, content: outcome.content, isError: outcome.isError };
      const extra = outcome.isError ? { error: failureText(outcome), is_interrupt: interrupted, is_timeout: outcome.timedOut === true } : {};
      const payload = { ...fields, tool_input: input, tool_response, ...extra, duration_ms: Math.round(result.durationMs) };
      const after = interrupted ? await fireStopHook(event, payload, stopSignal) : await fireHook(event, payload, signal);
      post[event].push(...after.additionalContext);
    }
    return result;
  }

  async function runTools(uses, { signal, stopSignal, context }) {
    const results = [];
    const post = { PostToolUse: [], PostToolUseFailure: [] };
    for (const use of uses) {
      if (signal?.aborted) break;
      results.push(await runTool(use, { signal, stopSignal }, post));
    }
    results.push(...notRun(uses.slice(results.length)));
    const blocks = results.map(resultBlock);
    for (const [event, texts] of Object.entries(post)) {
      const block = hookContextBlock(event, texts);
      if (block) blocks.push(block);
    }
    let meta;
    for (const folded of signal?.aborted ? [] : (config.drain?.() ?? [])) {
      blocks.push({ type: 'text', text: folded.text });
      if (folded.turnContext === undefined) continue;
      context.parts.push(folded.turnContext);
      meta = contextDigest(context.parts);
    }
    append('user', blocks, 'tool_results', meta);
  }

  function notRun(uses) {
    return uses.map((use) => {
      announce(use);
      return toolResult(use, { content: INTERRUPTED_RESULT, isError: true }, 0);
    });
  }

  function closeDanglingUses() {
    const last = history.at(-1);
    const uses = last?.role === 'assistant' ? last.content.filter((block) => block.type === 'tool_use') : [];
    if (uses.length === 0) return;
    append('user', notRun(uses).map(resultBlock), 'tool_results');
    interruptedBefore = true;
  }

  async function runTurn(userText, { signal, stopSignal, turnContext } = {}) {
    closeDanglingUses();
    const submit = await fireHook('UserPromptSubmit', { prompt: userText }, signal);
    const context = { parts: turnContext === undefined ? [] : [turnContext], warned: false, sent: false };
    addUserText(userText, submit.additionalContext, context.parts.length > 0 ? contextDigest(context.parts) : undefined);
    const partial = [];
    try {
      for (;;) {
        if (signal?.aborted) return interrupt(partial, stopSignal);
        const { message, requestId, durationMs, cost } = await request(signal, partial, { context });
        partial.length = 0;
        bindThinking(message.content, context);
        append('assistant', message.content, 'assistant', { message, requestId, durationMs, usd: cost.usd, ...responseMeta(context) });
        accept();
        emit({ type: 'assistant_message', message, requestId, durationMs, usd: cost.usd, priced: cost.priced });
        const stop = message.stop_reason;
        const uses = message.content.filter((block) => block.type === 'tool_use');
        if (stop === 'tool_use' && uses.length > 0) {
          await runTools(uses, { signal, stopSignal, context });
          continue;
        }
        if (uses.length > 0) append('user', notRun(uses).map(resultBlock), 'tool_results');
        if (stop === 'pause_turn') {
          continue;
        } else if (stop === 'end_turn' || stop === 'stop_sequence') {
          return finish(stop, true, stopSignal);
        } else if (stop === 'max_tokens') {
          emit({ type: 'warning', message: 'response hit max_tokens' });
          return finish(stop, false, stopSignal);
        } else if (stop === 'refusal') {
          return finish(stop, false, stopSignal);
        } else {
          emit({ type: 'warning', message: `unexpected stop_reason ${stop}` });
          return finish(stop ?? 'unknown', false, stopSignal);
        }
      }
    } catch (err) {
      if (signal?.aborted) return interrupt(partial, stopSignal, responseMeta(context));
      if (err instanceof BudgetStop) {
        emit({ type: 'budget_stop', result: err.result });
        return finish('budget', false, stopSignal);
      }
      const status = err?.status ?? null;
      const tooLong = isPromptTooLong(err);
      if (status !== null && !RETRYABLE_STATUSES.has(status)) overflowed = tooLong;
      emit({
        type: 'error',
        message: err?.message ?? String(err),
        errorType: err?.type ?? err?.name ?? 'error',
        status,
        apiError: apiErrorFields(err),
        contextWindowExceeded: tooLong,
      });
      return finish('error', false, stopSignal);
    }
  }

  async function fireSessionStart(source, { signal } = {}) {
    const outcome = await fireHook('SessionStart', { source, model }, signal);
    heldContext = [...outcome.additionalContext];
    return outcome;
  }

  async function summarise(source, instructions, signal) {
    try {
      const { message } = await request(signal, [], { source, prepare: (messages) => compactMessages(messages, instructions, reloadCount), toolChoice: COMPACT_TOOL_CHOICE, quiet: true });
      return { message };
    } catch (err) {
      if (signal?.aborted) return { reason: 'interrupted' };
      if (!(err instanceof BudgetStop)) return { reason: err?.message ?? String(err), failure: failureFields(err) };
      emit({ type: 'budget_stop', result: err.result });
      return { reason: 'budget' };
    }
  }

  async function reloadOne(path, number, signal) {
    const pre = await fireHook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: path }, tool_use_id: `${RELOAD_USE_ID}${number}` }, signal);
    if (signal?.aborted) return { reason: 'interrupted' };
    if (pre.decision === 'deny' || pre.decision === 'ask') return { reason: RELOAD_HOOK_SKIP };
    const input = pre.updatedInput ?? { file_path: path };
    const ruled = guard.active ? (await guard.screen('Read', input, deps.cwd, permission)).ruled : null;
    const tool = byName.get('Read');
    const verdict = verdictFor(tool, input, pre, ruled);
    if (!verdict.allow) return { reason: RELOAD_SKIPS[ruled?.decision] ?? verdict.reason };
    try {
      const outcome = await tool.run(input, { cwd: deps.cwd, env: deps.env, signal, hidden: null });
      return outcome.isError ? { reason: outcome.content } : { output: outcome.content };
    } catch (err) {
      return { reason: `Read failed: ${err?.message ?? err}` };
    }
  }

  async function reloadFiles(paths, signal) {
    const files = { blocks: [], reloaded: [], skipped: [] };
    let spent = 0;
    for (const [index, path] of paths.entries()) {
      const { output, reason } = signal?.aborted ? { reason: 'interrupted' } : await reloadOne(path, index + 1, signal);
      const bytes = output === undefined ? 0 : Buffer.byteLength(output);
      const skip = reason ?? (spent + bytes > RELOAD_BUDGET_BYTES ? 'budget' : null);
      if (skip !== null) {
        files.skipped.push({ path, reason: skip });
        continue;
      }
      spent += bytes;
      files.reloaded.push({ path, bytes });
      files.blocks.push(reloadBlock(path, output));
    }
    return files;
  }

  async function compact({ instructions, trigger } = {}, { signal } = {}) {
    if (history.length === 0) return { ok: false, reason: NOTHING_TO_COMPACT };
    closeDanglingUses();
    const source = overflowed ? acceptedPart(history, accepted) : history;
    if (source.length === 0) return { ok: false, reason: NOTHING_TO_COMPACT, contextWindowExceeded: true };
    emit({ type: 'compact_start', trigger });
    await fireHook('PreCompact', { trigger, custom_instructions: instructions ?? '' }, signal);
    if (signal?.aborted) return { ok: false, reason: 'interrupted' };
    const { message, reason, failure } = await summarise(source, instructions, signal);
    if (!message) {
      const turn = ledger.endTurn();
      return { ok: false, reason, ...(turn.requests > 0 ? { turn } : {}), ...failure };
    }
    const summary = summaryOf(message);
    if (message.stop_reason !== 'end_turn' || summary.trim() === '') {
      return { ok: false, reason: message.stop_reason === 'end_turn' ? 'empty summary' : `stop_reason ${message.stop_reason}`, turn: ledger.endTurn() };
    }
    const { preTokens, postTokens } = compactTokens(message.usage);
    const { blocks, reloaded, skipped } = await reloadFiles(reloadPaths(summary, source, { cwd: deps.cwd, count: reloadCount }), signal);
    const next = summaryMessage(summary, blocks);
    history.splice(0, history.length, next);
    accept();
    interruptedBefore = false;
    const turn = ledger.endTurn();
    emit({ type: 'compacted', trigger, summary, message: structuredClone(next), reloaded, skipped, preTokens, postTokens, turn });
    await fireSessionStart('compact', { signal });
    return { ok: true, preTokens, postTokens, turn };
  }

  return {
    runTurn,
    compact,
    fireSessionStart,
    messages: () => structuredClone(history),
    setHistory(messages) {
      history.length = 0;
      for (const message of historyOf(messages)) history.push(message);
      accept();
      interruptedBefore = false;
    },
    killRunningHooks() {
      stopFiring?.abort();
      return stopFiring !== null;
    },
    setModel(nextModel, nextSystem) {
      model = nextModel;
      system = nextSystem;
    },
    endSession() {
      const session = ledger.session();
      emit({ type: 'session_end', session });
      return session;
    },
  };
}
