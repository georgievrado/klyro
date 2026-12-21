import { execFile, spawn } from "node:child_process";

export interface RunResult {
  /** Exit code; 127 when the program was not found, 124 when it timed out. */
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  /** For JSON line protocols with large progress streams. Ignore stderr and keep selected lines only. */
  readonly keepLine?: (line: string, progress?: () => void) => boolean;
  /** Only line protocols that explicitly report progress can refresh the timeout. */
  readonly idleTimeout?: boolean;
  /** Optional initial wait before the first real update in an idle-timed stream. */
  readonly firstUpdateMs?: number;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  /** Written to the program's standard input, which is then closed; without it stdin stays open. */
  readonly input?: string;
  /** Working directory; the caller's when omitted. */
  readonly cwd?: string;
}

/** Runs a program without a shell. Never throws for a non-zero exit. */
export type Runner = (program: string, args: readonly string[], options?: RunOptions) => Promise<RunResult>;

export const runProcess: Runner = (program, args, options = {}) => options.keepLine
  ? runLines(program, args, options, options.keepLine)
  : new Promise<RunResult>((resolve) => {
    const child = execFile(
      program,
      [...args],
      { timeout: options.timeoutMs ?? 30_000, env: options.env ?? process.env, ...(options.cwd !== undefined ? { cwd: options.cwd } : {}), maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const errno = (error as NodeJS.ErrnoException).code;
        if (errno === "ENOENT") {
          resolve({ code: 127, stdout: "", stderr: `${program}: not found` });
          return;
        }
        if (error.killed) {
          resolve({ code: 124, stdout, stderr: `${program}: timed out after ${options.timeoutMs ?? 30_000} ms` });
          return;
        }
        const code = typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout, stderr: stderr || error.message });
      },
    );
    if (options.input !== undefined) child.stdin?.end(options.input);
  });

/** Cap both the current line and retained output. A failed parse never yields a partial answer. */
function runLines(program: string, args: readonly string[], options: RunOptions, keep: NonNullable<RunOptions["keepLine"]>): Promise<RunResult> {
  return new Promise(resolve => {
    const limit = 16 * 1024 * 1024;
    const child = spawn(program, args, {
      cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "ignore"],
      detached: true,
    });
    let tail = "", stdout = "", bytes = 0, failed = false;
    // A harness may leave a descendant holding its stdout open after it exits.
    const idleMs = options.timeoutMs ?? 30000;
    let waiting = options.idleTimeout && options.firstUpdateMs !== undefined;
    let timer = setTimeout(() => abort(124), waiting ? options.firstUpdateMs : idleMs);
    const progress = options.idleTimeout ? () => {
      if (failed) return;
      if (!waiting) return void timer.refresh();
      waiting = false;
      clearTimeout(timer);
      timer = setTimeout(() => abort(124), idleMs);
    } : undefined;
    function abort(code: number) {
      if (failed) return;
      failed = true;
      clearTimeout(timer);
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* The group already exited. */ }
      }
      child.stdin.destroy();
      child.stdout.destroy();
      resolve({ code, stdout: "", stderr: "Process failed" });
    }
    const fail = () => abort(1);
    const consume = (line: string) => {
      if (failed || !line.trim()) return;
      try {
        const size = Buffer.byteLength(line) + 1;
        if (size > limit) return fail();
        if (!keep(line, progress)) return;
        bytes += size;
        if (bytes > limit) return fail();
        stdout += line + "\n";
      } catch { fail(); }
    };
    child.on("error", (err: NodeJS.ErrnoException) => abort(err.code === "ENOENT" ? 127 : 1));
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (failed) return;
      const lines = (tail + chunk).split("\n");
      tail = lines.pop()!;
      if (tail.length > limit) return fail();
      for (const line of lines) consume(line);
    });
    child.on("close", code => {
      consume(tail);
      clearTimeout(timer);
      if (failed || code !== 0) resolve({ code: failed ? 1 : code ?? 1, stdout: "", stderr: "Process failed" });
      else resolve({ code, stdout, stderr: "" });
    });
    child.stdin.end(options.input);
  });
}
