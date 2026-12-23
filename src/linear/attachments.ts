import { attachedPullNumber } from "../github/refs.js";
import { z } from "zod";
import { ticketShortId, ticketUrl, ticketRepo, type TicketRef } from "../refs.js";
import type { LinearLinks } from "../github/codehost.js";
import { RateLimitedError } from "../tracker/tracker.js";
import type { Mapping } from "./refs.js";

const page = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const identity = z.object({ identifier: z.string(), team: z.object({ id: z.string() }) });
const forward = z.object({
  viewer: z.object({ organization: z.object({ urlKey: z.string() }) }),
  issue: identity.extend({ attachments: z.object({
    nodes: z.array(z.object({ url: z.string(), sourceType: z.string().nullable() })), pageInfo: page,
  }) }),
});
const reverse = z.object({ attachmentsForURL: z.object({
  nodes: z.array(z.object({ issue: identity })), pageInfo: page,
}) });

/** Whether Linear's answer says the key used up its request budget: HTTP 429, or `RATELIMITED` in the errors. */
function rateLimited(status: number, body: unknown): boolean {
  if (status === 429) return true;
  const read = z.object({ errors: z.array(z.object({ extensions: z.object({ code: z.string() }) })) }).safeParse(body);
  return read.success && read.data.errors.some((e) => e.extensions.code === "RATELIMITED");
}

/** A failed request's error with a fixed text: fetch can quote a header, and so the key, in its own. */
function unreachable(error: unknown): Error {
  const { name, cause } = error as { name?: unknown; cause?: { code?: unknown } };
  const code = typeof cause?.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(cause.code) ? ` (${cause.code})` : "";
  return new Error(name === "TimeoutError" ? "Linear did not answer in 20 seconds" : `Could not reach Linear${code}`);
}

export async function linearQuery<T>(key: string, query: string, variables: Record<string, unknown>, schema: z.ZodType<T>, request = fetch): Promise<T> {
  const response = await request("https://api.linear.app/graphql", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
    headers: { Authorization: key, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  }).catch((error: unknown) => { throw unreachable(error); });
  const body: unknown = await response.json().catch((error: unknown) => { if (response.ok) throw error; });
  if (rateLimited(response.status, body)) {
    const seconds = Number(response.headers.get("retry-after") ?? "");
    throw new RateLimitedError(`Linear's rate limit is used up; try again ${Number.isInteger(seconds) && seconds > 0 ? `in ${seconds} seconds` : "later"}`);
  }
  if (!response.ok) throw new Error("Linear HTTP " + response.status);
  const result = z.object({ data: z.unknown(), errors: z.array(z.unknown()).optional() }).parse(body);
  if (result.errors?.length) throw new Error("Linear rejected the request or returned partial data");
  return schema.parse(result.data);
}

/** The GitHub pull requests Linear's integration attached to the mapped team's issues. */
export class LinearAttachments implements LinearLinks {
  constructor(private readonly mapping: Mapping, private readonly key: string, private readonly request = fetch) {}

  async attached(ticket: TicketRef) {
    const { mapping, key, request } = this;
    const id = ticketShortId(ticket);
    if (ticket.provider !== "linear" || ticketRepo(ticket).toLowerCase() !== mapping.repo.toLowerCase() ||
        !id.startsWith(mapping.prefix + "-") || ticketUrl(ticket) !== `https://linear.app/${mapping.workspace}/issue/${id}`)
      throw new Error("Linear ticket outside configured mapping");
    const pulls = new Map<number, { number: number; url: string }>();
    const seen = new Set<string>();
    let after: string | null = null;
    for (;;) {
      const page: z.infer<typeof forward> = await linearQuery(key, `query KlyroAttachments($id:String!, $after:String) {
        viewer { organization { urlKey } }
        issue(id:$id) { identifier team { id } attachments(first:50, after:$after) {
          nodes { url sourceType } pageInfo { hasNextPage endCursor }
        } }
      }`, { id, after }, forward, request);
      const { issue, viewer } = page;
      if (viewer.organization.urlKey !== mapping.workspace || issue.team.id !== mapping.team || issue.identifier !== id)
        throw new Error("Linear issue identity changed");
      for (const { url, sourceType } of issue.attachments.nodes) {
        if (sourceType !== "github") continue;
        const number = attachedPullNumber(url, mapping.repo);
        if (number !== undefined && !pulls.has(number)) pulls.set(number, { number, url });
      }
      const info: z.infer<typeof forward>["issue"]["attachments"]["pageInfo"] = issue.attachments.pageInfo;
      if (!info.hasNextPage) return [...pulls.values()];
      after = info.endCursor;
      if (!after || seen.has(after)) throw new Error("Invalid Linear attachment cursor");
      seen.add(after);
    }
  }

  async onlyTicket(ticket: TicketRef, url: string) {
    const { attachmentsForURL: links } = await linearQuery(this.key, `query KlyroAttachmentIssues($url:String!) {
      attachmentsForURL(url:$url, first:2) { nodes { issue { identifier team { id } } } pageInfo { hasNextPage endCursor } }
    }`, { url }, reverse, this.request);
    const only = links.nodes[0]?.issue;
    return !links.pageInfo.hasNextPage && links.nodes.length === 1 && only?.identifier === ticketShortId(ticket) && only.team.id === this.mapping.team;
  }
}
