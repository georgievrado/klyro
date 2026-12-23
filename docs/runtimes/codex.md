# The Codex CLI runtime (preview)

Codex CLI can give the second opinion on an important inbox decision, the blind pick. It does nothing else: Klyro refuses to start a manager, a worker, the triage or a helper on it. Claude Code stays the default for everything.

## What it needs

- Codex CLI `0.137.0` or newer, on the `PATH` of the account that runs Klyro: [install Codex CLI](https://developers.openai.com/codex/cli/).
- A sign-in: run `codex login`, then `codex login status`, which must say `Logged in`.

## What Codex receives

Codex receives the question, why it matters, the evidence and the options. Klyro withholds the asker's recommendation and its reasons. Use it only for material you can share with your Codex provider.

It runs once per pick, in an empty temporary folder, with a read-only profile. Its shell tools, apps, memories, subagents and web search are off, and your `config.toml` is ignored.

**Your personal `AGENTS.md` still reaches it.** Codex adds `AGENTS.override.md`, or else `AGENTS.md`, from its home folder (`$CODEX_HOME`, or `~/.codex`) to every prompt. Version 0.180.0 has no setting that stops it. Text there can sway the pick. If you want a pick without it, keep that file free of advice about decisions.

## Set it up

1. Note the current values of `inbox.blindPickRuntime` and `inbox.blindPickModel` in `~/.config/klyro/config.json`, so you can go back.
2. Merge these keys into the file. `cx` is an id you choose; it cannot be `claude-code`.

```json
{
  "runtimes": { "cx": { "kind": "codex", "command": "codex" } },
  "inbox": { "blindPickRuntime": "cx", "blindPickModel": null }
}
```

3. Run `klyro doctor`. The `runtime cx` check must be ok and say `Codex native workspace and read-only isolation verified`. Doctor tries the profiles on disposable files, and checks Codex only while something uses it.

| Setting | Default | What it does |
| --- | --- | --- |
| `command` | `codex` | The CLI to run: a name on PATH or an absolute path. |

`permissionMode` and `plugin` are Claude Code's, and the config does not load with them on a Codex runtime. With `blindPickModel` at `null`, Codex uses its own default model.

**Keep Codex's home folder at `~/.codex`.** Klyro denies its sessions the sign-in file only at `~/.codex/auth.json`. With `CODEX_HOME` set to another folder, sessions could read the file there.

## When it does not work

- **Not installed or signed out:** check `command` and the sign-in under the account that runs Klyro.
- **Too old:** update Codex CLI. Version `0.137.0` is the oldest whose source was checked for every option Klyro passes: `--ignore-user-config`, `codex sandbox`, a permission profile that extends a built-in one, and the names of the features Klyro turns off.
- **Isolation failed:** go back to the earlier runtime until the check passes.
- **No pick on a decision:** Klyro drops an unfinished answer, one that used a tool, and one that names no offered option. Check that your account can use the model.

## Go back

Restore the two `inbox` values you noted, or remove the keys if they were not there. Then remove the `cx` entry and run `klyro doctor`.

## How it is built

The implementation is in `src/runtimes/codex/`. It also has the members a session would need, such as launch arguments, a screen reader and the `guard-codex` hook, because the interface requires them. No session uses them yet. [SPEC.md "AI runtime"](../../SPEC.md#ai-runtime) says what must come first, and [Adding an AI runtime](../runtimes.md) how the interface works.
