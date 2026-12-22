import { resolvePaths } from "../../paths.js";
import { CODEX_CREDENTIAL_PATHS } from "./credentials.js";
import { nativeProfile, probeSandbox, profileArgs, sessionProfile } from "./sandbox.js";
import { codexHooksAdapter } from "./hooks.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CLONE_ROOT } from "../../root.js";
import type { AgentRuntime, RuntimeCapability } from "../types.js";
import { codexScreen as screen } from "./screen.js";
import { codexProbe, launch } from "./cli.js";
import { codexTranscripts, UUID } from "./transcripts.js";

export const CODEX_CATALOG = { models: [], acceptsOtherModels: true, effortLevels: ["low", "medium", "high", "xhigh"] };
export const CODEX_CAPABILITIES: ReadonlySet<RuntimeCapability> = new Set(["resume", "transcripts-with-usage"]);
export interface CodexRuntime extends AgentRuntime { readonly kind: "codex";
  readonly installHint: string;
  readonly signInArgs: readonly string[];
  probe(run: Parameters<typeof codexProbe>[1]): ReturnType<typeof codexProbe>;
}

const turnEvent = z.object({
  type: z.string(),
  item: z.object({ type: z.enum(["agent_message", "reasoning"]), phase: z.enum(["commentary", "final_answer"]).nullish(), text: z.string().optional() }).optional(),
});

const metadata = z.strictObject({
  name: z.string().min(1), settingsFile: z.string().min(1), pluginDir: z.literal(join(CLONE_ROOT, "plugin")),
  model: z.string().nullable(), effort: z.string().nullable(), appendSystemPrompt: z.string().nullable(),
});

export function codexRuntime(id: string, { command }: { command: string }): CodexRuntime {
  return {
    id, kind: "codex", command, displayName: "Codex CLI", catalog: CODEX_CATALOG, capabilities: CODEX_CAPABILITIES,
    installHint: "Install Codex CLI from https://developers.openai.com/codex/cli/",
    signInArgs: ["login"],
    probe: run => codexProbe(command, run),
    security: {
      credentialPaths: CODEX_CREDENTIAL_PATHS,
      sandboxReadiness: (_platform, run, paths) => probeSandbox(command, run, paths),
      render: policy => ({ argv: profileArgs(nativeProfile(policy)) }),
    },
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
        const prefix = "klyro_launch=";
        const field = argv.find(arg => arg.startsWith(prefix));
        if (!field) return;
        const input = metadata.parse(JSON.parse(JSON.parse(field.slice(prefix.length))));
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
        const result = await run(command, ["exec", "--ephemeral", "--ignore-user-config", ...profileArgs(sessionProfile(undefined, true, resolvePaths(input.env))),
          "--skip-git-repo-check", "--json", "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "apps",
          "--disable", "memories", "--disable", "multi_agent", "--disable", "multi_agent_v2",
          "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0",
          ...(input.model ? ["--model", input.model] : []), "-"],
          { cwd, env: { ...input.env }, timeoutMs: input.timeoutMs, input: input.prompt });
        if (result.code !== 0) return { ok: false, error: command + " exited " + result.code };
        const events = result.stdout.trim().split("\n").map(line => turnEvent.parse(JSON.parse(line)));
        const items = events.slice(2, -1);
        const final = items.at(-1)?.item;
        if (events[0]?.type !== "thread.started" || events[1]?.type !== "turn.started" ||
            events.at(-1)?.type !== "turn.completed" || items.at(-1)?.type !== "item.completed" ||
            items.some(e => !e.item || !["item.started", "item.completed"].includes(e.type)) ||
            items.some(e => e.type === "item.completed" && e.item?.type === "agent_message" && !e.item.text?.trim()) ||
            items.filter(e => e.type === "item.completed" && e.item?.phase === "final_answer").length !== 1 ||
            final?.type !== "agent_message" || final.phase !== "final_answer" || !final.text?.trim()) throw new Error();
        return { ok: true, reply: final.text };
      } catch { return { ok: false, error: "Incomplete Codex reply or unexpected tool activity" }; }
      finally { await rm(cwd, { force: true, recursive: true }); }
    },
  };
}
