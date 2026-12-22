import { link, mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { codexProbe } from "../src/runtimes/codex/cli.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { codexTranscripts, usageLines } from "../src/runtimes/codex/transcripts.js";
import { tempDir } from "./helpers.js";

it("keeps Claude as the default and rejects unknown runtime values", () => {
  expect(parseConfig({}).defaultRuntime).toBe("claude-code");
  expect(() => parseConfig({ sessions: { runtime: "other" } })).toThrow();
});
it("denies Codex credentials in the shared runtime renderer", () => {
  const runtime = resolveRuntime(parseConfig({ runtimes: { cx: { kind: "codex" } } }), "cx");
  const settings = runtime.security.render({
    role: "worker", autoCompactPercent: null, remoteControl: "owner", sandbox: null,
    rules: runtime.security.credentialPaths.map(path => ({ kind: "read", path })),
  });
  expect(settings.argv).toEqual(expect.arrayContaining([expect.stringContaining('.codex/auth.json"="deny"')]));
});

it("uses the role rules, lifecycle hooks and native approval policy", async () => {
  const runtime = resolveRuntime(parseConfig({ runtimes: { cx: { kind: "codex" } } }), "cx");
  const input = { name: "klyro-worker-test", settingsFile: "/data/settings", pluginDir: join(import.meta.dirname, "../plugin"), model: null, effort: "high", appendSystemPrompt: "owner additions" };
  const args = runtime.launchArgs(input);
  expect(runtime.parseLaunchArgs(args)).toMatchObject(input);
  expect(runtime.parseLaunchArgs([...args, "--extra"])).toBeUndefined();
  expect(runtime.capabilities.has("file-deny-rules")).toBe(false);
  expect(args).toContain('default_permissions="klyro"');
  expect(args.join(" ")).toContain('extends=":workspace"');
  expect(args.join(" ")).toContain("network={enabled=false}");
  expect(args.join(" ")).toContain("--ask-for-approval on-request");
  expect(args).not.toContain("--sandbox");
  expect(runtime.parseLaunchArgs(args.map(a => a.replace("enabled=false","enabled=true")))).toBeUndefined();
  expect(args.join(" ")).toContain("Klyro");
  const instructions = args.find(arg => arg.startsWith("developer_instructions="))!;
  expect(instructions.match(/owner additions/g)).toHaveLength(1);
  expect(instructions).not.toContain(input.settingsFile);
  expect(args).toContain("project_doc_max_bytes=131072");
  expect(args).toContain('project_doc_fallback_filenames=["CLAUDE.md","CLAUDE.MD"]');
  expect(args.join(" ")).toContain("AGENTS.override.md");
  expect(args.join(" ")).toContain(".agents/skills");
  expect(args.join(" ")).toContain("hook guard-codex");
  expect(args.join(" ")).not.toContain("bypass-approvals");
});
it("resumes only a thread with matching Codex session metadata and folder", async () => {
  const root = await tempDir();
  const id = "11111111-1111-1111-1111-111111111111";
  const record = { name: "test", role: "worker" as const, cwd: "/example", startedAt: new Date().toISOString(), ref: "o/r#1" };
  const dir = join(root, "sessions/2026/01/01");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "rollout-test-" + id + ".jsonl");
  await writeFile(path, JSON.stringify({ type: "session_meta", payload: { id, cwd: record.cwd } }));
  const source = codexTranscripts({ CODEX_HOME: root }, root);
  expect(await source.conversation(path, record.cwd)).toEqual({ id });
  expect(await source.conversation(path, "/other")).toHaveProperty("fail");
});

it("requires enabled, trusted hooks for the actual Klyro executable", async () => {
  const { pendingHooks } = await import("../src/runtimes/codex/trust.js");
  const hooks = ["sessionStart", "userPromptSubmit", "preToolUse", "stop"].map((eventName, i) => ({
    eventName, source: "sessionFlags", enabled: true, trustStatus: "trusted", matcher: null,
    command: (eventName === "preToolUse" ? "" : "KLYRO_HOOK_RUNTIME=codex ") + "'node' 'bin' hook " + ["session-start", "prompt", "guard-codex", "stop"][i],
  }));
  expect(pendingHooks(hooks, "node", "bin")).toEqual([]);
  expect(pendingHooks(hooks, "node", "other")).toHaveLength(4);
  hooks[0]!.enabled = false;
  hooks[1]!.trustStatus = "modified";
  hooks[2]!.trustStatus = "untrusted";
  expect(pendingHooks(hooks.slice(0, 3), "node", "bin")).toHaveLength(4);
});

it("reads incremental usage once and separates cached input", () => {
  const tokens = { input_tokens: 100, cached_input_tokens: 75, output_tokens: 10 };
  const line = JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: tokens, total_token_usage: tokens } } });
  expect(usageLines(line + "\n" + line).flatMap(l => l.usage ? [l.usage] : [])).toEqual([{ input: 25, cacheRead: 75, cacheCreation: 0, output: 10 }]);
});

