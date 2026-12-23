import type { RefCodec, TicketRef } from "../refs.js";
import { githubRefs, parseRepoName, TicketRefError } from "../github/refs.js";

export interface Mapping { workspace: string; prefix: string; team: string; repo: string }

// Persist the workspace and repository with the issue. Ref parsing is pure,
// including in processes that have no Linear credentials or configuration.
export function linearParts(key: string) {
  const match = /^linear:([a-z0-9-]+):([^:]+):([A-Z][A-Z0-9]*-([1-9]\d*))$/i.exec(key);
  if (!match || !Number.isSafeInteger(Number(match[4]))) throw new TicketRefError(key);
  const repo = parseRepoName(match[2]!);
  // State files keep keys in lower case; Linear writes ids in capitals.
  return { workspace: match[1]!.toLowerCase(), repo, id: match[3]!.toUpperCase(), number: Number(match[4]) };
}

export function linearRef(mapping: Mapping, id: string): TicketRef {
  if (!id.startsWith(mapping.prefix + "-")) throw new TicketRefError(id);
  const key = linearRefs.parseTicket(`linear:${mapping.workspace}:${mapping.repo}:${id}`);
  return { kind: "ticket", provider: "linear", key };
}

function noChange(): never { throw new Error("Linear does not host pull requests"); }

export const linearRefs: RefCodec = {
  parseTicket(key) {
    const { workspace, repo, id } = linearParts(key);
    return `linear:${workspace}:${repo}:${id}`;
  },
  parseChange: noChange,
  identity: key => key.toLowerCase(),
  repo: key => linearParts(key).repo,
  repoKey: key => linearParts(key).repo,
  shortId: key => linearParts(key).id,
  compare: (a, b) => linearParts(a).number - linearParts(b).number || a.localeCompare(b),
  pathSegments(key) {
    const { repo, workspace, id } = linearParts(key);
    return [...repo.split("/"), workspace, id];
  },
  fromPathSegments(segments) {
    if (segments.length !== 4 || segments.some(s => s.includes("/") || s.includes(":"))) return undefined;
    const [owner, repo, workspace, id] = segments;
    try {
      const key = linearRefs.parseTicket(`linear:${workspace}:${owner}/${repo}:${id}`);
      // Only a folder named exactly as Klyro names it is a ticket's.
      return linearRefs.pathSegments(key).every((name, i) => name === segments[i]) ? key : undefined;
    } catch { return undefined; }
  },
  closingLine: key => `Fixes ${linearParts(key).id}`,
  ticketUrl(key) {
    const { workspace, id } = linearParts(key);
    return `https://linear.app/${workspace}/issue/${id}`;
  },
  changeUrl: noChange,
  runUrl: () => undefined,
  hostRunUrl: githubRefs.hostRunUrl,
};
