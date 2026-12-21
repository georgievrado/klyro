import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import type { Runner } from "./exec.js";
import { SAFE_GIT_CONFIG } from "./sessions/safe-git.js";

const path = z.string().regex(/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/)
  .refine(p => !/(^|\/)(credentials|secrets?|id_rsa)([./]|$)|\.(pem|key|p12|pfx|env)$/i.test(p));
export const jobSchema = z.strictObject({
  track: z.string().regex(/^[\w-][\w.#/-]{0,160}$/).optional(),
  ticket: z.string().regex(/^[\w-][\w.#/-]{0,160}$/), task: z.string().min(1).max(16000),
  scope: z.array(path).min(1).max(64), files: z.array(path).min(1).max(16),
  image: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  test: z.array(z.string().min(1)).min(1).max(64),
  goCache: z.boolean().default(false), focus: z.array(z.number().int().positive()).max(12).default([]),
  skills: z.array(z.string()).default([]),
});
export type Job = z.infer<typeof jobSchema>;

export function repository(run: Runner) {
  return async (...args: string[]) => {
    const result = await run("git", [...SAFE_GIT_CONFIG, "--no-replace-objects", ...args]);
    if (result.code) throw new Error("Cannot read committed repository");
    return result.stdout;
  };
}

// Never check out a repository, execute its filters, or copy its .git directory.
export async function snapshot(git: ReturnType<typeof repository>, head: string, job: Job) {
  const rows = (await git("ls-tree", "-rz", "--full-tree", head, "--", ...job.scope)).split("\0");
  if (rows.length > 20001) throw new Error("Narrow the snapshot scope");
  const source = new Map<string, string>();
  let bytes = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let row; (row = rows.shift()) !== undefined;) {
      const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/.exec(row);
      if (!match || !path.safeParse(match[2]).success) continue;
      const body = await git("cat-file", "blob", match[1]!);
      if (/[\0\uFFFD]/.test(body)) continue;
      bytes += Buffer.byteLength(body);
      if (bytes > 128000000) throw new Error("Narrow the snapshot scope");
      source.set(match[2]!, body);
    }
  }));
  if (job.files.some(file => !source.has(file))) throw new Error("Expected tracked UTF-8 targets in scope");
  return source;
}

async function materialize(root: string, files: Map<string, string>) {
  for (const [file, text] of files) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text, { flag: "wx" });
  }
}

export async function check(run: Runner, root: string, job: Job, files: Map<string, string>) {
  const dir = await mkdtemp(join(root, "check-"));
  try {
    await materialize(dir, files);
    // Parent is private. Permit a mapped non-root container user to traverse this mount.
    await chmod(dir, 0o755);
    const cache = join(homedir(), "go/pkg/mod");
    if (dir.includes(",") || cache.includes(",")) throw new Error("Unsupported mount path");
    const result = await run("docker", ["run", "--rm", "--pull=never", "--network=none", "--read-only",
      "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=512", "--memory=6g", "--cpus=4",
      "--user", String(process.getuid?.() || 65534) + ":" + String(process.getgid?.() || 65534), "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=3g", "-e", "HOME=/tmp",
      ...(job.goCache ? ["-e", "GOPROXY=off", "-e", "GOMODCACHE=/modules", "--mount",
        "type=bind,src=" + cache + ",dst=/modules,readonly"] : []),
      "--mount", "type=bind,src=" + dir + ",dst=/src,readonly", "--workdir", "/src",
      "--entrypoint", job.test[0]!, job.image, ...job.test.slice(1)], { timeoutMs: 600000 });
    if (result.code >= 124) throw new Error("Test infrastructure failed, check Docker and the test command");
    return { code: result.code, output: (result.stdout + (result.stderr.startsWith("Command failed:") ? "" : result.stderr)).slice(-8000) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function patch(run: Runner, root: string, source: Map<string,string>, edits: Map<string,string>) {
  const dir = await mkdtemp(join(root, "diff-"));
  try {
    await materialize(join(dir, "a"), new Map([...edits.keys()].map(file => [file, source.get(file)!])));
    await materialize(join(dir, "b"), edits);
    const diff = await run("git", [...SAFE_GIT_CONFIG, "diff", "--no-index", "--no-prefix", "--no-ext-diff",
      "--no-textconv", "--", "a", "b"], { cwd: dir });
    if (diff.code !== 1 || !diff.stdout.startsWith("diff --git ")) throw new Error("No reviewable patch");
    const apply = await run("git", [...SAFE_GIT_CONFIG, "apply", "--check", "--whitespace=error", "-"],
      { cwd: join(dir, "a"), input: diff.stdout, env: { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: dir } });
    if (apply.code === 1 || apply.code === 128) return null;
    if (apply.code !== 0) throw new Error("Cannot check the review patch");
    return diff.stdout;
  } finally { await rm(dir, { recursive: true, force: true }); }
}
