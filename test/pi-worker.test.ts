import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runProcess, type Runner } from "../src/exec.js";
import { act, work } from "../src/pi-worker.js";
import { controlPi, listPi } from "../src/pi-control.js";
import { jobSchema } from "../src/pi-sandbox.js";

const job = jobSchema.parse({ ticket: "org/project#1", task: "fix", files: ["src/main.ts"], scope: ["src"],
  test: ["node", "test.js"], image: "sha256:" + "a".repeat(64) });
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
const edit = (before: string, after: string) => ({ file: "src/main.ts", before, after });

it("keeps edits atomic and restricts reads and writes to their separate scopes", () => {
  const files = new Map([["src/main.ts", "one two two"], ["src/test.ts", "readonly"]]);
  for (const path of ["../file", "/root", "src/.env", "src/foo.key", "src/local.env"])
    expect(jobSchema.safeParse({...job, files: [path]}).success).toBe(false);
  expect(act('{"search":"readonly"}', files, job.files)).toContain("src/test.ts");
  expect(() => act('{"read":"../outside"}', files, job.files)).toThrow();
  for (const invalid of [edit("two","bad"), {...edit("readonly","bad"),file:"src/test.ts"}])
    expect(() => act(JSON.stringify({ edits: [edit("one","good"), invalid] }), files, job.files)).toThrow();
  expect(files.get("src/main.ts")).toBe("one two two");
});

function fixture(results: number[], replies: string[]) {
  const calls: string[] = [], prompts: string[] = [], sessions: string[] = [], docker: string[][] = [];
  let head = "b".repeat(40);
  const run: Runner = async (command, args, opts) => {
    if (command === "git") {
      if (args.includes("diff") || args.includes("apply")) return runProcess(command, args, opts);
      if (args.includes("rev-parse")) return ok(head);
      if (args.includes("ls-tree")) return ok(args.includes("src") ? "100644 blob abcd\tsrc/main.ts\0" : "");
      return ok("broken\n");
    }
    if (command === "docker") {
      docker.push([...args]);
      const code = results.shift() ?? 1;
      return {code, stdout: code ? "expected fixed" : "passed", stderr: ""};
    }
    if (args[0] === "status") return ok(JSON.stringify({ready:true,model:"flint",revision:"test",engine:"mlx",version:"1",endpoint:"http://127.0.0.1:11500/v1",context:262144}));
    prompts.push(opts!.input!);
    const text = replies.shift() ?? "invalid";
    if (command === "codex") {
      calls.push(args[args.indexOf("--model")+1]!);
      return ok(JSON.stringify({type:"item.completed",item:{type:"agent_message",text}}) + '\n{"type":"turn.completed"}');
    }
    calls.push("flint");
    sessions.push(args[args.indexOf("--session")+1]!);
    await writeFile(sessions.at(-1)!, "fixture transcript");
    const message = {role:"assistant",provider:"rec",model:"flint",stopReason:"stop",content:[{type:"text",text}],
      usage:{input:1,output:1,totalTokens:2,cacheRead:0,cacheWrite:0}};
    return ok([{type:"session",id:"same"}, {type:"message_end",message}, {type:"agent_end"}].map(e=>JSON.stringify(e)).join("\n"));
  };
  return {run, calls, prompts, sessions, docker, advance: () => { head = "c".repeat(40); }};
}

