import type { HookAdapter } from "../types.js";

export const codexHooksAdapter: HookAdapter = {
  event(hook, stdin) {
    try {
      const data = JSON.parse(stdin);
      const path = typeof data.transcript_path === "string" ? { transcriptPath: data.transcript_path } : {};
      if (hook === "session-start") return { kind: "start", ...path };
      if (hook === "prompt") return { kind: "prompt", text: typeof data.prompt === "string" ? data.prompt : "", ...path };
      if (hook === "stop") return { kind: "stop", ...path };
      if (hook === "guard-bash" && typeof data.tool_input?.command === "string") return {
        kind: "tool-call", tool: "shell", command: data.tool_input.command,
        outsideSandbox: data.tool_input.sandbox_permissions === "require_escalated", ...path,
      };
    } catch { return undefined; }
    return undefined;
  },
  reply(hook, result) {
    if (result.kind === "none") return "";
    return JSON.stringify({ hookSpecificOutput: result.kind === "deny"
      ? { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: result.reason }
      : { hookEventName: hook === "prompt" ? "UserPromptSubmit" : "SessionStart", additionalContext: result.text } });
  },
};
