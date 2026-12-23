import type { GitHubClient } from "../github/codehost.js";
import { GitHubCodeHost } from "../github/codehost.js";
import type { ChangeRef, ProviderId, TicketRef } from "../refs.js";
import { type LinearSetup, NO_SETUP } from "../linear/config.js";
import type { CodeHost } from "./codehost.js";

/** One code host per provider id. */
export type CodeHosts = Readonly<Record<ProviderId, CodeHost>>;

/** `linear` gives the mapping and key a Linear ticket's changes are found with, read when one is asked for. */
export function createCodeHosts(client: GitHubClient, linear: LinearSetup = NO_SETUP): CodeHosts {
  // Loaded on the first Linear ticket, so an install without one reads nothing more.
  const links = async () => {
    const { LinearAttachments } = await import("../linear/attachments.js");
    return new LinearAttachments(linear.mapping(), linear.key());
  };
  return {
    github: new GitHubCodeHost(client, {
      attached: async (ticket) => (await links()).attached(ticket),
      closes: async (ticket, link, pull) => (await links()).closes(ticket, link, pull),
    }),
  };
}

/** The code host a ticket's or change's ref belongs to. */
export function codeHostFor(hosts: CodeHosts, ref: TicketRef | ChangeRef): CodeHost {
  return hosts[ref.provider === "linear" ? "github" : ref.provider];
}
