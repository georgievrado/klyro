import type { GitHubClient } from "../github/codehost.js";
import { GitHubCodeHost } from "../github/codehost.js";
import type { ChangeRef, ProviderId, TicketRef } from "../refs.js";
import type { CodeHost } from "./codehost.js";

/** One code host per provider id. */
export type CodeHosts = Readonly<Record<ProviderId, CodeHost>>;

/** `configDir` is where a Linear ticket's changes find the mapping and key; without it only GitHub tickets have changes. */
export function createCodeHosts(client: GitHubClient, configDir?: string): CodeHosts {
  if (configDir === undefined) return { github: new GitHubCodeHost(client) };
  // Loaded on the first Linear ticket, so an install without one reads nothing more.
  const links = async () => {
    const [{ linearKey, loadLinear }, { LinearAttachments }] = await Promise.all([import("../linear/config.js"), import("../linear/attachments.js")]);
    const mapping = loadLinear(configDir);
    const key = linearKey(configDir);
    if (mapping === undefined || key === undefined) throw new Error("Configure providers.linear and linear.key first");
    return new LinearAttachments(mapping, key);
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