const fix = (before:string, after:string) => JSON.stringify({ edits: [edit(before,after)] });
it("retests, repairs in the same session and only produces a passing review patch", async () => {
  const root = await mkdtemp(join(tmpdir(),"pi-repair-"));
  try {
    const f = fixture([1,1,0],[fix("broken","wrong"),fix("wrong","fixed")]);
    const start = () => work(f.run,root,job,true,false,()=>{});
    const result = await start();
    expect(result.calls).toEqual(Array(2).fill({model:"flint",phase:"implementation",tokens:{input:1,cached:0,output:1}}));
    expect(result.tests).toEqual([1,1,0]);
    expect(f.prompts[1]).toContain("expected fixed");
    expect(f.prompts[0]).toContain("firstLine");
    expect(f.prompts[1]).not.toContain("firstLine");
    expect(f.sessions[0]).toMatch(/pi.jsonl$/);
    expect(f.sessions[0]).toBe(f.sessions[1]);
    expect(f.docker[0]).toEqual(expect.arrayContaining(["--network=none","--read-only","--cap-drop=ALL","--security-opt=no-new-privileges"]));
    expect(f.docker[0]!.join(" ")).toContain("dst=/src,readonly");
    expect(await readFile(result.patch!, "utf8")).toContain("+fixed");
    expect((await listPi(root))[0]?.phase).toBe("review");
    expect(await start()).toEqual(result);
    expect(f.calls).toEqual(["flint","flint"]);
    f.advance();
    await expect(start()).rejects.toThrow("HEAD changed");
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("resumes local failure with explicit consent and tries Terra before Astra", async () => {
  const root = await mkdtemp(join(tmpdir(),"pi-tier-"));
  try {
    const f = fixture([1,1,0],[...Array(6).fill("invalid"),fix("broken","fixed")]);
    const first = await work(f.run,root,job,false,false,()=>{});
    expect(first.status).toBe("blocked");
    expect(f.calls).toEqual(Array(3).fill("flint"));
    const next = await work(f.run,root,job,true,false,()=>{});
    expect(next.status).toBe("review");
    expect(f.calls.slice(3)).toEqual([...Array(3).fill("gpt-6.1-terra"),"gpt-6.3-astra"]);
    expect(await controlPi(root,"pi-"+next.id,"also check boundaries")).toBe(true);
    expect(await controlPi(root,"pi-../elsewhere")).toBe(false);
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("pauses between actions, restores the private edit, and receives manager guidance", async () => {
  const root = await mkdtemp(join(tmpdir(),"pi-pause-"));
  try {
    const f = fixture([1,1,1,0],[fix("broken","wrong"),fix("wrong","fixed")]);
    let paused = false;
    const run: Runner = async (command,args,opts) => {
      if (!paused && command === "rec" && args[0] === "launch") {
        paused = true;
        const [view] = await listPi(root);
        await controlPi(root,view!.record.name);
      }
      return f.run(command,args,opts);
    };
    const first = await work(run,root,job,false,false,()=>{});
    expect(first.status).toBe("paused");
    await controlPi(root,"pi-"+first.id,"check edge cases");
    const result = await work(run,root,job,false,false,()=>{});
    expect(result.status).toBe("review");
    expect(f.prompts[1]).toContain("check edge cases");
    expect(result.steps).toBe(2);
    expect(f.sessions[0]).toBe(f.sessions[1]);
    expect(await readFile(result.patch!, "utf8")).toContain("+fixed");
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("caps inspection at two and returns test failures directly to edit mode", async () => {
  const root = await mkdtemp(join(tmpdir(),"pi-budget-"));
  try {
    const f = fixture([1,1,0],[...Array(3).fill('{"search":"broken"}'),fix("broken","wrong"),fix("wrong","fixed")]);
    const result = await work(f.run,root,job,true,false,()=>{});
    expect(f.prompts[2]).toContain("Only edits are accepted");
    expect(f.prompts[0]).toContain("search the scoped source");
    expect(f.prompts[0]).toContain("imports with their uses");
    expect(f.prompts[2]).not.toContain("search the scoped source");
    expect(result.history.filter(x => x.endsWith(" inspect"))).toHaveLength(2);
    expect(result.history.slice(-3)).toEqual(["flint failed action","flint edit","flint edit"]);
    expect(result.tests).toEqual([1,1,0]);
    expect(result.status).toBe("review");
    expect(result.model).toBe("flint");
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("returns a whitespace rejection for correction even when tests pass", async () => {
  const root = await mkdtemp(join(tmpdir(),"pi-whitespace-"));
  try {
    const f = fixture([1,0,0],[fix("broken","fixed\n"),fix("fixed\n\n","fixed\n")]);
    const result = await work(f.run,root,job,true,false,()=>{});
    expect(f.prompts[1]).toContain("--whitespace=error");
    expect(result.history).toContain("patch rejected");
    expect(result.status).toBe("review");
    expect(result.tests).toEqual([1,0,0]);
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("normalizes model counters without counting cached Codex tokens twice", async () => {
  const {usage} = await import("../src/pi-turn.js");
  expect(usage({input_tokens:100,cached_input_tokens:75,output_tokens:8}, false)).toEqual({input:100,cached:75,output:8});
  expect(usage({input:20,cacheRead:75,cacheWrite:5,output:8}, true)).toEqual({input:100,cached:75,output:8});
  expect(usage(undefined,false)).toBeNull();
  expect(usage({input_tokens:3,cached_input_tokens:10,output_tokens:2},false)).toBeNull();
});

it("routes feedback received during passing tests back to the same worker", async () => {
  const root = await mkdtemp(join(tmpdir(),"pi-repair-"));
  try {
    const f = fixture([1,0,0],[fix("broken","almost"),fix("almost","fixed")]);
    let checks = 0;
    const run: Runner = async (command,args,opts) => {
      if (command === "docker" && ++checks === 2) {
        const [view] = await listPi(root);
        await controlPi(root,view!.record.name,"check edge cases");
      }
      return f.run(command,args,opts);
    };
    const result = await work(run,root,job,true,false,()=>{});
    expect(f.prompts[1]).toContain("check edge cases");
    expect(result.history).toEqual(["flint edit","flint edit"]);
    expect(await readFile(result.patch!, "utf8")).toContain("+fixed");
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("allows rereading loaded instructions without adding them to the test snapshot", () => {
  const files = new Map<string,string>();
  const guidance = {"AGENTS.md":"project rules"};
  expect(act('{"read":"AGENTS.md"}',files,[],guidance)).toContain("project rules");
  expect(() => act('{"read":"constructor"}',files,[],guidance)).toThrow();
  expect(() => act('{"edits":[{"file":"AGENTS.md","before":"rules","after":"other"}]}',files,[],guidance)).toThrow();
  expect(files.size).toBe(0);
});

it("explains trailing JSON without copying private model output into feedback", async () => {
  const root = await mkdtemp(join(tmpdir(),"pi-format-"));
  try {
    const f = fixture([1,0],['{"search":"private-query"}]]',fix("broken","fixed")]);
    const result = await work(f.run,root,job,true,false,()=>{});
    expect(f.prompts[1]).toContain("Send complete literal");
    expect(f.prompts[1]).not.toContain("private-query");
    expect(result.status).toBe("review");
    expect(result.model).toBe("flint");
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("recovers a stray closing bracket only on a single scoped read or search", () => {
  const files = new Map([["a","hello"]]);
  expect(act('{"search":"hello"}]', files, ["a"])).toContain("hello");
  expect(act('{"read":"a"}]', files, ["a"])).toContain("hello");
  for (const invalid of ['{"read":"other"}]', '{"search":"hello"}]]', '{"read":"a"}{"read":"a"}]',
      '{"edits":[{"file":"a","before":"hello","after":"bad"}]}]'])
    expect(() => act(invalid, files, ["a"])).toThrow();
  expect(files.get("a")).toBe("hello");
});

const block = (before: string, after: string) =>
  ["<<<<<<< SEARCH src/main.ts", before, "=======", after, ">>>>>>> REPLACE"].join("\n");

it("rejects malformed, truncated and out-of-scope blocks atomically, retaining raw code", () => {
  const files = new Map([["src/main.ts","broken\n"]]);
  const raw = 'if (x) {\n\tlog("a\\b", "$&");\n}';
  const valid = block("broken",raw);
  for (const bad of [valid.slice(0,-1),valid + "\nextra",valid.replace("src/main.ts","other"),
    valid + "\n" + block("missing","oops"),valid.replace("=======","<<<<<<< SEARCH other"),
    '{"edits":[{"file":"src/main.ts","before":"broken","after":"missing']) {
    expect(() => act(bad,files,job.files)).toThrow();
    expect(files.get(job.files[0]!)).toBe("broken\n");
  }
  expect(act(valid,files,job.files)).toBeNull();
  expect(files.get(job.files[0]!)).toBe(raw+"\n");
});

it("recovers from malformed code without spending another inspection and tests the replacement", async () => {
  const root = await mkdtemp(join(tmpdir(),"pi-literal-"));
  try {
    const f = fixture([1,0],['{"edits":[{',block("broken","fixed")]);
    const result = await work(f.run,root,job,false,false,()=>{});
    expect(f.prompts[1]).toContain("Only edits are accepted");
    expect(f.prompts[1]).not.toContain('{"read":');
    expect(result.history).toEqual(["flint failed action","flint edit"]);
    expect(result.status).toBe("review");
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("accepts single-line inspections only in scope and before the edit boundary", () => {
  const files = new Map([["src/main.ts","broken"]]);
  expect(act("READ src/main.ts 1",files,job.files)).toContain("broken");
  expect(act("SEARCH broken",files,job.files)).toContain("src/main.ts:1");
  for (const bad of ["READ other 1","READ src/main.ts 0","SEARCH broken\nREAD other 1",'{"read":"path":"src/main.ts","line":359}'])
    expect(() => act(bad,files,job.files)).toThrow();
  expect(() => act("READ src/main.ts 1",files,job.files,{},true)).toThrow("Expected an edit");
});

it("recovers from a full Rec queue even when Pi exits zero and fallback is authorized", async () => {
  const root = await mkdtemp(join(tmpdir(),"pi-capacity-"));
  try {
    const f = fixture([1,0],[block("broken","fixed")]);
    let attempts = 0;
    const run: Runner = async (command,args,opts) => {
      if (command === "rec" && args[0] === "launch" && attempts++ === 0) {
        const error = JSON.stringify({type:"message_end",message:{role:"assistant",stopReason:"error",
          errorMessage:'429 "The request queue is full; retry after a generation finishes"'}});
        opts!.keepLine!(error);
        return ok(error);
      }
      return f.run(command,args,opts);
    };
    const first = await work(run,root,job,true,false,()=>{},undefined,async()=>{});
    expect(first).toMatchObject({status:"review",steps:1,tests:[1,0],history:["flint edit"]});
    expect(f.prompts[0]).toContain("<<<<<<< SEARCH src/main.ts");
    expect(attempts).toBe(2);
    const next = await work(run,root,job,true,false,()=>{});
    expect(next.status).toBe("review");
    expect(f.calls).toEqual(["flint"]);
  } finally { await rm(root,{recursive:true,force:true}); }
});

it("honors a pause during capacity backoff and keeps the repair budget", async () => {
  const root = await mkdtemp(join(tmpdir(),"pi-capacity-stop-"));
  try {
    const f = fixture([1],[]);
    let attempts = 0;
    const run: Runner = async (command,args,opts) => {
      if (command === "rec" && args[0] === "launch") {
        attempts++;
        const error = JSON.stringify({type:"message_end",message:{role:"assistant",stopReason:"error",
          errorMessage:'429 "The request queue is full; retry after a generation finishes"'}});
        opts!.keepLine!(error);
        return ok(error);
      }
      return f.run(command,args,opts);
    };
    const result = await work(run,root,job,true,false,()=>{},undefined,async()=>{
      const [view] = await listPi(root);
      expect(view?.phase).toBe("waiting-for-capacity");
      await controlPi(root,view!.record.name);
    });
    expect(result).toMatchObject({status:"paused",steps:0,history:["flint queue_full"]});
    expect(attempts).toBe(1);
  } finally { await rm(root,{recursive:true,force:true}); }
});
