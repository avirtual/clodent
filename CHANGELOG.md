# Changelog

clodent was named clay up to 0.2.0.

## Unreleased

## 0.12.1 — 2026-12-31

- Thinking blocks are sent only on requests with the model, system prompt and tools they were signed under, so a `--resume` after a prompt-file, `AGENTS.md`, tool or clodent change, a `/model` or a Clodex tool change no longer fails every turn with a 400 "Invalid `signature` in `thinking` block"; assistant transcript records carry the hash as `prefixSha256`, and a session recorded by 0.12.0 or earlier resumes without its old thinking.
- When the API still rejects a thinking signature, clodent warns `thinking signatures rejected; retrying without earlier thinking`, writes a `thinking_unbound` transcript record and retries the request once without the earlier thinking.

## 0.12.0 — 2026-12-22

- The default model is `claude-opus-5-6` (was `claude-opus-5-5`).
- The default model of the `WebSearch` and `WebFetch` sub-requests is `claude-sonnet-5-6` (was `claude-sonnet-5-5`).
- Every session reports a 1,000,000-token context window, whatever the model; a `[1m]` suffix is still accepted and dropped but no longer needed, and hosts' compact nudges now fire at 1M.

## 0.11.3 — 2026-12-22

- `claude-opus-5-6` and `claude-sonnet-5-6` are priced at the 5.5 rates, so cost lines and `--budget` work on them.

## 0.11.2 — 2026-12-21

- The `[clodent: thinking omitted]` placeholder now belongs to the response: a `turn_context` response whose content is all thinking is sent as that one block in its place on every later request, so a paused all-thinking reply no longer loses its placeholder when the `pause_turn` continuation joins its message, which shifted the signed prefix (a 400 risk on `claude-fable-5-2`, a cache miss everywhere); `--resume` restores it the same way.
- In the REPL, Ctrl-C no longer kills the `Stop` hook of a turn that ended on its own: during that hook Ctrl-C does nothing, and a later Ctrl-C kills a running `Stop` or post-tool hook only in a turn that was interrupted, as a stream-json `interrupt` does.

## 0.11.1 — 2026-12-19

- A call of an unknown short tool name `<name>` when exactly one offered tool is `mcp__<server>__<name>` gets `unknown tool <name>: call it as mcp__<server>__<name>` instead of `unknown tool <name>`; the tool is not run, and a bare-denied tool is never suggested.
- Every request after one that carried a stream-json `turn_context` leaves out the `thinking` and `redacted_thinking` blocks of that request's response (an assistant message left empty is sent as `[clodent: thinking omitted]`), so `claude-fable-5-2` no longer fails the turn with a 400 "thinking block bound to a different conversation"; the response's assistant transcript record carries `sentTurnContext: true`, so a `--resume` leaves out the same blocks.

## 0.11.0 — 2026-12-13

- `--history-file <path>` starts a new session from a messages array (alternating user and assistant text turns, ending on assistant) in a JSON file, set before the `SessionStart` hooks and `init`; a bad file exits 2 with `clodent: --history-file: <reason>`, and it cannot be combined with `--resume`.
- A stream-json `set_messages` control request replaces the whole history while idle and replies with `message_count`; both it and `--history-file` write a `history_set` transcript record with the full messages and their sha256, and `--resume` rebuilds the history from the last one and the turns after it.
- A stream-json user line may carry `turn_context` (a string or text blocks): it is sent as the last block of every request of that turn, after every cache breakpoint and with no `cache_control`, and never stored; the transcript's prompt record keeps only `turnContext: {bytes, sha256}`. A malformed one, or one on a slash command, gets an `is_error` result and sends no request.

## 0.10.2 — 2026-11-23

