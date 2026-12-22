import { attachedPullNumber } from "../github/refs.js";
import { z } from "zod";
import { ticketShortId, ticketUrl, ticketRepo, type TicketRef } from "../refs.js";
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

export async function linearQuery<T>(key: string, query: string, variables: Record<string, unknown>, schema: z.ZodType<T>, request = fetch): Promise<T> {
  const response = await request("https://api.linear.app/graphql", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
    headers: { Authorization: key, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) throw new Error("Linear HTTP " + response.status);
  const result = z.object({ data: z.unknown(), errors: z.array(z.unknown()).optional() }).parse(await response.json());
  if (result.errors?.length) throw new Error("Linear rejected the request or returned partial data");
  return schema.parse(result.data);
}

export async function associatedPulls(ticket: TicketRef, mapping: Mapping, key: string, request = fetch) {
  const id = ticketShortId(ticket);
  if (ticket.provider !== "linear" || ticketRepo(ticket).toLowerCase() !== mapping.repo.toLowerCase() ||
      !id.startsWith(mapping.prefix + "-") || ticketUrl(ticket) !== `https://linear.app/${mapping.workspace}/issue/${id}`)
    throw new Error("Linear ticket outside configured mapping");
  const numbers = new Set<number>();
  const seen = new Set<string>();
  let after: string | null = null;
  for (;;) {
    const { issue, viewer } = await linearQuery(key, `query KlyroAttachments($id:String!, $after:String) {
      viewer { organization { urlKey } }
      issue(id:$id) { identifier team { id } attachments(first:50, after:$after) {
        nodes { url sourceType } pageInfo { hasNextPage endCursor }
      } }
    }`, { id, after }, forward, request);
    if (viewer.organization.urlKey !== mapping.workspace || issue.team.id !== mapping.team || issue.identifier !== id)
      throw new Error("Linear issue identity changed");
    for (const { url, sourceType } of issue.attachments.nodes) {
      if (sourceType !== "github") continue;
      const number = attachedPullNumber(url, mapping.repo);
      if (number === undefined || numbers.has(number)) continue;
      const { attachmentsForURL: links } = await linearQuery(key, `query KlyroAttachmentIssues($url:String!) {
        attachmentsForURL(url:$url, first:2) { nodes { issue { identifier team { id } } } pageInfo { hasNextPage endCursor } }
      }`, { url }, reverse, request);
      const only = links.nodes[0]?.issue;
      if (links.pageInfo.hasNextPage || links.nodes.length !== 1 || only?.identifier !== id || only.team.id !== mapping.team)
        throw new Error("GitHub PR must link to exactly this Linear issue");
      numbers.add(number);
    }
    const info: z.infer<typeof page> = issue.attachments.pageInfo;
    if (!info.hasNextPage) return [...numbers];
    after = info.endCursor;
    if (!after || seen.has(after)) throw new Error("Invalid Linear attachment cursor");
    seen.add(after);
  }
}