it("uses a separate read-only one-shot process and rejects any tool activity", async () => {
  const runtime = resolveRuntime(parseConfig({ runtimes: { cx: { kind: "codex" } } }), "cx");
  const ask = (tool: boolean, variant = "") => runtime.ask(async (_, args, opts) => {
    expect(args).toContain("--ephemeral");
    expect(args.join(" ")).toContain('extends=":read-only"');
    expect(args.join(" ")).toContain('.codex/auth.json"="deny"');
    expect(args.join(" ")).toContain("/custom-klyro-state/memory");
    expect(opts?.input).toBe("question");
    const events = [{ type: "thread.started" }, { type: "turn.started" },
      ...(tool ? [{ type: "item.started", item: { type: "command_execution" } }] : []),
      { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: variant === "empty" ? " " : "answer" } },
      { type: "turn.completed" }];
    if (variant === "invalid") events.splice(2, 0, { type: "item.completed", item: { type: "agent_message", phase: "invalid", text: "" } });
    if (variant === "missing") events.splice(1, 1);
    if (variant === "multiple") events.push({ type: "turn.completed" });
    return { code: 0, stdout: events.map(e => JSON.stringify(e)).join("\n"), stderr: "" };
  }, { prompt: "question", model: null, env: { KLYRO_STATE_DIR: "/custom-klyro-state" }, timeoutMs: 2000 });
  expect(await ask(false)).toEqual({ ok: true, reply: "answer" });
  expect(await ask(true)).toMatchObject({ ok: false });
  for (const variant of ["missing", "multiple", "empty", "invalid"]) expect(await ask(false, variant)).toMatchObject({ ok: false });
});

it("recognizes trust and permission prompts without granting trust", () => {
  const rt = resolveRuntime(parseConfig({ runtimes: { cx: { kind: "codex" } } }), "cx");
  expect(rt.screen.state("Do you trust the contents of this directory?")).toBe("needs-trust");
  expect(rt.screen.state("Would you like to run this command?")).toBe("menu");
  expect(rt.screen.trust.read("", "/", "/", "trust")).not.toEqual([]);
  expect(rt.hooks.event("guard-bash", JSON.stringify({ tool_input: { command: "pwd" } }))).toMatchObject({ command: "pwd", tool: "shell" });
  expect(JSON.parse(rt.hooks.reply("guard-bash", { kind: "deny", reason: "held" })).hookSpecificOutput.permissionDecision).toBe("deny");
});

it("distinguishes the styled Codex 0.177.4 placeholder from unsent text", () => {
  const { screen } = resolveRuntime(parseConfig({ runtimes: { cx: { kind: "codex" } } }), "cx");
  const prefix = "Answer\n\x1b[1m›\x1b[0m ";
  const footer = "\n\x1b[0m\n  GPT-6.3-Astra low · ~/project\n  \x1b[1m←\x1b[0m for agents · \x1b[1m?\x1b[0m for shortcuts";
  const placeholder = "Ask Codex to do anything";
  expect(screen.typedText(prefix + "\x1b[2m" + placeholder + footer)).toBeUndefined();
  for (const draft of [placeholder, "private\ncontinuation", "\x1b[2m" + placeholder + "\nmore"]) {
    expect(screen.typedText(prefix + draft + footer)).toBeTruthy();
    expect(screen.peek(prefix + draft + footer)).toBe("Answer");
  }
  expect(screen.typedText("›")).toBeTruthy();
  expect(screen.peek("clipped draft" + footer)).toBe("");
});

it("keeps Codex menus manual and ignores answered prompts and numbered prose", () => {
  const { screen } = resolveRuntime(parseConfig({ runtimes: { cx: { kind: "codex" } } }), "cx");
  const question = "Would you like to run this command?\n› 1. Yes\n  2. No";
  expect(screen.permissionPrompt(question)).toBe(true);
  expect(screen.menuOptions(question)).toEqual([]);
  expect(screen.state(question + "\n› Ask Codex to do anything")).toBe("running");
  expect(screen.state("1. build\n2. test")).toBe("running");
  expect(screen.state("Do you trust this folder?\n› 1. Yes, trust this folder\n  2. Exit")).toBe("needs-trust");
  expect(screen.boxShowsMenu("› /model   choose model\n  /exit   exit\n› /")).toBe(true);
});

