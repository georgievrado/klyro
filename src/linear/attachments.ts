import { attachedPullNumber } from "../github/refs.js";
import { z } from "zod";
import { ticketShortId, ticketUrl, ticketRepo, type TicketRef } from "../refs.js";
import type { LinearLinks } from "../github/codehost.js";
import { linearQuery, pageOf, readPages } from "./client.js";
import type { Mapping } from "./config.js";

const identity = z.object({ identifier: z.string(), team: z.object({ id: z.string() }) });
const attachments = {
  query: `query KlyroAttachments($id:String!, $after:String) {
    viewer { organization { urlKey } }
    issue(id:$id) { identifier team { id } attachments(first:50, after:$after) {
      nodes { url sourceType } pageInfo { hasNextPage endCursor }
    } }
  }`,
  schema: z.object({
    viewer: z.object({ organization: z.object({ urlKey: z.string() }) }),
    issue: identity.extend({ attachments: pageOf(z.object({ url: z.string(), sourceType: z.string().nullable() })) }),
  }),
};
const attachmentIssues = {
  query: `query KlyroAttachmentIssues($url:String!) {
    attachmentsForURL(url:$url, first:2) { nodes { issue { identifier team { id } } } pageInfo { hasNextPage endCursor } }
  }`,
  schema: z.object({ attachmentsForURL: pageOf(z.object({ issue: identity })) }),
};

/** The GitHub pull requests Linear's integration attached to the mapped team's issues. */
export class LinearAttachments implements LinearLinks {
  constructor(private readonly mapping: Mapping, private readonly key: string, private readonly request = fetch) {}

  async attached(ticket: TicketRef) {
    const { mapping, key, request } = this;
    const id = ticketShortId(ticket);
    if (ticket.provider !== "linear" || ticketRepo(ticket).toLowerCase() !== mapping.repo.toLowerCase() ||
        !id.startsWith(mapping.prefix + "-") || ticketUrl(ticket) !== `https://linear.app/${mapping.workspace}/issue/${id}`)
      throw new Error(`${id} is not a ticket of the team and repo in providers.linear`);
    const links = await readPages(async (after) => {
      const { issue, viewer } = await linearQuery(key, attachments, { id, after }, request);
      if (viewer.organization.urlKey !== mapping.workspace || issue.team.id !== mapping.team || issue.identifier !== id)
        throw new Error(`Linear answered for another workspace, team or issue than ${id}; check providers.linear and linear.key`);
      return issue.attachments;
    });
    const pulls = new Map<number, { number: number; url: string }>();
    for (const { url, sourceType } of links) {
      if (sourceType !== "github") continue;
      const number = attachedPullNumber(url, mapping.repo);
      if (number !== undefined && !pulls.has(number)) pulls.set(number, { number, url });
    }
    return [...pulls.values()];
  }

  async onlyTicket(ticket: TicketRef, url: string) {
    const { attachmentsForURL: links } = await linearQuery(this.key, attachmentIssues, { url }, this.request);
    const only = links.nodes[0]?.issue;
    return !links.pageInfo.hasNextPage && links.nodes.length === 1 && only?.identifier === ticketShortId(ticket) && only.team.id === this.mapping.team;
  }
}
