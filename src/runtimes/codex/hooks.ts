import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { HookAdapter, ToolCall } from "../types.js";

const startSources = ["startup", "resume", "clear", "compact"] as const;

export const codexHooksAdapter: HookAdapter = {
  event(hook, stdin) {
    let data: Record<string, unknown> = {};
    try {
      const value: unknown = JSON.parse(stdin);
      if (value && typeof value === "object" && !Array.isArray(value)) data = value as Record<string, unknown>;
    } catch {
      // The registered hook still identifies activity. A tool call requires valid input.
    }
    const path = typeof data.transcript_path === "string" ? { transcriptPath: data.transcript_path } : {};
    if (hook === "session-start") {
      const source = startSources.find((candidate) => candidate === data.source);
      return { kind: "start", ...(source === undefined ? {} : { source }), ...path };
    }
    if (hook === "prompt") return { kind: "prompt", text: typeof data.prompt === "string" ? data.prompt : "", ...path };
    if (hook === "stop") return { kind: "stop", ...path };
    const tool = data.tool_input;
    if (hook === "guard-bash" && tool && typeof tool === "object" && "command" in tool && typeof tool.command === "string") return {
      kind: "tool-call", tool: "shell", command: tool.command,
      outsideSandbox: "sandbox_permissions" in tool && tool.sandbox_permissions === "require_escalated", ...path,
    };
    return undefined;
  },
  reply(hook, result) {
    if (result.kind === "none") return "";
    if (result.kind === "context" && hook !== "session-start" && hook !== "prompt") return "";
    return JSON.stringify({ hookSpecificOutput: result.kind === "deny"
      ? { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: result.reason }
      : { hookEventName: hook === "prompt" ? "UserPromptSubmit" : "SessionStart", additionalContext: result.text } });
  },
};

// A single Codex patch can touch several files. Include both sides of moves,
// and refuse a patch whose operation headers cannot be accounted for.
export function codexCalls(stdin: string, root?: string): ToolCall[] {
  try {
    const { hook_event_name, tool_name, tool_input, cwd } = JSON.parse(stdin);
    if (hook_event_name !== "PreToolUse" || typeof cwd !== "string" || !cwd.startsWith("/") ||
        typeof tool_input?.command !== "string" || !tool_input.command.trim()) return [];
    if (tool_name === "Bash") {
      const event = codexHooksAdapter.event("guard-bash", stdin);
      return event?.kind === "tool-call" ? [{ ...event, cwd }] : [];
    }
    if (tool_name !== "apply_patch" || !root || !isAbsolute(root)) return [];
    const base = realpathSync(root);
    const directory = realpathSync(cwd);
    const lines: string[] = tool_input.command.trim().split(/\r?\n/);
    if (lines.shift() !== "*** Begin Patch" || lines.pop() !== "*** End Patch") return [];
    const paths: string[] = [];
    for (const line of lines) {
      if (!line.trimStart().startsWith("***")) continue;
      if (line === "*** End of File") continue;
      const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(line);
      const path = match?.[1];
      if (!path || path !== path.trim() || /[\x00-\x1f]/.test(path)) return [];
      // Check existing components before accepting a new leaf. Native sandbox
      // enforcement remains necessary if the filesystem changes after the hook.
      if (path.split(sep).includes("..")) return [];
      const local = relative(base, resolve(directory, path));
      if (!local || isAbsolute(local) || local.split(sep).includes("..")) return [];
      let target = base;
      for (const part of local.split(sep)) {
        target = join(target, part);
        const stat = lstatSync(target, { throwIfNoEntry: false });
        if (stat && (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)))) return [];
      }
      paths.push(target);
    }
    return paths.map(path => ({ kind: "tool-call", tool: "write", cwd, path }));
  } catch { return []; }
}