it("guards the entire Codex patch, including move destinations, before any write", async () => {
  const { runGuardHook } = await import("../src/plugin/guard-hook.js");
  const root = await tempDir();
  await mkdir(join(root, "src"));
  await symlink(await tempDir(), join(root, "src", "linked"), "dir");
  await writeFile(join(root, "original"), "protected");
  await link(join(root, "original"), join(root, "src", "hardlink"));
  const guard = (tool_name: string, command: string, sandbox_permissions?: string) =>
    runGuardHook("guard-codex", { KLYRO_ROLE: "worker", KLYRO_ROOT: root }, JSON.stringify({
      hook_event_name: "PreToolUse", tool_name, cwd: join(root, "src"), tool_input: { command, sandbox_permissions },
    }), "/state", "/config");
  const patch = (op: string) => guard("apply_patch", "*** Begin Patch\n*** Add File: ok.ts\n+ok\n" + op + "\n*** End Patch\n");
  expect(await patch("*** Delete File: old.ts")).toBe("");
  expect(await guard("Bash", "pwd")).toBe("");
  for (const output of [
    await patch("*** Delete File: ../../.env"),
    await patch("*** Update File: hardlink"),
    await patch("*** Add File: linked/new.ts"),
    await patch("*** Add File: .ssh/config"),
    await patch("*** Add File: .codex/auth.json"),
    await patch("*** Update File: old.ts\n*** Move to: /config/github-app.pem"),
    await patch("*** Unknown: file"),
    await guard("Bash", "pwd", "require_escalated"),
    await guard("Bash", "gh pr merge 1"),
    await guard("unknown", "pwd"),
    await runGuardHook("guard-codex", {}, "{", "/state", "/config"),
  ]) {
    expect(JSON.parse(output).hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
  }
});

it("renders native path protection for #260 policies and refuses lossy command translations", async () => {
  const { nativeProfile, profileArgs } = await import("../src/runtimes/codex/sandbox.js");
  const base = await tempDir();
  const secret = join(base, "private");
  const alias = join(base, "alias");
  await mkdir(secret);
  await symlink(secret, alias, "dir");
  const rules = [
    { kind: "read", path: alias + "/**" },
    { kind: "edit", path: secret + "/file" },
  ] as const;
  const profile = nativeProfile({ rules, sandbox: { allowedHosts: [], outsideCommands: [], failIfUnavailable: true, writable: [join(base, "cache")] } });
  expect(profile.filesystem[alias]).toBe("deny");
  expect(profile.filesystem[await realpath(secret)]).toBe("deny");
  expect(profile.filesystem[secret + "/file"]).toBeUndefined();
  expect(() => nativeProfile({ rules: [{ kind: "edit", path: base + "/repos/*/*/.git/config" }], sandbox: null })).toThrow(/Unsupported/);
  expect(profile.filesystem[base + "/cache"]).toBe("write");
  expect(() => nativeProfile({ rules, sandbox: { allowedHosts: [], outsideCommands: [], failIfUnavailable: true, writable: [secret] } })).toThrow(/overlaps/);
  expect(() => nativeProfile({ rules: null, sandbox: null })).toThrow();
  expect(() => nativeProfile({ rules: [{ kind: "read", path: "relative" }], sandbox: null })).toThrow();
  expect(() => profileArgs(nativeProfile({ rules: [{kind: "command", pattern: "restricted"}], sandbox: null }))).toThrow();
});

it("never marks the native probe ready for a fake success marker without file evidence", async () => {
  const { probeSandbox } = await import("../src/runtimes/codex/sandbox.js");
  expect((await probeSandbox("codex", async () => ({code: 0, stdout: "KLYRO_SANDBOX_OK", stderr: ""}))).ok).toBe(false);
});

it("reports parsed readiness without returning account details or inferring sign-in from exit alone", async () => {
  const probe = (message: string) => codexProbe("codex", async (_, args) => ({
    code: 0, stdout: args[0] === "--version" ? "codex-cli 0.177.4" : "", stderr: args[0] === "login" ? message : "",
  }));
  expect(await probe("Logged in using ChatGPT alice@example.org")).toEqual({
    installed: true, version: "0.177.4", versionOk: true, requirement: null, signedIn: true,
  });
  expect((await probe("unrecognized")).signedIn).toBeNull();
  expect((await probe("Not logged in")).signedIn).toBe(false);
});

it("keeps one-shots offline and requires the native proxy for an explicit host list", async () => {
  const { nativeProfile, profileArgs } = await import("../src/runtimes/codex/sandbox.js");
  const policy = { rules: [{ kind: "read", path: "/test/private" }], sandbox: {
    outsideCommands: [], failIfUnavailable: true, writable: [], allowedHosts: ["github.com", "*.githubusercontent.com"],
  } } as const;
  const args = profileArgs(nativeProfile(policy));
  expect(args.slice(0,2)).toEqual(["--enable","network_proxy"]);
  expect(args.at(-1)).toContain('"*.githubusercontent.com"="allow"');
  expect(args.at(-1)).toContain('allow_local_binding=false,allow_upstream_proxy=false');
  expect(profileArgs(nativeProfile(policy,true)).at(-1)).toContain("network={enabled=false}");
  expect(() => profileArgs(nativeProfile({rules: policy.rules, sandbox: {...policy.sandbox,outsideCommands:["gh *"]}}))).toThrow(/command/);
  for (const host of ["*", "localhost", "127.0.0.1", "example.com/path", "example.com:443", "bad\nname"]) {
    expect(() => nativeProfile({ rules: policy.rules, sandbox: {...policy.sandbox,allowedHosts:[host]} })).toThrow(/domain/);
  }
});
