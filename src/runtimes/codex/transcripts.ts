import { z } from "zod";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Env } from "../../paths.js";
import type { TranscriptSource, UsageLine } from "../types.js";

export const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const tokens = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0;

const metadataSchema = z.object({
  type: z.literal("session_meta"),
  payload: z.object({ id: z.string().regex(UUID), cwd: z.string().min(1) }),
});
const usageSchema = z.object({
  timestamp: z.string().optional(), type: z.string(),
  payload: z.object({
    cwd: z.string().optional(), type: z.string().optional(),
    info: z.object({
      last_token_usage: z.object({
        input_tokens: z.number(), cached_input_tokens: z.number().optional(), output_tokens: z.number(),
      }).nullish(),
      total_token_usage: z.record(z.string(), z.number()).nullish(),
    }).nullish(),
  }).optional(),
});

export function usageLines(text: string): UsageLine[] {
  const lines: UsageLine[] = [];
  let cwd: string | undefined;
  let previous: string | undefined;
  for (const raw of text.split("\n")) {
    try {
      const row = usageSchema.parse(JSON.parse(raw));
      if (row.type === "session_meta" && typeof row.payload?.cwd === "string") cwd = row.payload.cwd;
      const at = Date.parse(row.timestamp ?? "");
      const line = { length: raw.length, ...(cwd ? { cwd } : {}), ...(Number.isFinite(at) ? { at } : {}) };
      const info = row.type === "event_msg" && row.payload?.type === "token_count" ? row.payload.info : undefined;
      const last = info?.last_token_usage;
      const total = JSON.stringify(info?.total_token_usage);
      if (!last || (total && total === previous)) { lines.push(line); continue; }
      previous = total;
      const input = tokens(last.input_tokens);
      const cacheRead = Math.min(input, tokens(last.cached_input_tokens));
      lines.push({ ...line, usage: { input: input - cacheRead, cacheRead, cacheCreation: 0, output: tokens(last.output_tokens) } });
    } catch { /* An incomplete JSONL tail is not a usage record. */ }
  }
  return lines;
}

export function codexTranscripts(env: Env, home: string): TranscriptSource {
  const location = join(env.CODEX_HOME ?? join(home, ".codex"), "sessions");
  async function metadata(path: string) {
    if (!path.startsWith(location + "/") || !/^\d{4}\/\d\d\/\d\d\/rollout-[^/]+\.jsonl$/.test(path.slice(location.length + 1))) return;
    if (await realpath(path) !== join(await realpath(location), path.slice(location.length)) || !(await lstat(path)).isFile()) return;
    const stream = createReadStream(path, { encoding: "utf8", end: 1024 * 1024 });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        const { id, cwd } = metadataSchema.parse(JSON.parse(line)).payload;
        if (!path.endsWith("-" + id + ".jsonl")) return;
        return { id, cwd };
      }
    } finally { lines.close(); stream.destroy(); }
  }
  async function files() {
    const paths = await readdir(location, { recursive: true, withFileTypes: true });
    const found = [];
    for (const entry of paths) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const file = join(entry.parentPath, entry.name);
      const meta = await metadata(file).catch(() => undefined);
      if (meta) found.push({ file, session: meta.id, cwd: meta.cwd, helper: false });
    }
    return found;
  }
  return {
    location, usageLines, folderOf: cwd => cwd,
    async folders() {
      try { return { names: [...new Set((await files()).map(t => t.cwd))] }; }
      catch { return { unavailable: "Cannot list Codex transcripts" }; }
    },
    async list(folder, onError) {
      try { return (await files()).filter(t => t.cwd === folder); }
      catch (error) { onError?.(error); return []; }
    },
    async helperType() { return undefined; },
    async lastWorkAt(path) {
      if (await metadata(path).catch(() => undefined)) return (await lstat(path)).mtimeMs;
      return undefined;
    },
    async writtenAfter(paths, since) {
      for (const t of await files().catch(() => []))
        if (paths.includes(t.cwd) && (await lstat(t.file)).mtimeMs > since) return true;
      return false;
    },
    async conversation(path, cwd) {
      const meta = await metadata(path).catch(() => undefined);
      return meta && meta.cwd === cwd ? { id: meta.id } : { fail: "no matching Codex session transcript" };
    },
  };
}
