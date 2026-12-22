# Use Codex CLI for blind picks (preview)

Claude Code remains the default. This preview lets Codex give a second opinion on important inbox decisions. It receives the question, why it matters, evidence and options. Klyro withholds the asker's recommendation and the reasons for that choice. Only use it for material you can share with your Codex provider.

## Configure the blind pick

1. Install [Codex CLI](https://developers.openai.com/codex/cli/) on Klyro's `PATH`. As the account running Klyro, run `codex --version` and `codex login status`. If signed out, run `codex login` and check for `Logged in`.
2. Save the current values before editing `~/.config/klyro/config.json`. An absolute `$KLYRO_CONFIG_DIR` takes precedence, followed by an absolute `$XDG_CONFIG_HOME/klyro`. Use `config.json` in the first applicable directory. Klyro ignores relative overrides.
3. Merge these keys into the existing sections. If `cx` is taken, choose an unused ID in both places. Leave `defaultRuntime` and role settings unchanged.

```json
{
  "runtimes": { "cx": { "kind": "codex", "command": "codex" } },
  "inbox": { "blindPickRuntime": "cx", "blindPickModel": null }
}
```

With `null`, Klyro passes no model override. Codex runs once in a temporary directory with a read-only profile, ignores user configuration and disables shell tools and web search. The reserved `claude-code` ID and the `plugin` and `permissionMode` fields are invalid for Codex.

## Verify blind picks

Run `klyro doctor`. Look for `runtime cx` reporting sign-in and `Codex native workspace and read-only isolation verified`. Doctor tests both profiles with disposable files. To verify an actual answer, check the next eligible decision in the inbox for a second pick and reason.

Blind picks require no interactive hook setup or trust. Doctor grants no hook or folder trust.

Even a clean check leaves interactive managers, workers, triage and helpers unavailable on Codex. Keep the sandbox, guards, independent reviews and security gates in place.

## Troubleshoot

- **CLI or sign-in failure** — Check the configured executable and login under Klyro's account. Keep account output private.
- **Isolation failed** — Verify CLI support for native permission profiles. Roll back if isolation fails.
- **Failed pick** — Check model availability and CLI compatibility. Klyro rejects incomplete replies, unexpected tool activity and picks outside the supplied options.

## Roll back

Restore the previous `inbox.blindPickRuntime` and `inbox.blindPickModel`, removing keys that were absent. An unset runtime uses `defaultRuntime`. Remove only the runtime entry you added once nothing references it. Rerun `klyro doctor` and confirm the removed entry is gone.

## Project instructions

Interactive roles are blocked. The adapter is prepared for the following behavior once those roles are supported. Codex loads its native AGENTS.override.md and AGENTS.md hierarchy with a 128 KiB project document budget and CLAUDE.md or CLAUDE.MD fallback. It discovers .agents/skills by description. Workers check for closer guidance before editing nested files. Klyro permissions and review gates still apply. Isolated blind picks keep project discovery disabled.
