# pi-next-prompt

Suggests what you'll probably ask [Pi](https://pi.dev) next. When Pi finishes a reply, a suggestion shows up in grey in the empty input, such as "Go ahead and fix it, then run the tests."

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Pringled/pi-extensions/main/assets/images/pi-next-prompt-dark.gif">
  <img src="https://raw.githubusercontent.com/Pringled/pi-extensions/main/assets/images/pi-next-prompt-light.gif" alt="pi-next-prompt demo">
</picture>

```bash
# Run this fork from the repository root, without changing your installation.
PI_NEXT_PROMPT_MODE=direct pi -e ./packages/pi-next-prompt/extensions/next-prompt.ts
```

## Usage

- `Tab` or `→` puts the suggestion in the input, so you can send it with `Enter` or edit it first.
- Typing hides it, and it comes back if you delete what you typed. `esc` dismisses it until the next reply.

There's no suggestion when Pi doesn't see an obvious next step, after an error, or while you have messages queued.

## Modes

Set `PI_NEXT_PROMPT_MODE` before starting Pi. Load only one copy, after any other extension that replaces the editor.

| Value | Behavior |
| --- | --- |
| `classic` (default) | Original short plain-text prompt and provider transport. |
| `direct` | One JSON suggestion using the selected Pi model. Requests SSE, zero retries, a 2,000-token output budget and a 30-second timeout. Tested with `openai-codex`. |
| `off` | No prediction or editor wrapper. Unknown values also disable the extension. |

Both enabled modes can use additional quota. A hidden, rejected or cancelled draft may still cost usage. Neither needs Codex CLI, App Server or Desktop. The extension never adds experimental prediction metadata. To use the local package persistently, run `pi install ./packages/pi-next-prompt` from the repository root; the upstream npm release does not contain this fork.

The extension snapshots the last model context, appends the completed reply once and asks for a suggestion only after Pi settles. It keeps the original session cache key. Direct mode uses a separate SSE call, not the main WebSocket continuation. If the observed Codex prefix has changed, it skips the request rather than sending a different history. Load this extension last so that its request observer sees earlier payload transforms. The provider can ignore unsupported settings; a cache key does not guarantee a cache hit.

Drafts never run tools or enter history. Direct mode drops invalid JSON, empty or multiline suggestions, control characters, commands starting with `/` or `!`, and text over 100 characters. Completion menus retain their keys. New input during generation, a new turn, branch navigation, compaction, model changes and shutdown cancel the pending suggestion.

## Reproduce the experiment

Tested with Node 24.14.1 and Pi 1.12.0. Use a Node version with TypeScript stripping and zstd. From the repository root:

```sh
npm install --no-save --no-package-lock typescript @types/node typebox \
  @earendil-works/pi-coding-agent@1.12.0 @earendil-works/pi-ai@1.12.0 @earendil-works/pi-tui@1.12.0
(cd packages/pi-polish && npm install --omit=peer --no-package-lock)
npx tsc -p .
node --test --test-force-exit "packages/pi-next-prompt/test/*.test.ts"
cd packages/pi-next-prompt
node test/experiment.ts --out offline-results
```

The default driver uses synthetic messages and a loopback Responses server. It writes `runs.jsonl` and `quota.csv` to a fresh output directory and refuses to overwrite existing files. It does not simulate quota. The driver and its metadata experiment are not included in the npm package.

### Optional subscription measurement

This is **not** a free mode. Only run with an existing `openai-codex` ChatGPT subscription login. Check the account, workspace and actual subscription window in ChatGPT Usage, rule out paid fallback, and pause all other consumption. An application cap or a login for the separate `openai` provider is not sufficient. No login or plan changes are made by the driver.

```sh
node test/experiment.ts --live --out live-results
```

The driver asks for confirmation in a terminal. It runs two independent synthetic main turns, one AB and one BA, with an idle Z before each pair. **At most six inference attempts total**, including failures. Both predictions use exactly the same frozen parent. Only B adds the three unlinked purpose fields checked in [REPORT.md](https://github.com/Dreeam-qwq/pi-extensions/blob/direct-next-prompt/packages/pi-next-prompt/REPORT.md); neither arm accepts the suggestion. Each request has a 30 s slot, followed by Usage checks at +30, +90 and +180 s. Each prompt allows 30 s to enter a fresh reading for the same window. The last reading is the next boundary. Allow about 32 minutes for the full experiment.

Enter one line per reading, using the actual bucket name, duration (minutes), reset (Unix seconds), display step and percentage. Example shape only:

```json
{"limitId":"subscription","windowDurationMins":10080,"resetsAt":2100000000,"step":1,"usedPercent":25}
```

Use `remainingPercent` **instead of** `usedPercent` if applicable. Never enter credentials, account identifiers or conversation data. If the window cannot be identified or other activity occurs, press Enter with a blank line to stop. The driver rejects missing, conflicting, unstable or changed windows, idle drift, usage of 95% or more, near resets and debits over one percentage point in a single slot. It does not retry a rejected request. Only successful, equal-count pairs count towards estimates. Compare billing separately from cached tokens and request bytes.

## License

MIT