- `PostToolUse` and `PostToolUseFailure` hooks get `duration_ms`, the tool call's run time in whole milliseconds, so Clodex's Console shows a time on each Bash row.
- After an interrupt, a second Ctrl-C in the REPL or a second stream-json `interrupt` kills a slow `PostToolUseFailure`, `PostToolUse` or `Stop` hook that is running instead of waiting for its timeout. In stream-json, an `interrupt` during the `Stop` hooks of an interrupted turn kills them instead of interrupting the next waiting prompt.
- An interrupt that comes after a Bash command has exited, while a background child still holds its output open, no longer drops the `Exit code <n>` line from `PostToolUseFailure` `error`.

## 0.10.1 — 2026-11-23

- A mid-stream retry no longer leaves the failed attempt's text on screen above the retried answer: on a TTY the REPL erases it, and where it can't, a dim `clodent: the text above was cut off and is repeated below` says so. Every retry, including a 429/529/5xx or network retry before the stream starts (now shown as a dim `clodent: <status>; retrying in <n> s`), writes a `system` `informational` record to the transcript.
- A failed Bash call's `  ✗` line shows its `[exit <n>]`, timeout or signal trailer instead of the first output line, a failing Read shows a path inside the working directory relative to it, and a blank first line no longer leaves a bare `  ✗`.
- REPL layout: a blank line before each prompt that follows a turn; text blocks, and text after a server tool, start on a new line; `\r\n` in model text is a line end; a permission ask shows the tool summary once, and `● <Tool>` lines are cut to 3 rows on a TTY; clodent's own lines (warnings, cost lines, `/help`) are word-wrapped at the terminal width; `/compact` prints `clodent: compacting…`; text cut by `max_tokens` ends in a dim `…`; a run of thinking blocks shows one `thinking…`.
- Hook and statusLine warnings name a command longer than 60 code points by its last 60, after a `…`, so the script's file name shows.
- Enclosed ideographs (such as 🈁), Tangut, the kana supplement and Hangul Jamo Extended-A count as one cell, as xterm.js draws them, so the REPL no longer erases a row too many after them.
- A tool call the interrupt stops while it runs now fires `PostToolUseFailure` with `is_interrupt: true` (its post hook runs under the second-signal abort, as `Stop` does), so Clodex's Console shows a row for an interrupted Bash command; its `error` has no `Exit code` line, just the output so far and the `[killed by <signal>]` trailer, and its hook context reaches the model with the interrupted tool results. A call stopped before it runs still fires nothing.

## 0.10.0 — 2026-11-23

- Transcripts carry Claude Code's `toolUseResult` fields (Read `file`, Grep and Glob counts, Bash `stdout`/`stderr`/`interrupted`, Edit and Write `type`/`structuredPatch`), with one tool results record per tool call, and `PostToolUse` `tool_response` carries the same fields; a failed Bash command's `PostToolUseFailure` `error` starts with `Exit code <n>` unless it timed out.
- Requests ask for summarized thinking (`display: "summarized"`), so the transcript's thinking blocks carry text.
- A prompt record starts with the prompt text, ahead of the interrupt marker and the `SessionStart` and `UserPromptSubmit` hook context, so hosts that read the transcript show the session's first prompt.
- The REPL input line now redraws cleanly when it wraps and when a warning arrives while typing or at an `Allow? [y/n] ` ask, with no duplicated `> ` rows, and is redrawn on resize; backspace removes a whole grapheme, and the first exit Ctrl-C and a line queued at the ask no longer leave a stale prompt or ask row. Rows are counted with Unicode 6 emoji widths, as Clodex's xterm.js does: a single emoji such as ✅ or 🤖 is one cell, and an emoji sequence (ZWJ, skin tone, country flag) is two.
- Raw mode now comes on before clodent loads its code, which halves the startup window in which the terminal echoes keys typed or pasted early (median 154 ms to 75 ms).
- `PostToolUseFailure` hook input carries `is_timeout` (`true` for a Bash command that timed out) and `is_interrupt` (always `false`, since an interrupted call fires no `PostToolUseFailure`), the fields Clodex's Console reads.

## 0.9.1 — 2026-11-20

- `clodent --list-tools` prints the built-in tools (name, kind, description, input schema) as one JSON line, so a host can learn new tools without its own update.

