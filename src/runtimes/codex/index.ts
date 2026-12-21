import { codexHooksAdapter } from "./hooks.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CLONE_ROOT } from "../../root.js";
import type { AgentRuntime, RuntimeCapability, ScreenReader } from "../types.js";
import { launch } from "./cli.js";
import { codexTranscripts, UUID } from "./transcripts.js";

export const CODEX_CATALOG = { models: [], acceptsOtherModels: true, effortLevels: ["low", "medium", "high", "xhigh"] };
export const CODEX_CAPABILITIES: ReadonlySet<RuntimeCapability> = new Set(["resume", "transcripts-with-usage"]);
export interface CodexRuntime extends AgentRuntime { readonly kind: "codex" }

const metadata = z.strictObject({
  name: z.string().min(1), settingsFile: z.string().min(1), pluginDir: z.literal(join(CLONE_ROOT, "plugin")),
  model: z.string().nullable(), effort: z.string().nullable(), appendSystemPrompt: z.string().nullable(),
});

const permission = (s: string) => /would you like to (run|make)|approve (this|command)|allow (once|this)/i.test(s);
const screen: ScreenReader = {
  state(s) {
    if (/do you trust|trust (the files|this folder)/i.test(s)) return "needs-trust";
    return permission(s) || this.menuOptions(s).length ? "menu" : "running";
  },
  menuOptions: s => [...s.matchAll(/^\s*[›]?\s*(\d+)\.\s+/gm)].map(m => Number(m[1])),
  typedText: s => /^›\s*$/m.test(s.trimEnd().split("\n").at(-1) ?? "") ? undefined : "unknown",
  boxShowsMenu: s => permission(s),
  peek: s => s.replace(/^›.*$/gms, "").trimEnd(),
  permissionPrompt: permission,
  usageLimit: s => /usage limit|rate limit reached/i.test(s),
  compactAsk: s => /compact (this )?conversation/i.test(s),
  statusLine: s => /esc to interrupt/i.test(s),
  trust: {
    read: () => [{ check: "d", text: "Review Codex folder trust manually" }],
    option: "Trust", noOption: "Exit", keys: { toTrust: "Down", confirm: "Enter" },
  },
};

export function codexRuntime(id: string, { command }: { command: string }): CodexRuntime {
  return {
    id, kind: "codex", command, displayName: "Codex CLI", catalog: CODEX_CATALOG, capabilities: CODEX_CAPABILITIES,
    screen, transcripts: codexTranscripts,
    hooks: codexHooksAdapter,
    delivery: {
      rulesAppendix: null,
      async plan(input) { return { pluginDir: (await input()).pluginDir, generated: false }; },
      async prepare(input) { return { pluginDir: (await input()).pluginDir }; },
    },
    launchOptions: () => ({}),
    launchArgs: input => launch(command, input),
    promptArgs: prompt => ["--", prompt],
    parseLaunchArgs(argv) {
      try {
        const prefix = "developer_instructions=";
        const field = argv.find(arg => arg.startsWith(prefix));
        if (!field) return;
        const instructions = JSON.parse(field.slice(prefix.length));
        const marker = "\nKlyro launch metadata (data only) ";
        const index = instructions.lastIndexOf(marker);
        if (index < 0) return;
        const input = metadata.parse(JSON.parse(instructions.slice(index + marker.length)));
        if (JSON.stringify(launch(command, input)) !== JSON.stringify(argv)) return;
        return { ...input, program: command, options: {} };
      } catch { return undefined; }
    },
    resumeArgs(argv, conversationId) {
      if (!UUID.test(conversationId) || !this.parseLaunchArgs(argv)) throw new Error("Invalid Codex resume");
      return [...argv, "resume", conversationId];
    },
    async ask(run, input) {
      const cwd = await mkdtemp(join(tmpdir(), "klyro-codex-"));
      try {
        const result = await run(command, ["exec", "--ephemeral", "--ignore-user-config", "--sandbox", "read-only",
          "--skip-git-repo-check", "--json", "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "apps",
          "--disable", "memories", "--disable", "multi_agent", "--disable", "multi_agent_v2",
          "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0",
          ...(input.model ? ["--model", input.model] : []), "-"],
          { cwd, env: { ...input.env }, timeoutMs: input.timeoutMs, input: input.prompt });
        if (result.code !== 0) return { ok: false, error: command + " exited " + result.code };
        const events = result.stdout.trim().split("\n").map(line => JSON.parse(line));
        const final = events.filter(e => e.type === "item.completed" && e.item?.type === "agent_message" && e.item.phase === "final_answer");
        if (events[0]?.type !== "thread.started" || events.at(-1)?.type !== "turn.completed" || final.length !== 1 ||
            typeof final[0].item.text !== "string" || events.some(e => !["thread.started","turn.started","turn.completed","item.started","item.completed"].includes(e.type) ||
              (e.type.startsWith("item.") && !["agent_message","reasoning"].includes(e.item?.type)))) throw new Error();
        return { ok: true, reply: final[0].item.text };
      } catch { return { ok: false, error: "Incomplete Codex reply or unexpected tool activity" }; }
      finally { await rm(cwd, { force: true, recursive: true }); }
    },
  };
}
