import type { RefCodec, TicketRef } from "../refs.js";
import { githubRefs, parseRepoName, TicketRefError } from "../github/refs.js";

export interface Mapping { workspace: string; prefix: string; team: string; repo: string }

// Persist the workspace and repository with the issue. Ref parsing is pure,
// including in processes that have no Linear credentials or configuration.
function parts(key: string) {
  const match = /^linear:([a-z0-9-]+):([^:]+):([A-Z][A-Z0-9]*-([1-9]\d*))$/.exec(key);
  if (!match || !Number.isSafeInteger(Number(match[4]))) throw new TicketRefError(key);
  const repo = parseRepoName(match[2]!);
  return { workspace: match[1]!, repo, id: match[3]!, number: Number(match[4]) };
}

export function linearRef(mapping: Mapping, id: string): TicketRef {
  if (!id.startsWith(mapping.prefix + "-")) throw new TicketRefError(id);
  const key = linearRefs.parseTicket(`linear:${mapping.workspace}:${mapping.repo}:${id}`);
  return { kind: "ticket", provider: "linear", key };
}

function noChange(): never { throw new Error("Linear does not host pull requests"); }

export const linearRefs: RefCodec = {
  parseTicket(key) {
    const { workspace, repo, id } = parts(key);
    return `linear:${workspace}:${repo}:${id}`;
  },
  parseChange: noChange,
  identity: key => key.toLowerCase(),
  repo: key => parts(key).repo,
  repoKey: key => parts(key).repo,
  shortId: key => parts(key).id,
  compare: (a, b) => parts(a).number - parts(b).number || a.localeCompare(b),
  pathSegments(key) {
    const { repo, workspace, id } = parts(key);
    return [...repo.split("/"), workspace, id];
  },
  fromPathSegments(segments) {
    if (segments.length !== 4 || segments.some(s => s.includes("/") || s.includes(":"))) return undefined;
    const [owner, repo, workspace, id] = segments;
    try { return linearRefs.parseTicket(`linear:${workspace}:${owner}/${repo}:${id}`); } catch { return undefined; }
  },
  ticketUrl(key) {
    const { workspace, id } = parts(key);
    return `https://linear.app/${workspace}/issue/${id}`;
  },
  changeUrl: noChange,
  runUrl: () => undefined,
  hostRunUrl: githubRefs.hostRunUrl,
};
