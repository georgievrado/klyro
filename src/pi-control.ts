import { join } from "node:path";
import { readFile, readdir, rm } from "node:fs/promises";
import { withLock } from "./lock.js";
import { systemClock } from "./clock.js";
import { isNotFound, writeFileAtomic } from "./fsutil.js";

export type PiView = {
  record: { name: string; ref: string; cwd: string; startedAt: string; role: "worker"; track?: string };
  state: "running" | "exited"; runtime: "pi"; phase: string; model: string; tests: number[];
};
export function ownsTicket(view: PiView, ticket: string) {
  return view.phase !== "released" && view.record.ref.toLowerCase() === ticket.toLowerCase();
}

/** Only an idle supervisor can relinquish its ticket. Keep the receipt and patch. */
export async function releasePi(stateDir: string, name: string) {
  if (!/^pi-[a-f0-9]{64}$/.test(name)) throw new Error("Expected Pi session name");
  const root = join(stateDir, "pi-workers", name.slice(3));
  const file = join(root, "view.json");
  await readFile(file, "utf8");
  await withLock(join(root, "lock"), { clock: systemClock, waitMs: 0 }, async () => {
    const view: PiView = JSON.parse(await readFile(file, "utf8"));
    await writeFileAtomic(file, JSON.stringify({ ...view, state: "exited", phase: "released" }));
  });
}

export async function listPi(state: string) {
  const dir = join(state, "pi-workers");
  const names = await readdir(dir).catch(err => {
    if (!isNotFound(err)) throw err;
    return [];
  });
  const result: PiView[] = [];
  for (const id of names.filter(name => /^[a-f0-9]{64}$/.test(name))) {
    const root = join(dir, id);
    const raw = await readFile(join(root, "view.json"), "utf8").catch(err => {
      if (!isNotFound(err)) throw err;
    });
    if (!raw) continue;
    const view: PiView = JSON.parse(raw);
    if (view.state === "running") {
      try {
        const pid = Number(await readFile(join(root, "lock"), "utf8"));
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error();
        process.kill(pid, 0);
      } catch {
        view.state = "exited";
        view.phase = "interrupted";
      }
    }
    result.push(view);
  }
  return result;
}

export async function controlPi(stateDir: string, name: string, message?: string) {
  if (!/^pi-[a-f0-9]{64}$/.test(name)) return false;
  const root = join(stateDir, "pi-workers", name.slice(3));
  await readFile(join(root, "view.json"), "utf8");
  if (message === undefined) await writeFileAtomic(join(root, "pause"), "pause");
  else await inbox(root, message);
  return true;
}

export function inbox(root: string, message?: string, peek = false) {
  return withLock(join(root, "messages.lock"), { clock: systemClock }, async () => {
    const path = join(root, "messages");
    const previous = await readFile(path, "utf8").catch(err => {
      if (!isNotFound(err)) throw err;
      return "";
    });
    if (message !== undefined) {
      if (previous.length + message.length > 8000) throw new Error("Pi inbox full");
      await writeFileAtomic(path, previous + "\n" + message);
    } else if (previous && !peek) await rm(path);
    return previous;
  });
}