## 0.9.0 — 2026-11-20

- New WebSearch and WebFetch tools look things up on the web through a separate Messages API request (model `webModel`, default Sonnet), returning a sourced summary; clodent asks before each call unless `--yolo` or an allow rule says otherwise.

## 0.8.1 — 2026-11-10

- `--message-cache-ttl 5m` / settings `messageCacheTtl: "5m"` keeps the system prompt and tools cached for an hour under `--cache-ttl 1h` while the conversation is cached for 5 minutes, for seats whose context is cleared after an idle pause.

## 0.8.0 — 2026-11-10

- Releases are published to npm from GitHub Actions with npm trusted publishing, so each version carries a provenance attestation.
- `permissions.allow` in settings and `--allowedTools` now allow matching tool calls without asking: an allow rule never overrides a deny or ask rule, `--read-only` or a hook's decision, a Bash command is allowed only when every command in it matches an allow rule or is read-only, and edits under `.git`, `.clodent` or `.claude` and to hook scripts or settings files still ask.
- A deny or ask rule now also matches a `Write` or `Edit` through a symlink that points to a path that does not exist yet, and a hook script that does not exist yet is protected from allowed Bash commands.
- `claude-fable-5-2` and `claude-mythos-5-2` are priced (input 8.00, output 40.00, cache read 0.20, cache write 5m 10.00 and 1h 16.00 USD per million tokens).
- `--cache-ttl 1h` / `cacheTtl: "1h"` now caches the latest turn for an hour too, so a seat idle for more than 5 minutes no longer rewrites the previous turn's tool calls and results; `5m` requests are unchanged.

## 0.7.0 — 2026-11-10

- README documents how Clodex delivers skills to a clodent seat (a `# Clodex skills` block in the appended system prompt, read with `Read`).
- A model given with a `[1m]` suffix (`--model`, the settings `model`, `/model`) reports a 1,000,000-token context window in the statusLine `context_window_size` and `used_percentage` and in the new stream `init` field `context_window_size`; any other model reports 200,000. The suffix is still dropped from the request.
- A turn that ends in an API error writes `api_error` (`status`, `type`, `message`, `request_id`) on its stream `result`, plus `context_window_exceeded: true` when the API answered "prompt is too long"; the REPL and print mode then print a line pointing at `/compact` or `/clear`, or at a new session.
- `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS` caps the `Read` tool: a result over that many tokens (UTF-8 bytes / 4) is an error asking for `offset` and `limit`, and the `/compact` reload skips such a file; an invalid value warns once at startup.
- The stream `init` record lists the included AGENTS.md files as `instruction_files`, and clodent warns once at startup when a `CLAUDE.md` sits where it looks for AGENTS.md and no AGENTS.md was loaded.
- Every stream `result` carries `unpriced_models`, the session's model ids with no price, once there is one.
- After a prompt-too-long error, `/compact` leaves what the API did not accept out of its summary request, so it can succeed, and a later failure without an HTTP status, such as a network error, or with a retried status (429, 500, 502, 503, 504 or 529), keeps it that way; when the summary has no `Files to reload:` list, the files are picked from the messages that request sent. When the summary request is too long as well, the compact fails and the REPL adds `clodent: the conversation is too large to summarise; use /clear`; it adds the same line after `clodent: nothing to compact` when the session's first prompt was the one too long, leaving nothing to summarise.
- A `/compact` whose summary request ends in an API error now carries `api_error` on its stream `result`, plus `context_window_exceeded: true` for prompt-too-long, as a turn's does; one that has nothing to summarise after a prompt-too-long error carries `context_window_exceeded: true` and no `api_error`, as it sends no request.

## 0.6.1 — 2026-11-06

- clodent is published on npm: `npm i -g clodent`.
- Licensed under the Apache License 2.0 (0.6.0 on npm was published without a license).

## 0.6.0 — 2026-11-06

Clodex integration release: a Clodex seat's plugin tools are native clodent tools.

