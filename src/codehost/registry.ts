import type { GitHubClient } from "../github/codehost.js";
import { GitHubCodeHost } from "../github/codehost.js";
import type { ChangeRef, ProviderId, TicketRef } from "../refs.js";
import type { LinearSetup } from "../linear/config.js";
import type { CodeHost } from "./codehost.js";

/** One code host per provider id. */
export type CodeHosts = Readonly<Record<ProviderId, CodeHost>>;

/** `linear` gives the mapping and key a Linear ticket's changes are found with; without it only GitHub tickets have changes. */
export function createCodeHosts(client: GitHubClient, linear?: LinearSetup): CodeHosts {
  if (linear === undefined) return { github: new GitHubCodeHost(client) };
  // Loaded on the first Linear ticket, so an install without one reads nothing more.
  const links = async () => {
    const { LinearAttachments } = await import("../linear/attachments.js");
    return new LinearAttachments(linear.mapping(), linear.key());
  };
  return {
    github: new GitHubCodeHost(client, {
      attached: async (ticket) => (await links()).attached(ticket),
      onlyTicket: async (ticket, url) => (await links()).onlyTicket(ticket, url),
    }),
  };
}

/** The code host a ticket's or change's ref belongs to. */
export function codeHostFor(hosts: CodeHosts, ref: TicketRef | ChangeRef): CodeHost {
  return hosts[ref.provider === "linear" ? "github" : ref.provider];
}
