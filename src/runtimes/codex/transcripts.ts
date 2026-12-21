import { createReadStream } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Env } from "../../paths.js";
import type { TranscriptSource, UsageLine } from "../types.js";

export const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const tokens = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0;

export function usageLines(text: string): UsageLine[] {
  const lines: UsageLine[] = [];
  let cwd: string | undefined;
  let previous: string | undefined;
  for (const raw of text.split("\n")) {
    try {
      const row = JSON.parse(raw);
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      if (row.type === "session_meta" && typeof row.payload?.cwd === "string") cwd = row.payload.cwd;
      const at = Date.parse(row.timestamp);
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
        const first = JSON.parse(line);
        const id: unknown = first?.payload?.id;
        if (first?.type !== "session_meta" || typeof id !== "string" || !UUID.test(id) ||
            !path.endsWith("-" + id + ".jsonl") || typeof first.payload.cwd !== "string") return;
        return { id, cwd: first.payload.cwd as string };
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
