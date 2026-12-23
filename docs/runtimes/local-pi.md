# The Local Pi runtime

`local-pi` sends one-shot prompts through [Pi](https://pi.dev) to a model on your own machine. It answers `klyro local-ask` and, when you choose it, the decision inbox's blind pick. It cannot run a manager, worker or triage session or a helper agent, and it has no capability [SPEC.md "AI runtime"](../../SPEC.md#ai-runtime) lists.

## What it needs

One of these, with no sign-in:

- **Rec with Flint** (`"server": "rec"`). Set Pi up once through Rec and start Flint. Rec manages the credentials and picks its own Pi version.
- **Pi and an OpenAI-compatible server** (`"server": "openai-compatible"`), such as Ollama or LM Studio, that listens on the loopback without authentication.

The compatible server is known to work with Pi 1.10.0. Klyro reads Pi's event stream strictly, so a later Pi may print something it refuses. Doctor shows the Pi version it found next to the versions known to work, and does not fail on another one.

Use only a server you control that runs the model locally. Klyro cannot see whether a server forwards prompts, and the server may keep logs.

## Settings

A `local-pi` runtime is an entry of `runtimes` in `~/.config/klyro/config.json`, under an id you choose other than `claude-code`. Its only setting is `local`:

```json
{
  "runtimes": {
    "flint": { "kind": "local-pi", "local": { "server": "rec", "model": "flint" } },
    "desk": { "kind": "local-pi", "local": { "server": "openai-compatible", "baseUrl": "http://127.0.0.1:11434/v1", "model": "qwen2.5-coder:7b" } }
  },
  "inbox": { "blindPickRuntime": "desk" }
}
```

- `baseUrl` is `http://127.0.0.1:<port>/v1` or `http://[::1]:<port>/v1`. Any other host is refused.
- `model` is an id the server lists. With Rec it is `flint`.

The config does not load when `defaultRuntime` or a session role names a `local-pi` runtime, or when `inbox.blindPickModel` differs from its model. Leave `inbox.blindPickModel` at null.

## Ask it

```bash
printf '%s\n' 'Summarize this test failure ...' | klyro local-ask desk
```

The answer is one line of JSON with the reply, the model, the input, output and cache tokens, and a billed cost of 0. Each prompt gets a fresh Pi process in a temporary folder, without tools, extensions, skills, context files or a saved session, and without your tokens in its environment. The whole request has 5 minutes. A prompt may hold at most 160,000 bytes, or two bytes per token of the model's context when that is less.

Check an answer against its source: how well a small model decides is not established. Nothing falls back to a hosted model.

## Doctor

`klyro doctor` shows one `runtime <id>` check per `local-pi` runtime. It reads `rec status`, or Pi's version and the server's model list, and runs no inference. A listed model may still need loading.

A runtime that is stopped or not installed fails the check only when the blind pick uses it. Otherwise the check stays `ok` and says what it found.

## When a request fails

The error names the step and never holds the model's output or a program's own text.

| Error | What to do |
| --- | --- |
| `pi` or `rec` not found or not working | Install it, or put it on PATH. |
| no model server answers | Start the server, or correct `baseUrl`. |
| the server does not list the model | Load or download the model, or correct `model`. |
| Rec says Flint is not ready | Start Flint in Rec. |
| timed out | Try a shorter prompt or a faster model. |
| `pi` or `rec` exited with a code | Run Pi against the same server yourself to see why. |
| the reply was incomplete or in a form Klyro cannot read | Compare the Pi version in the error with the ones known to work, then try again. |

## How it is built

The implementation is in `src/runtimes/local-pi/`. Pi keeps API keys and tokens in `~/.pi/agent/auth.json`. Klyro's own runs do not read that file, and every session is denied it. [Adding an AI runtime](../runtimes.md) says how a runtime is put together.
