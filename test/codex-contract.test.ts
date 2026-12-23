import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import type { ProbeRun } from "../src/runtimes/types.js";
import { runtimeContract, type RuntimeWorld } from "./runtime-contract.js";

// The contract watches these functions and refuses to run without them (`isolate`).
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const refuse = (name: string) =>
    vi.fn(() => {
      throw new Error(`a runtime contract case called ${name}`);
    });
  const mocked = Object.fromEntries(Object.entries(real).map(([name, value]) => [name, typeof value === "function" ? refuse(name) : value]));
  return { ...mocked, default: mocked };
});

/** Codex's options in Klyro's argv that take the next argument. */
const VALUE_FLAGS: ReadonlySet<string> = new Set(["-c", "--model", "--ask-for-approval", "--enable"]);

/** The one positional argument of a `codex` session's command line; undefined for none, more than one, or an unknown option. */
function promptOf(argv: readonly string[]): string | undefined {
  const args = argv.slice(1);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") return args.length === i + 2 ? args[i + 1] : undefined;
    if (!VALUE_FLAGS.has(arg)) return undefined;
    i += 1;
  }
  return undefined;
}

const codexCli =
  (login: string): ProbeRun =>
  async (_program, args) => (args[0] === "--version" ? { code: 0, stdout: "codex-cli 0.177.4\n", stderr: "" } : { code: 0, stdout: "", stderr: `${login}\n` });

const MARKER = "codexgarbagemarker";
const at = { cwd: "/w", transcript_path: "/t.jsonl" };
const transcriptPath = "/t.jsonl";
const FOOTER = "\n\x1b[0m\n  GPT-6.3-Astra low · ~/project\n  \x1b[1m←\x1b[0m for agents · \x1b[1m?\x1b[0m for shortcuts";
const BOX = "Answer\n\x1b[1m›\x1b[0m ";

function codexWorld(): RuntimeWorld {
  return {
    runtime: resolveRuntime(parseConfig({ runtimes: { cx: { kind: "codex" } } }), "cx"),
    id: "cx",
    promptOf,
    hooks: {
      samples: [
        { hook: "session-start", stdin: JSON.stringify({ ...at, source: "resume" }), event: { kind: "start", source: "resume", transcriptPath } },
        { hook: "prompt", stdin: JSON.stringify({ ...at, prompt: "hi" }), event: { kind: "prompt", text: "hi", transcriptPath } },
        { hook: "stop", stdin: JSON.stringify(at), event: { kind: "stop", transcriptPath } },
      ],
      // `guard-codex` exists, but the kind does not declare `pre-tool-hook`: test/codex.test.ts tests that guard.
      guardHooks: [],
      denied: () => undefined,
    },
    screens: {
      typed: `${BOX}fix the test${FOOTER}`,
      empty: `${BOX}\x1b[2mAsk Codex to do anything${FOOTER}`,
      // Klyro never presses a Codex menu's option, so it reads none.
      menu: { screen: "Would you like to run this command?\n› 1. Yes\n  2. No", options: [] },
      boxMenu: "› /model   choose model\n  /exit   exit\n› /",
      running: "Reading files.\n",
      hidden: null,
      // The owner answers Codex's trust prompt; test/codex.test.ts tests that Klyro never does.
      trust: null,
    },
    answer: (reply) => ({
      code: 0,
      stdout: [{ type: "thread.started" }, { type: "turn.started" }, { type: "item.completed", item: { type: "agent_message", text: reply } }, { type: "turn.completed" }]
        .map((event) => `${JSON.stringify(event)}\n`)
        .join(""),
      stderr: "",
    }),
    probe: {
      ready: codexCli("Logged in using ChatGPT"),
      signedOut: codexCli("Not logged in"),
      garbage: { run: async () => ({ code: 0, stdout: `${MARKER} out`, stderr: `${MARKER} err` }), marker: MARKER },
    },
    // It declares neither `file-deny-rules` nor `os-sandbox`, so the contract asks for neither.
    security: { denies: () => false, sandbox: () => null },
    transcripts: {
      async write(home, cwd, { input, output }) {
        const id = randomUUID();
        const folder = join(home, ".codex", "sessions", "2026", "12", "10");
        const path = join(folder, `rollout-2026-12-10T12-00-00-${id}.jsonl`);
        const usage = { input_tokens: input, cached_input_tokens: 0, output_tokens: output };
        const lines = [
          { type: "session_meta", timestamp: "2026-12-10T12:00:00.000Z", payload: { id, cwd } },
          { type: "event_msg", timestamp: "2026-12-10T12:00:01.000Z", payload: { type: "token_count", info: { last_token_usage: usage, total_token_usage: usage } } },
        ];
        await mkdir(folder, { recursive: true });
        await writeFile(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
        return { env: {}, path, id };
      },
    },
  };
}

runtimeContract("the codex runtime", codexWorld);
