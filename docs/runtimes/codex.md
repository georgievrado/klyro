# The Codex CLI runtime (preview)

Codex CLI can give the second opinion on an important inbox decision, the blind pick. It does nothing else: Klyro refuses to start a manager, a worker, the triage or a helper on it. Claude Code stays the default for everything.

## What it needs

- Codex CLI `0.147.0` or newer, on the `PATH` of the account that runs Klyro: [install Codex CLI](https://developers.openai.com/codex/cli/).
- A sign-in: run `codex login`, then `codex login status`, which must say `Logged in`.

## What Codex receives

Codex receives the question, why it matters, the evidence and the options. Klyro withholds the asker's recommendation and its reasons. Use it only for material you can share with your Codex provider.

It runs once per pick, in an empty temporary folder, with your `config.toml` ignored. Klyro turns off its shell, image, web search, app, plugin, hook, goal, memory, skill and subagent features. It also starts Codex without an execution environment, so no tool can open a file or start a program. A read-only profile that denies your credential files stands behind that.

**Some tools stay on offer.** Codex has no setting that removes them. Which ones depends on the model; this is what version 0.180.0-alpha.5 offers:

| Tool | Why it reads nothing of yours |
| --- | --- |
| `apply_patch` | It fails: there is no execution environment. |
| `exec` and `wait` | They run JavaScript in an isolate without files, programs or network, which can only call the tools in this table. |
| `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource` | No MCP server is configured, because your `config.toml` is ignored. |
| The current time, `sleep` and a message to the user | They hold nothing of yours. |

Klyro drops a pick when Codex reports that it used any tool.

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

3. Run `klyro doctor`. The `runtime cx` check must be ok and say `Codex's read-only isolation verified`. Doctor tries the profile on disposable files, and checks Codex only while something uses it.

| Setting | Default | What it does |
| --- | --- | --- |
| `command` | `codex` | The CLI to run: a name on PATH or an absolute path. |

`permissionMode` and `plugin` are Claude Code's, and the config does not load with them on a Codex runtime. With `blindPickModel` at `null`, Codex uses its own default model.

**Keep Codex's home folder at `~/.codex`.** Klyro denies its sessions the sign-in file only at `~/.codex/auth.json`. With `CODEX_HOME` set to another folder, sessions could read the file there, and Klyro's scheduled jobs, which start without that variable, still look in `~/.codex`. While Codex is in use, `klyro doctor` warns about it when you run it in a shell where `CODEX_HOME` is set. The Health page cannot: it is one of those jobs.

## When it does not work

- **Not installed or signed out:** check `command` and the sign-in under the account that runs Klyro.
- **Too old:** update Codex CLI. Version `0.147.0` is the oldest whose source has every option Klyro passes. An older one cannot turn off `view_image`, a tool that can send any picture on your disk to the provider.
- **`CODEX_HOME` names another folder:** run `codex logout` while it is still set, then unset it and run `codex login`.
- **Isolation failed:** go back to the earlier runtime until the check passes.
- **No pick on a decision:** Klyro drops an unfinished answer, one that used a tool, and one that names no offered option. Check that your account can use the model.

## Go back

Restore the two `inbox` values you noted, or remove the keys if they were not there. Then remove the `cx` entry and run `klyro doctor`.

## How it is built

The implementation is in `src/runtimes/codex/`: the one-shot ask, the probe and the isolation check. The members only a session needs refuse with `Codex answers one-shot prompts only`. [SPEC.md "AI runtime"](../../SPEC.md#ai-runtime) says what must come first, and [Adding an AI runtime](../runtimes.md) how the interface works.