- Under Clodex, the seat's plugin tools (`mcp__clodex__*`) are native tools that call the seat's intent socket; no MCP.
- A Clodex tool catalog row whose `inputSchema` does not have `type: "object"` is dropped silently, so it can no longer get every request of the seat rejected by the API.
- A permission rule that names a Clodex tool with a space before `(`, such as `mcp__clodex__dm (x)`, is a startup error, as `Read (x)` is; it used to be ignored.
- A Clodex tool reply whose `reply` or `error` cannot be converted to a string reads `bad reply from the seat channel` and counts toward the loop breaker; the call is no longer an error, so it fires `PostToolUse`, not `PostToolUseFailure`.

## 0.5.2 — 2026-11-05

Security release. Fixes from the second cloud security review (avirtual/clodent issues #7–#9) and the remaining items of the first (#6).

- Security: hooks and the statusLine command run without `ANTHROPIC_API_KEY` and without the deny `credentials.envVars` names, also when settings `env` sets them; in hook context, deny reasons and hook warnings the key's value and each such name's value of 8 or more characters read `[redacted]`.
- New settings key `hookContextMaxBytes` (`perHook`, default 65536; `perEvent`, default 262144; integers from 1024 to 16777216, any other value exits 2): `SessionStart`, `UserPromptSubmit`, `PostToolUse` and `PostToolUseFailure` context over a cap is cut to its head and tail around a `[clodent: hook context of <bytes> bytes truncated to <limit>]` line, with a warning and, in stream-json, a `system` `hook_context_truncated` record on stdout. `SessionStart` is exempt from `perEvent`.
- Security: `<hook-context` and `</hook-context` inside hook context are written with `&lt;`, so a hook can no longer forge another event's frame.
- A `SessionStart` that fires again before the next prompt, such as after two `/compact`s, replaces the held `SessionStart` context instead of adding to it.
- An unknown `permissionDecision` warns, and denies under `onFailure: "block"`; the warning or deny reason shows its value as JSON cut to 60 code points, redacted in each string before it is written, so a secret holding `"` or `\` still reads `[redacted]`. An `onFailure` other than `"block"` or `"warn"` and a hook event name clodent does not know warn at startup.
- Security: in `acceptEdits`, a `Write` or `Edit` runs without asking only inside the working directory and the `--add-dir`/`trustedDirectories`/`additionalDirectories` dirs; it asks, or is refused under `-p`, for a path under `.git`, `.clodent` or `.claude` and for a file a hook or statusLine command names (avirtual/clodent #6, #7). Those files are every word of each such command (`bash pre.sh` names `pre.sh`), split as a shell would and as the `Bash` guard's conservative reading splits it, so a word the shell-style split loses after an unmatched quote counts too; `$PWD` and `${PWD}` expand to the working directory, `$HOME` and the other variables expand from the environment the hook runs in, so a deny `credentials.envVars` name is empty, and paths are compared after NFC normalisation.
- Security: an `ANTHROPIC_BASE_URL` with a user name or password exits 2 with `clodent: ANTHROPIC_BASE_URL: credentials in the URL are not supported`, which does not print the URL, and a network error's message no longer shows a URL's `<user>:<password>@`.
- Stream JSON: an `interrupt` that arrives after a turn's `result`, while its `Stop` hooks run, follows the idle rule: it interrupts the first waiting non-empty prompt or command, and is ignored when none waits. It used to be lost.
- Stream JSON: a prompt that arrives during a turn while an older prompt waits now waits behind it instead of joining the turn, so waiting prompts start in arrival order.
- Stream JSON: stdin lines are split in linear time, and a line over 64 MiB is dropped up to its newline with `clodent: stdin: ignoring a line over 67108864 bytes`.
- Stream JSON: a `control_request` or `control_response` without a string `request_id` is ignored with a `stdin:` warning; a `control_request` no longer gets a reply without one.
- Stream JSON: an ask abandoned by an interrupt, a signal or stdin closing writes `{"type":"control_cancel_request","request_id":<id>}`, so the host can dismiss its prompt.
- Every request attempt that got its `message_start` is charged, also when it fails mid-stream, is re-sent or is interrupted: its `message_start` input and cache tokens and its last `message_delta` output count in the per-turn `[clodent:cost]` line, the session total, `/cost`, `--budget` and the stream-json result `usage` of a turn or `/compact`; `num_turns` still counts responses only.
- `--budget` is also checked before each mid-stream re-send; one it does not cover is not sent, and the turn stops with the `[clodent:budget]` line.
- A response body that sends no bytes for 300 s fails as a network error `stream idle for 300s`, retried before the first SSE event as other network errors are.
- SSE parsing runs in linear time on events split over many chunks, and an event whose unterminated text passes 16 MiB fails as a network error `SSE event over 16 MiB`.
- Security: the `Bash` guard skips a `#` comment, so a quote inside one no longer hides the next line from `Bash` and path rules, and splits a `$(…)` or backtick inside double quotes into its commands, so `echo "$(rm x)"` meets `Bash(rm:*)`.
- Security: a `Bash` command is also read conservatively, ignoring quotes, comments and grouping; a rule that matches only that reading asks, and a deny rule denies under `--yolo` with `, which may apply to a command that could not be parsed with certainty` after its reason, so `git commit -m "x; rm y"` now asks under a `Bash(rm:*)` deny.
- Security: a `Bash` command no longer reaches a `Read`-denied path, the built-in settings-file deny included, through a glob or brace (matched on disk through the directory listing; a glob like `~/*` reaches a dot-directory only when the command sets `dotglob` or `GLOBIGNORE`), `$PWD`, `$USER`, `$LOGNAME`, `$TMPDIR`, `$SHELL`, `$PATH` or a `${…}` holding a `#`, or a relative path after `cd`/`pushd`, also after a `cd` inside a loop that leads into a denied directory and in a `trap` body that runs after a trailing `cd -`. A word the guard cannot resolve, a `cd` target after a `CDPATH=` set in the command, and a recursive `grep`/`rg`/`diff -r` from a directory above a rule, also behind `timeout`, `nice`, `nohup`, `stdbuf`, `env` or `xargs`, ask; under `--yolo` a deny rule denies them, its reason followed by the doubt in parentheses, such as `the Grep tool skips denied files`, unless the doubt is only weak, such as another variable or that `CDPATH=`. A bare command name (no `/`) or an option (no `=`) after `cd -`, as in `cd - && make`, no longer counts as uncertain, and a `$'\x01'` or NUL in a word is read as text (avirtual/clodent #8).
- The command in the `hook <Event> "<command>"` and `statusLine "<command>"` warnings is cut to its first 60 code points, so the cut no longer splits an emoji.
- Security: the REPL's own lines, such as `clodent: compact failed: <reason>`, a `/model` error, a failed `/clear`, a stdin error and the warnings the REPL prints as it starts, also write each control byte as a visible `\u00XX` escape.

## 0.5.1 — 2026-11-04

Security release. Fixes from a cloud security review of 0.5.0 (avirtual/clodent issues #1–#5).

- Security: the REPL, and print mode's stderr lines, write each control byte in model text, tool summaries, tool errors, warnings and compact lines, other than newline and tab in streamed text, as a visible `\u00XX` escape, so a Bash summary can no longer forge the `[clodent:permit …]` line and streamed text can no longer send OSC 52 or turn bracketed paste off.
- Security: each `/compact` file reload fires `PreToolUse` as a model `Read` would (`tool_use_id` `compact-reload-<n>`); a hook deny or ask skips the file as `hook` without asking, and the fallback list leaves out `Read`, `Edit` and `Write` calls whose result was an error, so a file only a hook guards is no longer pulled into context.
- Security: a `PreToolUse` hook `ask` counts as a settings ask rule: the REPL asks, read tools included, `-p` and `--read-only` refuse, and `--yolo` runs the call; a top-level `"decision": "block"` is a deny with its `reason`, unless `permissionDecision` is already `deny`, which keeps its own reason, and `"approve"` is ignored.
- Security: on `PreToolUse`, stdout cut at 1 MiB, or non-empty and not a JSON object, is a hook failure, so an entry with `onFailure: "block"` denies the call.
- The `Files to reload:` parser skips blank lines after a bare heading, falls back to the history when the section is left empty and is not `none`, runs in linear time on long backtick or `*` runs, and reads `` `Files to reload:` `src/a.js` `` as `src/a.js` and `` `**Files to reload:**` none `` as `none`.
- Unlisted in 0.5.0, which added them with the reload: `compactMetadata.reloadedFiles` on the `compact_boundary` record, one text block per reloaded file after the summary in the `isCompactSummary` record, the `compacted` event's `message`, `reloaded` and `skipped` fields, the `clodent: reloaded <n> file(s) after compact: …` and `clodent: not reloaded <path>: <reason>` lines, and exit 2 for a `compactReloadFiles` that is not an integer from 0 to 20.
- The Bash permission guard also matches each word of a command with its quotes removed (`$'…'` decoded as bash decodes it, `$"…"` read as `"…"`), a leading `~`, `$HOME`, `${HOME}` or `~<user>` expanded, a leading `~+`, or `~0`, `~+0` or `~-0` with any number of zeros, read as the working directory, and the path resolved against the working directory (also after `=` and in redirections), so `~//.ssh`, `~/./.ssh`, `~/x/../.ssh`, `~/'.ssh'`, `~/$'\x2essh'`, `~<user>/.ssh`, `~+/../.ssh` from a directory in the home directory and relative spellings no longer slip past a `Read` or `Edit` rule.
- Built-in deny rules, in every mode including `--yolo`: `Read` and `Edit` of every settings file clodent loaded (`$CLODENT_HOME/settings.json`, whether or not it exists, and each `--settings` file) and `Read` of `/proc/*/environ` and `/proc/*/task/*/environ`; the model gets `denied by built-in rule <rule>`.
- The Bash tool's environment never contains `ANTHROPIC_API_KEY`, also when the key comes from settings `env`; requests, hooks and the statusLine still get it.
- Security: Grep and Glob run `git ls-files` and `git check-ignore` with an empty `-c core.fsmonitor=` and without `ANTHROPIC_API_KEY` or the deny `credentials.envVars` names in their environment, so a repository's `.git/config` can no longer make a read tool run a program.
- Security: read-only Bash no longer reads the environment or `/proc`. A variable outside `HOME`, `PWD`, `OLDPWD`, `USER`, `LOGNAME`, `SHELL`, `PATH` and `TMPDIR` (such as `$ANTHROPIC_API_KEY` or `$PPID`), any special parameter (`$1`, `$$`…), `jq` with `env`, `$ENV`, a module or a program file, a word that may reach `/proc` (globs, `..`, `cd /` and `/dev/fd/..` included, and a relative word that may reach it in a session started at `/`), a recursive `grep`, `rg` or `diff -r` that may start at `/`, and `sort`, `wc` or `du` with `--files0-from` now ask, or are refused under `-p` and `--read-only`; `wc` and `du` with a glob or an expansion in an argument ask too, as `sort` already did. Such a command that names a path under an `Edit` or `Write` deny rule is now refused in every mode, `--yolo` included.
- Security: `git status`, `diff`, `log`, `show`, `blame`, `grep`, `ls-files`, `cat-file`, `shortlog`, `rev-list` and `describe --dirty`/`--broken` are no longer read-only, since a repository or user config can make them run a program; one that names a path under an `Edit` or `Write` deny rule is now refused in every mode, `--yolo` included.
- Security: in `acceptEdits`, a `Write` or `Edit` inside a `.git` directory asks, or is refused under `-p`, instead of running.
- Security: the split of a Bash command into simple commands reads `$'…'` quoting as bash does, so an escaped quote inside it no longer hides the commands after it from a `Bash(<prefix>:*)` or exact rule.

## 0.5.0 — 2026-11-04

- `/compact` re-reads the files the summary names under `Files to reload:`, on that line or the lines after it (or else the last files read, edited or written), into the summary message, through the permission screen and within 64 KiB; a Markdown-wrapped heading and a backticked `none` are understood; the settings key `compactReloadFiles` (0–20, default 5) sets how many, and 0 or a bare `Read` deny turns it off.

## 0.4.0 — 2026-11-04

- Requests carry `metadata.user_id` = `{"session_id":"<id>"}` so a proxy such as wirescope can group requests by session.
- Requests carry a fourth cache breakpoint on the settled user turn, so a long turn re-caches only its own messages when the tail misses.
- `--cache-ttl 5m|1h` and the settings key `cacheTtl` choose the prompt-cache TTL: with `1h` the system block, the last tool and the settled pin are cached for an hour while the tail stays 5 minutes; the default stays `5m`.
- Tool definitions are sent sorted by name, so a proxy that sorts `tools[]` (wirescope's SORT_TOOLS) leaves them and their cache breakpoint as sent.
- Stream JSON io: `-p --input-format stream-json --output-format stream-json` reads prompts, interrupts and `set_model` as JSON lines on stdin and writes `init`, `assistant`, `user`, `result` and `control_response` lines on stdout, as Clodex's Claude stream codec expects; `-p "<prompt>" --output-format stream-json` prints one turn the same way.
- Permission prompts over stdio: with `--permission-prompt-tool stdio` a permission ask is a `can_use_tool` control request answered by an allow or deny `control_response`; a deny writes a `permission_denied` line.
- `-p` directly followed by another flag parses as a bare flag with an empty prompt, so `-p --input-format stream-json` works.
- Slash commands over stream-json stdin: a `/compact`, `/clear`, `/cost`, `/model`, `/help`, `/quit` or `/exit` user message runs the REPL's command, never folded into a running turn, and answers with Claude's lines (`status`, `compact_boundary`, `conversation_reset` and a fresh `init`) and one `result` (none for `/quit`/`/exit`); init `slash_commands` lists them.

## 0.3.0 — 2026-11-04

- Renamed clay to clodent: the clodent command, CLODENT_HOME (default ~/.clodent), CLODENT_PROJECT_DIR, [clodent:*] output lines, clodent: message prefix, user agent clodent/<version>, transcript entrypoint clodent; no aliases for the old names.
- Permission rules are harder to evade: Grep and Glob hide files an ask rule matches unless `--yolo`, or the REPL user allowed the call and the rule matches the call's `path`, and symlink entries whose target a rule matches; a rule also matches the realpath of its leading part (macOS `/private/etc`, a symlinked `$HOME`); on macOS `/System/Volumes/Data/…` paths are checked without that prefix; Bash mentions match in any letter case; a rule name that differs from a clodent tool only in case or spaces (`read(x)`, `Read (x)`, `BASH`) is a startup error; and clodent's system prompt no longer names a tool a bare deny removed.
- Claude flag spellings: `--dangerously-skip-permissions` (as `--yolo`) and `--permission-mode default|plan|acceptEdits|bypassPermissions`; permission flags that name different modes are an argument error.
- `--plugin-dir`, `--agents`, `--mcp-config`, `--strict-mcp-config`, `--allowedTools`/`--allowed-tools` and `--dangerously-bypass-hook-trust` are accepted and ignored, each with one `clodent: ignoring --<name>: not supported` line on stderr.
- `--disallowedTools`/`--disallowed-tools <list>` adds deny rules in the settings rule syntax, after the settings ones; a malformed entry exits 2.
- `--permission-mode acceptEdits`: write tools and read-only Bash commands run without asking; any other Bash command asks (refused in `-p`); hooks see `permission_mode: "acceptEdits"`.
- `--effort` and settings `effortLevel` accept `xhigh` and `max`, sent as `output_config.effort` unchanged.
- One trailing bracketed model suffix such as `[1m]` is dropped from `--model`, settings `model` and `/model <id>` before the id reaches the wire, the price table, the prompt, hooks or the statusLine.
- Settings `sandbox.enabled: true` is no longer a startup error: `filesystem.denyRead`/`denyWrite` and deny `credentials.files` become deny rules, deny `credentials.envVars` are removed from the Bash tool's environment, other sandbox keys are ignored with one warning, and a malformed block exits 2.
- Hook and transcript shapes: a permission `Notification` sends `notification_type: "permission_prompt"` with `title` and `message: "clodent needs your permission to use <Tool>"`; `SessionStart` stdin carries `model`; every transcript record carries `userType: "external"` and `gitBranch`.

## 0.2.0 — 2026-11-04

- Settings `permissions.deny` and `permissions.ask` rules (Claude Code syntax) are enforced on Read, Edit, Write, Grep and Glob, with the path checked lexically and after realpath: a deny refuses the call in every mode, `--yolo` and a hook `allow` included, an ask asks in the REPL and refuses in `-p` and `--read-only`, Grep and Glob skip denied files, and a bare-name deny removes the tool from the request.
- Bash is guarded by the same rules as a best-effort string check: `Bash(prefix:*)` and exact rules, a command that mentions a `Read` rule path is denied, and one that mentions an `Edit` or `Write` rule path is denied unless it is read-only.
- A malformed `permissions` rule list and `sandbox.enabled: true` are startup errors: `clay: settings <path>: <message>`, exit 2, before SessionStart and any request.

## 0.1.0 — 2026-11-04

- `clay -p "<prompt>"` runs one turn of the agent loop and prints the final answer; exit 0 when the model ends its turn, 1 on an API error, budget stop or other stop reason, 2 on a startup error, and 130/143/129 on SIGINT/SIGTERM/SIGHUP.
- Interactive REPL for a PTY host: bracketed paste as one prompt, prompt queueing during a turn, Ctrl-C/Ctrl-D, `/help`, `/cost`, `/model`, `/clear`, `/compact [instructions]` and `/quit`/`/exit`.
- Flags: `--model`, `--effort`, `--budget`, `--yolo`, `--read-only`, `--session-id`, `--resume`, `--fork-session`, `--settings`, `--add-dir`, `--system-prompt`/`--system-prompt-file`, `--append-system-prompt`/`--append-system-prompt-file`, `--version` and `--help`.
- Messages API client: streamed SSE with no beta header, `clay/<version>` user agent, adaptive thinking, three cache breakpoints, retries before the first event for 429, 500, 502, 503, 504, 529 and network errors, and up to two re-sends after a mid-stream `overloaded_error` or `api_error`; `ANTHROPIC_BASE_URL` replaces the origin.
- clay's own system prompt with an environment section, `--add-dir` and settings directories, and AGENTS.md files from the git root down to the working directory.
- Built-in tools Read, Write, Edit, Bash, Grep and Glob, each result capped at 32 KiB; Grep and Glob respect `.gitignore` and search inside a git-ignored directory when pointed at one.
- Permissions: the default mode asks before write and exec tools in the REPL (`[clay:permit]` line, y/n, `Notification` hook) and refuses them in `-p`; read-only Bash commands run without asking; `--yolo` asks nothing; `--read-only` refuses write tools and Bash commands that are not read-only.
- Cost: an exact-id price table, a `[clay:cost]` line per turn, a session total on exit, and `--budget <usd>` with `[clay:budget]` stop lines.
- Sessions: JSONL transcripts under `$CLAY_HOME/projects/<slug>/`, with `--session-id`, `--resume` and `--fork-session`; a compacted session resumes from its summary.
- Settings and hooks: `$CLAY_HOME/settings.json` and `--settings` files; `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Notification`, `PreCompact` and `Stop` hooks with context injection and PreToolUse decisions; a `statusLine` command fed the context window and cost.
- `scripts/live-smoke.js`: opt-in check against the real Messages API (needs `ANTHROPIC_API_KEY`).
