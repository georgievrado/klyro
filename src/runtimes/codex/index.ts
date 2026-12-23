import { resolvePaths } from "../../paths.js";
import { CODEX_CREDENTIAL_PATHS } from "./credentials.js";
import { nativeProfile, probeSandbox, profileArgs, sessionProfile } from "./sandbox.js";
import { codexHooksAdapter } from "./hooks.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Runner } from "../../exec.js";
import type { AgentRuntime, AskInput, AskResult, RuntimeCapability, RuntimeSecurity } from "../types.js";
import { codexScreen as screen } from "./screen.js";
import { codexProbe, launch } from "./cli.js";
import { codexTranscripts, UUID } from "./transcripts.js";

export const CODEX_CATALOG = { models: [], acceptsOtherModels: true, effortLevels: ["low", "medium", "high", "xhigh"] };
export const CODEX_CAPABILITIES: ReadonlySet<RuntimeCapability> = new Set(["resume", "transcripts-with-usage"]);
export interface CodexRuntime extends AgentRuntime { readonly kind: "codex" }

/** A `codex` runtime's settings, resolved from its config entry (src/config.ts `runtimeEntries`). */
export interface CodexSettings {
  readonly command: string;
}

/** Codex's CLI, found on PATH, for an entry that sets no command. */
export const CODEX_DEFAULT_COMMAND = "codex";

/** Variable-name prefixes a session must not inherit: Codex's own settings and session markers. */
export const CODEX_INHERITED_ENV_PREFIXES: readonly string[] = ["CODEX_"];

const metadata = z.strictObject({
  name: z.string().min(1), settingsFile: z.string().min(1), pluginDir: z.null(),
  model: z.string().nullable(), effort: z.string().nullable(), appendSystemPrompt: z.string().nullable(),
});

export function codexRuntime(id: string, { command }: CodexSettings): CodexRuntime {
  return {
    id, kind: "codex", command, displayName: "Codex CLI", catalog: CODEX_CATALOG, capabilities: CODEX_CAPABILITIES,
    installHint: "Install Codex CLI from https://developers.openai.com/codex/cli/",
    signInArgs: ["login"],
    probe: run => codexProbe(command, run),
    security: {
      credentialPaths: CODEX_CREDENTIAL_PATHS,
      sandboxReadiness: (_platform, run, paths) => probeSandbox(command, run, paths),
      render,
    },
    screen, transcripts: codexTranscripts,
    hooks: codexHooksAdapter,
    delivery: {
      rulesAppendix: null,
      // Codex loads no Claude Code plugin; its hooks are in the launch argv.
      async plan() { return { pluginDir: null, generated: false }; },
      async prepare() { return { pluginDir: null }; },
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
    ask: (run, input) => codexAsk(command, run, input),
  };
}

/**
 * The policy as Codex's native profile. Codex has no form for some rules
 * (command rules, paths with `*`), so it declares neither `file-deny-rules`
 * nor `os-sandbox`, and such a policy gives the reason instead of a profile
 * that leaves the rule out without a word.
 */
const render: RuntimeSecurity["render"] = (policy) => {
  if (policy.sandbox !== null && policy.rules === null) throw new Error("Codex requires file protection rules for a sandbox");
  try {
    return { argv: profileArgs(nativeProfile(policy)) };
  } catch (error) {
    return { unsupported: error instanceof Error ? error.message : String(error) };
  }
};

/** One fresh Codex run with no tools and no saved session, in an empty folder, answering one prompt. */
async function codexAsk(command: string, run: Runner, input: AskInput): Promise<AskResult> {
  const cwd = await mkdtemp(join(tmpdir(), "klyro-codex-"));
  try {
    const args = ["exec", "--ephemeral", "--ignore-user-config", ...profileArgs(sessionProfile(undefined, true, resolvePaths(input.env))),
      "--skip-git-repo-check", "--json", "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "apps",
      "--disable", "memories", "--disable", "multi_agent", "--disable", "multi_agent_v2",
      "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0",
      ...(input.model ? ["--model", input.model] : []), "-"];
    const result = await run(command, args, { cwd, env: { ...input.env }, timeoutMs: input.timeoutMs, input: input.prompt });
    if (result.code !== 0) return { ok: false, error: `${command} exited ${result.code}: ${result.stderr.trim().split("\n").at(-1) ?? ""}`.slice(0, 500) };
    const reply = finalReply(result.stdout);
    return reply === undefined ? { ok: false, error: "Incomplete Codex reply or unexpected tool activity" } : { ok: true, reply };
  } finally { await rm(cwd, { force: true, recursive: true }); }
}

/** One `codex exec --json` line. Any item type but these is tool activity. */
const turnEvent = z.object({
  type: z.string(),
  item: z.object({
    type: z.enum(["agent_message", "reasoning", "error"]),
    phase: z.enum(["commentary", "final_answer"]).nullish(),
    text: z.string().optional(),
  }).optional(),
});
type TurnEvent = z.infer<typeof turnEvent>;

/**
 * A notice, not a part of the turn. Codex reports a warning, a deprecation or
 * a model reroute as a completed `error` item, and a retried request as an
 * `error` event. A fatal error ends the run with another exit code or without
 * `turn.completed`.
 */
const isNotice = (event: TurnEvent) => event.type === "error" || (event.type === "item.completed" && event.item?.type === "error");

/**
 * The answer of one completed turn, or undefined when the turn is incomplete,
 * used a tool or holds no single answer. The answer is the one message marked
 * `final_answer`; where none is, the one message without a phase: Codex
 * before 0.176.0 prints no phase, and later ones only when the model gives it.
 */
function finalReply(stdout: string): string | undefined {
  let events: TurnEvent[];
  try {
    events = stdout.trim().split("\n").map(line => turnEvent.parse(JSON.parse(line))).filter(event => !isNotice(event));
  } catch { return undefined; }
  const items = events.slice(2, -1);
  if (events[0]?.type !== "thread.started" || events[1]?.type !== "turn.started" || events.at(-1)?.type !== "turn.completed") return undefined;
  if (items.some(event => !event.item || !["item.started", "item.completed"].includes(event.type))) return undefined;
  const messages = items.filter(event => event.type === "item.completed" && event.item?.type === "agent_message");
  if (messages.some(event => !event.item?.text?.trim())) return undefined;
  const marked = messages.filter(event => event.item?.phase === "final_answer");
  const answers = marked.length > 0 ? marked : messages.filter(event => !event.item?.phase);
  return answers.length === 1 && answers[0] === items.at(-1) ? answers[0]?.item?.text : undefined;
}
